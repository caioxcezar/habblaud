// Aprovações dos turnos do Codex rodados pelo Habblaud (app-server, issue #116): registro em processo no
// PermissionRegistry (aprovar uma vez ou para a sessão, recusar, sem terminal nem interromper, prazo, abort, ninguém
// olhando) e a ponte com refresh/retry para o agente recém-criado. Dados sintéticos.
import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '../../shared/types';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { createCodexPermissionBridge } from './codex-turn';
import { DEFAULT_TIMEOUT_MS, EXPIRY_GRACE_MS, PermissionRegistry } from './registry';

const THREAD = '01a233b3-1efe-7493-b0c9-111c0c0cd18b';
const MAIN = `codex:${THREAD}`;

function setup(opts: { viewers?: number; answerLater?: boolean; withAgent?: boolean } = {}) {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  let permissions: PermissionRegistry | undefined;
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: 0,
    accounts: () => [],
    sources: () => [],
    accountName: () => undefined,
    permissions: () => permissions?.snapshot() ?? new Map(),
    now: clock.now,
  });
  const addAgent = () =>
    office.addMain({ id: MAIN, provider: 'codex', account: '.codex', sessionId: THREAD, cwd: '/p/loja', role: 'Agente principal', startedAt: 0, status: 'working' });
  if (opts.withAgent !== false) addAgent();
  permissions = new PermissionRegistry({
    office,
    viewers: () => opts.viewers ?? 1,
    answerLater: () => !!opts.answerLater,
    codexAccount: (_account, home) => (home === '/home/dev/.codex' ? '.codex' : undefined),
    now: clock.now,
  });
  return { office, permissions, clock, addAgent };
}

const snapAgent = (office: Office, id: string): AgentInfo | undefined => office.commit().snapshot.agents.find((a) => a.id === id);
const command = (cmd: string) => ({ thread: THREAD, codexHome: '/home/dev/.codex', cwd: '/p/loja', tool: 'Bash', input: { command: cmd }, session: true });

describe('PermissionRegistry: turno do Codex pelo app-server', () => {
  it('mostra o pedido sem terminal, com "para a sessão", e resolve aprovar e recusar', async () => {
    const { office, permissions } = setup();
    const p1 = permissions.requestCodexTurn(command('npm publish'));
    const a = snapAgent(office, MAIN)!;
    expect(a.status).toBe('waiting');
    expect(a.waitingFor).toBe('aprovar uma permissão');
    expect(a.permission).toMatchObject({
      provider: 'codex',
      headless: true,
      tool: 'Bash',
      title: 'Bash(npm publish)',
      suggestions: [{ index: 0, rules: ['Bash(npm publish)'], destination: 'session' }],
    });
    expect(a.permission!.expiresAt - a.permission!.createdAt).toBe(DEFAULT_TIMEOUT_MS);
    const id = a.permission!.id;
    expect(permissions.detail(id)).toMatchObject({ input: 'npm publish', inputKind: 'command' });

    // Sem terminal e sem interromper; "para a sessão" é a sugestão 0 (outra não existe).
    expect(permissions.decide(id, { behavior: 'terminal' })).toBe('unsupported');
    expect(permissions.decide(id, { behavior: 'deny', interrupt: true })).toBe('unsupported');
    expect(permissions.decide(id, { behavior: 'allow', suggestion: 1 })).toBe('invalid');
    expect(permissions.decide(id, { behavior: 'allow', suggestion: 0 })).toBe('ok');
    expect(await p1).toEqual({ status: 'decided', behavior: 'allow', suggestion: 0 });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();

    const p2 = permissions.requestCodexTurn({ ...command('rm -rf dist'), session: false });
    const info = snapAgent(office, MAIN)!.permission!;
    expect(info.suggestions).toBeUndefined();
    expect(permissions.decide(info.id, { behavior: 'deny' })).toBe('ok');
    expect(await p2).toEqual({ status: 'decided', behavior: 'deny' });
  });

  it('o hook do Codex continua sem "sempre permitir" e com o terminal', () => {
    const { office, permissions } = setup();
    const res = permissions.register({ provider: 'codex', session_id: THREAD, tool_name: 'Bash', tool_input: { command: 'ls' }, account: '.codex', timeout_ms: 30_000 });
    expect(res).toMatchObject({ id: expect.any(String) });
    const info = snapAgent(office, MAIN)!.permission!;
    expect(info.headless).toBeUndefined();
    expect(permissions.decide(info.id, { behavior: 'allow', suggestion: 0 })).toBe('unsupported');
    expect(permissions.decide(info.id, { behavior: 'terminal' })).toBe('ok');
  });

  it('pula sem ninguém para responder ou sem o agente; prazo e fim do turno liberam o pedido', async () => {
    expect(await setup({ viewers: 0 }).permissions.requestCodexTurn(command('ls'))).toEqual({ status: 'skipped', reason: 'no-viewers' });
    expect(await setup({ withAgent: false }).permissions.requestCodexTurn(command('ls'))).toEqual({ status: 'skipped', reason: 'unknown-session' });

    const remote = setup({ viewers: 0, answerLater: true });
    const pr = remote.permissions.requestCodexTurn(command('ls'));
    expect(remote.permissions.decide(snapAgent(remote.office, MAIN)!.permission!.id, { behavior: 'allow' })).toBe('ok');
    expect(await pr).toEqual({ status: 'decided', behavior: 'allow' });

    const { office, permissions, clock } = setup();
    const ac = new AbortController();
    const p1 = permissions.requestCodexTurn(command('sleep 1'), ac.signal);
    ac.abort();
    expect(await p1).toEqual({ status: 'released', reason: 'gone' });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();

    const p2 = permissions.requestCodexTurn(command('echo 1'));
    clock.advance(DEFAULT_TIMEOUT_MS + EXPIRY_GRACE_MS);
    permissions.tick();
    expect(await p2).toEqual({ status: 'released', reason: 'expired' });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();
  });
});

describe('createCodexPermissionBridge', () => {
  it('espera o agente entrar no escritório e traduz a decisão (uma vez, para a sessão, recusa)', async () => {
    const { office, permissions, addAgent } = setup({ withAgent: false });
    let refreshed = 0;
    const bridge = createCodexPermissionBridge({
      permissions,
      retryDelayMs: 5,
      maxRetries: 3,
      refresh: () => {
        if (++refreshed === 2) addAgent();
      },
    });
    const prompt = { thread: THREAD, codexHome: '/home/dev/.codex', cwd: '/p/loja', tool: 'Bash', input: { command: 'npm publish' } };
    const signal = new AbortController().signal;

    const once = bridge(prompt, signal);
    await new Promise((r) => setTimeout(r, 30));
    expect(refreshed).toBe(2);
    permissions.decide(snapAgent(office, MAIN)!.permission!.id, { behavior: 'allow' });
    expect(await once).toEqual({ decision: 'allow', forSession: false });

    const session = bridge(prompt, signal);
    await Promise.resolve();
    permissions.decide(snapAgent(office, MAIN)!.permission!.id, { behavior: 'allow', suggestion: 0 });
    expect(await session).toEqual({ decision: 'allow', forSession: true });

    const denied = bridge(prompt, signal);
    await Promise.resolve();
    permissions.decide(snapAgent(office, MAIN)!.permission!.id, { behavior: 'deny' });
    expect(await denied).toEqual({ decision: 'deny' });
  });

  it('recusa quando o agente nunca aparece', async () => {
    const { permissions } = setup({ withAgent: false });
    const bridge = createCodexPermissionBridge({ permissions, retryDelayMs: 1, maxRetries: 2 });
    expect(await bridge({ thread: THREAD, codexHome: '/h', cwd: '/p', tool: 'Bash', input: { command: 'ls' } }, new AbortController().signal)).toEqual({ decision: 'deny' });
  });
});
