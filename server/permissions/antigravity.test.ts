// Pedidos de aprovação do Antigravity (via `agy acp`): formatação das ferramentas, registro em processo no
// PermissionRegistry (aprovar, recusar, allow_always, remote/answerLater, abort, expiração, ações não aceitas) e
// ponte com refresh/retry para agentes recém-criados. Dados sintéticos.
import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '../../shared/types';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { antigravityToolView, createAgyPermissionBridge } from './antigravity';
import { EXPIRY_GRACE_MS, PermissionRegistry } from './registry';

const CONV = 'b98b4419-1999-4b68-b727-70c4eb4e9113';
const MAIN = `antigravity-cli:${CONV}`;

function setup(opts: { viewers?: number; answerLater?: boolean; withAgent?: boolean } = {}) {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  let viewers = opts.viewers ?? 1;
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
  if (opts.withAgent !== false) {
    office.addMain({ id: MAIN, provider: 'antigravity', account: 'antigravity-cli', sessionId: CONV, cwd: '/p/loja', role: 'Agente principal', startedAt: 0, status: 'working' });
  }
  permissions = new PermissionRegistry({
    office,
    viewers: () => viewers,
    answerLater: () => !!opts.answerLater,
    now: clock.now,
  });
  return { office, permissions, clock, setViewers: (n: number) => (viewers = n) };
}

const snapAgent = (office: Office, id: string): AgentInfo | undefined => office.commit().snapshot.agents.find((a) => a.id === id);

describe('antigravityToolView', () => {
  it('mapeia run_command, write_file, edit_file e ferramenta desconhecida com máscara de segredos', () => {
    const cmd = antigravityToolView('run_command', { CommandLine: 'gh pr merge 42', toolSummary: 'Merge PR' }, '/p/loja');
    expect(cmd).toMatchObject({ tool: 'Bash', title: 'Bash(gh pr merge 42)', input: 'gh pr merge 42', inputKind: 'command' });

    const edit = antigravityToolView('edit_file', { Path: '/p/loja/src/app.ts', Target: 'a', Replacement: 'b' }, '/p/loja');
    expect(edit).toMatchObject({ tool: 'Edit', title: 'Edit(src/app.ts)', inputKind: 'diff' });

    const write = antigravityToolView('write_file', { Path: '/p/loja/out.txt', Content: 'hello' }, '/p/loja');
    expect(write).toMatchObject({ tool: 'Write', title: 'Write(out.txt)' });

    const custom = antigravityToolView('custom_mcp', {}, '/p/loja', 'token=ghp_123456789012345678901234567890123456');
    expect(custom.tool).toBe('custom_mcp');
    expect(custom.title).not.toContain('ghp_1234567890');
  });
});

describe('PermissionRegistry: Antigravity (ACP)', () => {
  it('publica pedido com provider antigravity, resolve allow/deny e bloqueia ações não suportadas', async () => {
    const { office, permissions } = setup();
    const p1 = permissions.requestAntigravity({
      sessionId: CONV,
      cwd: '/p/loja',
      tool: 'run_command',
      args: { CommandLine: 'npm test', toolSummary: 'Rodar testes' },
    });

    const a = snapAgent(office, MAIN)!;
    expect(a.status).toBe('waiting');
    expect(a.waitingFor).toBe('aprovar uma permissão');
    expect(a.permission).toMatchObject({ provider: 'antigravity', tool: 'Bash', title: 'Bash(npm test)' });
    const id = a.permission!.id;
    expect(permissions.detail(id)).toMatchObject({ input: 'npm test', inputKind: 'command' });

    // Não aceita terminal nem interrupt.
    expect(permissions.decide(id, { behavior: 'terminal' })).toBe('unsupported');
    expect(permissions.decide(id, { behavior: 'deny', interrupt: true })).toBe('unsupported');
    expect(permissions.decide(id, { behavior: 'allow' })).toBe('ok');
    expect(await p1).toEqual({ status: 'decided', behavior: 'allow' });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();

    // Recusa direta sem motivo.
    const p2 = permissions.requestAntigravity({
      sessionId: CONV,
      cwd: '/p/loja',
      tool: 'run_command',
      args: { CommandLine: 'rm -rf dist' },
    });
    const id2 = snapAgent(office, MAIN)!.permission!.id;
    expect(permissions.decide(id2, { behavior: 'deny' })).toBe('ok');
    expect(await p2).toEqual({ status: 'decided', behavior: 'deny' });
  });

  it('sem página local: pula sem answerLater, mas aceita quando acesso remoto com permissions está ligado', async () => {
    const localOff = setup({ viewers: 0, answerLater: false });
    expect(
      await localOff.permissions.requestAntigravity({ sessionId: CONV, tool: 'run_command', args: { CommandLine: 'ls' } }),
    ).toEqual({ status: 'skipped', reason: 'no-viewers' });

    const remoteOn = setup({ viewers: 0, answerLater: true });
    const p = remoteOn.permissions.requestAntigravity({ sessionId: CONV, tool: 'run_command', args: { CommandLine: 'ls' } });
    const id = snapAgent(remoteOn.office, MAIN)!.permission!.id;
    expect(remoteOn.permissions.decide(id, { behavior: 'allow' })).toBe('ok');
    expect(await p).toEqual({ status: 'decided', behavior: 'allow' });
  });

  it('abort e expiração liberam o pedido e limpam o cartão do agente', async () => {
    const { office, permissions, clock } = setup();
    const ac = new AbortController();
    const p1 = permissions.requestAntigravity({ sessionId: CONV, tool: 'run_command', args: { CommandLine: 'sleep 1' } }, ac.signal);
    expect(snapAgent(office, MAIN)!.permission).toBeDefined();
    ac.abort();
    expect(await p1).toEqual({ status: 'released', reason: 'gone' });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();

    const p2 = permissions.requestAntigravity({ sessionId: CONV, tool: 'run_command', args: { CommandLine: 'echo 1' }, timeoutMs: 10_000 });
    expect(snapAgent(office, MAIN)!.permission).toBeDefined();
    clock.advance(10_000 + EXPIRY_GRACE_MS);
    permissions.tick();
    expect(await p2).toEqual({ status: 'released', reason: 'expired' });
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();
  });

  it('createAgyPermissionBridge: faz refresh quando agente ainda não entrou e repassa allow_always / deny do usuário', async () => {
    const { office, permissions } = setup({ withAgent: false });
    let refreshed = 0;
    const bridge = createAgyPermissionBridge({
      permissions,
      retryDelayMs: 5,
      maxRetries: 3,
      refresh: () => {
        refreshed++;
        if (refreshed === 2) {
          office.addMain({ id: MAIN, provider: 'antigravity', account: 'antigravity-cli', sessionId: CONV, cwd: '/p/loja', role: 'Agente principal', startedAt: 0, status: 'working' });
        }
      },
    });

    const ac = new AbortController();
    const promise = bridge(
      {
        sessionId: CONV,
        cwd: '/p/loja',
        tool: 'run_command',
        args: { CommandLine: 'git status' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      ac.signal,
    );

    // Aguarda o retry registrar o pedido após o segundo refresh.
    let permId: string | undefined;
    for (let i = 0; i < 20 && !permId; i++) {
      await new Promise((r) => setTimeout(r, 5));
      permId = snapAgent(office, MAIN)?.permission?.id;
    }
    expect(refreshed).toBe(2);
    expect(permId).toBeDefined();
    const info = snapAgent(office, MAIN)!.permission!;
    expect(info.suggestions).toEqual([{ index: 1, rules: ['Allow always'], destination: 'session' }]);
    expect(permissions.decide(permId!, { behavior: 'allow', suggestion: 1 })).toBe('ok');
    expect(await promise).toEqual({ decision: 'allow', optionId: 'always' });

    // Recusa explícita pelo usuário marca byUser: true.
    const denyPromise = bridge(
      {
        sessionId: CONV,
        cwd: '/p/loja',
        tool: 'run_command',
        args: { CommandLine: 'git push' },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      },
      ac.signal,
    );
    const denyId = snapAgent(office, MAIN)!.permission!.id;
    expect(permissions.decide(denyId, { behavior: 'deny' })).toBe('ok');
    expect(await denyPromise).toEqual({ decision: 'deny', byUser: true });
  });
});
