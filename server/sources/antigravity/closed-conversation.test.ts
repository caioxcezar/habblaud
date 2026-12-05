// AntigravitySource.closedConversation: só a conversa do Antigravity CLI que comprovadamente nenhum `agy` (fora os do
// próprio Habblaud) mantém aberta recebe mensagem pelo `agy -p` (messages/antigravity.ts). Travas, PIDs e relógio
// injetados; dados sintéticos.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { HOOK_QUIET_MS, AntigravitySource, type AntigravitySourceOptions } from './source';
import { transcriptFileOf } from './transcript';

const CONV = '51f4f754-7eb6-4d38-8f25-2cf103529898';
const OWN = 5000;
const OTHER = 6000;

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setup(folder: 'antigravity-cli' | 'antigravity', over: Partial<AntigravitySourceOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'habblaud-agy-closed-'));
  tmpDirs.push(root);
  const dir = join(root, '.gemini', folder);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(dir, 'brain', CONV, '.system_generated', 'logs'), { recursive: true });
  writeFileSync(transcriptFileOf(dir, CONV), '');
  let now = Date.now();
  const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: now,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: () => undefined,
  });
  const source = new AntigravitySource({ accounts, office, dirs: [dir], env: {}, home: root, pollMs: 60_000, now: () => now, ...over });
  return { source, office, dir, repo, agentId: `${folder}:${CONV}`, advance: (ms: number) => (now += ms) };
}

const isOwn = (pid: number) => pid === OWN;

describe('AntigravitySource.closedConversation', () => {
  it('com travas legíveis: fechada sem trava; aberta com a trava de outro agy; a trava do próprio Habblaud não conta', () => {
    const locks = new Map<string, number>();
    let dir = '';
    const s = setup('antigravity-cli', { readLocks: () => new Map([[dir, locks]]), isAlive: () => true });
    dir = s.dir;
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'PreInvocation', conversationId: CONV, cwd: s.repo });
    s.source.poll();
    // Hook recente sem PID: pode ser um agy aberto, então ainda não.
    expect(s.source.closedConversation(s.agentId, isOwn)).toBeUndefined();
    s.advance(HOOK_QUIET_MS);
    s.source.poll();
    expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: CONV, cwd: s.repo });

    locks.set(CONV, OTHER);
    s.source.poll();
    expect(s.source.closedConversation(s.agentId, isOwn)).toBeUndefined();
    locks.set(CONV, OWN);
    s.source.poll();
    expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: CONV, cwd: s.repo });
    // Hook do próprio agy -p não segura a conversa; de outro agy, segura.
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV, cwd: s.repo }, { pid: OWN });
    expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: CONV, cwd: s.repo });
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV, cwd: s.repo }, { pid: OTHER });
    expect(s.source.closedConversation(s.agentId, isOwn)).toBeUndefined();
    s.source.stop();
  });

  it('sem travas legíveis: só um PID conhecido que já morreu (ou é do Habblaud) prova que fechou', () => {
    const alive = new Set<number>([OTHER]);
    const s = setup('antigravity-cli', { readLocks: () => null, isAlive: (pid) => alive.has(pid) });
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'SessionStart', conversationId: CONV, cwd: s.repo });
    s.advance(HOOK_QUIET_MS);
    // Sem trava nem PID: na dúvida, não.
    expect(s.source.closedConversation(s.agentId, isOwn)).toBeUndefined();
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV, cwd: s.repo }, { pid: OTHER });
    s.advance(HOOK_QUIET_MS);
    expect(s.source.closedConversation(s.agentId, isOwn)).toBeUndefined();
    alive.delete(OTHER);
    expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: CONV, cwd: s.repo });
    s.source.stop();
  });

  it('conversa do Novo agente: entra na pasta do Habblaud e fica no escritório entre os turnos, fechada para mensagens', () => {
    const locks = new Map<string, number>();
    let dir = '';
    let held: Array<{ id: string; cwd: string }> = [];
    const s = setup('antigravity-cli', { readLocks: () => new Map([[dir, locks]]), isAlive: () => false, held: (d) => (d === dir ? held : []) });
    dir = s.dir;
    // Turno do pedido inicial: o agy -p do Habblaud segura a trava.
    held = [{ id: CONV, cwd: s.repo }];
    const at = new Date().toISOString();
    writeFileSync(
      transcriptFileOf(s.dir, CONV),
      `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at, content: '<USER_REQUEST>\nfaça X\n</USER_REQUEST>' })}\n`,
    );
    locks.set(CONV, OWN);
    mkdirSync(join(s.dir, 'presence'), { recursive: true });
    writeFileSync(join(s.dir, 'presence', `${CONV}.lock`), '');
    s.source.poll();
    expect(s.office.get(s.agentId)).toMatchObject({ provider: 'antigravity', roomId: s.repo });
    expect(s.source.cliConfigDir()).toBe(s.dir);
    // Fim do turno: a trava some, mas o Habblaud segura a conversa.
    locks.delete(CONV);
    s.source.poll();
    s.advance(60_000);
    s.source.poll();
    expect(s.office.get(s.agentId)?.status).not.toBe('offline');
    expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: CONV, cwd: s.repo });
    // Soltou (HOLD_MS venceu): fecha como qualquer conversa sem trava.
    held = [];
    s.source.poll();
    s.advance(5_000);
    s.source.poll();
    expect(s.office.get(s.agentId)?.status ?? 'offline').toBe('offline');
    s.source.stop();
  });

  it('encerra na hora a conversa liberada mesmo quando o transcript ainda é recente e não há travas', () => {
    let finishedAt: number | undefined;
    const s = setup('antigravity-cli', { readLocks: () => null, expiredTurnAt: () => finishedAt });
    s.source.applyHookEvent('antigravity-cli', { hookEventName: 'PreInvocation', conversationId: CONV, cwd: s.repo });
    s.source.poll();
    expect(s.office.get(s.agentId)?.status).toBe('working');
    s.source.finishTurn(CONV);
    expect(s.office.get(s.agentId)?.status).toBe('idle');
    finishedAt = s.advance(1_000);
    s.advance(60_000);
    s.source.poll();
    expect(s.office.get(s.agentId)?.status).toBe('offline');
    s.source.poll();
    expect(s.office.get(s.agentId)?.status).toBe('offline');
  });

  it('nunca: conversa do App, Docker ou agente desconhecido', () => {
    const app = setup('antigravity', { readLocks: () => new Map(), isAlive: () => false });
    app.source.applyHookEvent('antigravity', { hookEventName: 'Stop', conversationId: CONV, cwd: app.repo }, { pid: OTHER });
    app.advance(HOOK_QUIET_MS);
    expect(app.source.closedConversation(app.agentId, isOwn)).toBeUndefined();
    expect(app.source.closedConversation('antigravity-cli:nada', isOwn)).toBeUndefined();

    const docker = setup('antigravity-cli', { inDocker: true });
    docker.source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV, cwd: docker.repo });
    docker.advance(HOOK_QUIET_MS);
    expect(docker.source.closedConversation(docker.agentId, isOwn)).toBeUndefined();
    app.source.stop();
    docker.source.stop();
  });
});

it.each(['hook', 'lock'])('acompanha a nova conversa e detecta retomada da anterior por %s', (via) => {
  const next = 'a8671c5e-3f85-47f1-b778-6ed13d19a628';
  let held: Array<{ id: string; cwd: string }> = [];
  const locks = new Map<string, number>();
  const s = setup('antigravity-cli', { readLocks: () => new Map([[dir, locks]]), held: () => held });
  const dir = s.dir;
  held = [{ id: CONV, cwd: s.repo }];
  const old = transcriptFileOf(s.dir, CONV);
  const originalText = JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'pedido antigo' }) + '\n';
  writeFileSync(old, originalText);
  s.source.poll();
  const original = s.office.get(s.agentId)!;
  expect(original.sessionId).toBe(CONV);

  held = [{ id: next, cwd: s.repo }];
  s.source.replaceConversation('antigravity-cli', s.agentId, CONV, next, s.repo);
  s.office.replaceSession(s.agentId, next, `antigravity-cli:${next}`);
  s.source.poll();

  expect(s.office.list()).toHaveLength(1);
  expect(s.office.get(s.agentId)).toMatchObject({ name: original.name, sessionId: next });
  expect(s.source.closedConversation(s.agentId, isOwn)).toEqual({ conversationId: next, cwd: s.repo });
  expect(s.source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV })).toBe(false);
  expect(readFileSync(old, 'utf8')).toBe(originalText);
  if (via === 'hook') {
    expect(s.source.applyHookEvent('antigravity-cli', { hookEventName: 'SessionStart', conversationId: CONV, cwd: s.repo })).toBe(true);
  } else {
    locks.set(CONV, OTHER);
    s.source.poll();
  }
  const resumed = s.office.list().find((a) => a.sessionId === CONV)!;
  expect(resumed.id).not.toBe(s.agentId);
  expect(s.source.transcriptPathOf(resumed.id)).toBe(old);
  expect(s.office.get(s.agentId)?.sessionId).toBe(next);
  s.source.stop();
});
