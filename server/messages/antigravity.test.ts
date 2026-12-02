// Mensagens ao Antigravity: o `agy acp` (binário falso que imita o agy 1.5.22; nunca o agy de verdade) e o registro
// com o entregador do agy — só com a conversa fechada, um turno por vez por conversa, aprovações/negações e erro do
// fim do turno no agente, separado da caixa de entrada do plugin. Relógio injetado; dados sintéticos.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentInfo } from '../../shared/types';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { tempDir } from '../test/fixtures';
import {
  createAgyPromptRunner,
  OWN_PID_MEMORY_MS,
  type AgyPromptJob,
  type AgyPromptOutcome,
  type AgyPromptResult,
  type AgyPromptRunner,
} from './antigravity';
import { ERR_AGY_BUSY, ERR_AGY_OPEN, ERR_AGY_UNAVAILABLE, ERR_GONE, MessageRegistry, type SendResult } from './registry';

setQuiet(true);

/** O binário falso é um script com shebang: no Windows o spawn (sem shell) não o roda. */
const FAKE_RUNS = process.platform !== 'win32';

const CONV = '51f4f754-7eb6-4d38-8f25-2cf103529898';
const MISSING = '00000000-0000-4000-8000-000000000000';
const DENIED = '11111111-0000-4000-8000-000000000000';
const SLOW = '22222222-0000-4000-8000-000000000000';

// Imita o agy acp (stdio JSON-RPC): initialize -> session/resume -> session/prompt -> session/close.
const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] !== 'acp' || args.some((a) => a.startsWith('--dangerously') || a.startsWith('--settings') || a.startsWith('--mode'))) {
  process.stderr.write('opção proibida\\n');
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let conv = '';
let pendingPromptId = null;
let permStep = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/resume') {
    conv = msg.params?.sessionId || '';
    if (conv.startsWith('00000000')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'conversation "' + conv + '" not found' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: conv } });
  } else if (msg.method === 'session/prompt') {
    if (conv.startsWith('11111111')) {
      pendingPromptId = msg.id;
      permStep = 1;
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: 'p1',
          method: 'session/request_permission',
          params: {
            sessionId: conv,
            toolCall: { name: 'run_command', args: { CommandLine: 'git push' }, title: 'Bash' },
            options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
          },
        });
      }, 250);
    } else if (conv.startsWith('22222222')) {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 10000);
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  } else if (msg.id === 'p1' && permStep === 1) {
    permStep = 2;
    send({
      jsonrpc: '2.0',
      id: 'p2',
      method: 'session/request_permission',
      params: {
        sessionId: conv,
        toolCall: { name: 'edit_file', args: { Path: '/tmp/a' }, title: 'edit' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      },
    });
  } else if (msg.id === 'p2' && pendingPromptId !== null) {
    const pid = pendingPromptId;
    pendingPromptId = null;
    send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
rl.on('close', () => process.exit(0));
`;

let tmp: ReturnType<typeof tempDir>;
let bin: string;
let log: string;
beforeEach(() => {
  tmp = tempDir();
  bin = join(tmp.dir, 'agy');
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  log = join(tmp.dir, 'chamadas.log');
});
afterEach(() => tmp.cleanup());

const calls = (): Array<{ args: string[]; cwd: string }> =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { args: string[]; cwd: string })
    : [];

const runner = (o: { timeoutMs?: number; now?: () => number } = {}) =>
  createAgyPromptRunner(bin, { env: { PATH: process.env.PATH, FAKE_AGY_LOG: log }, ...o });
const job = (over: Partial<AgyPromptJob> = {}): AgyPromptJob => ({ conversation: CONV, cwd: tmp.dir, text: 'oi', ...over });

describe('agy acp nas mensagens (binário falso)', () => {
  it.runIf(FAKE_RUNS)('turno ok: sobe agy acp na pasta da conversa, sem aprovar nada nem mudar a configuração', async () => {
    const r = runner()(job({ text: '--dangerously-skip-permissions\n/model x' }));
    expect(await r.started).toEqual({ ok: true });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls()).toEqual([{ args: ['acp'], cwd: tmp.dir }]);
  });

  it.runIf(FAKE_RUNS)('conversa desconhecida: recusa logo de cara com o erro do JSON-RPC', async () => {
    const r = runner()(job({ conversation: MISSING }));
    expect(await r.started).toEqual({ ok: false, error: `conversation "${MISSING}" not found` });
    expect((await r.finished).ok).toBe(false);
  });

  it.runIf(FAKE_RUNS)('turno longo: entregue após session/resume; ferramentas negadas sem handler aparecem no fim', async () => {
    const r = runner()(job({ conversation: DENIED }));
    expect(await r.started).toEqual({ ok: true });
    expect(await r.finished).toEqual({ ok: true, denied: ['Bash', 'edit'] });
  });

  it.runIf(FAKE_RUNS)('prazo esgotado; texto com NUL, id inválido e pasta inexistente nem rodam; binário ausente', async () => {
    const slow = runner({ timeoutMs: 300 })(job({ conversation: SLOW }));
    expect(await slow.started).toEqual({ ok: true });
    expect(await slow.finished).toMatchObject({ ok: false, error: expect.stringMatching(/^o agy não terminou o turno em/) });
    const before = calls().length;
    expect(await runner()(job({ text: 'a\u0000b' })).started).toEqual({ ok: false, error: 'a mensagem tem caracteres que não dá para mandar ao Antigravity' });
    expect(await runner()(job({ conversation: '../x' })).started).toEqual({ ok: false, error: 'id de conversa do Antigravity inválido' });
    expect(await runner()(job({ cwd: join(tmp.dir, 'sumiu') })).started).toMatchObject({ ok: false, error: expect.stringMatching(/^a pasta da conversa não existe mais/) });
    expect(calls()).toHaveLength(before);
    const missing = createAgyPromptRunner(join(tmp.dir, 'nao-existe'))(job());
    expect(await missing.started).toEqual({ ok: false, error: expect.stringMatching(/^não consegui rodar o agy/) });
  });
});

describe('isOwn', () => {
  it.runIf(FAKE_RUNS && process.platform === 'linux')('o PID do agy -p rodando é do Habblaud, e continua sendo por OWN_PID_MEMORY_MS depois do fim', async () => {
    let now = 0;
    const run = runner({ now: () => now });
    // O falso com turno longo dá tempo de achar o PID dele entre os filhos deste processo.
    const r = run(job({ conversation: DENIED }));
    const pids = await childPids();
    expect(pids.some((p) => run.isOwn(p))).toBe(true);
    await r.finished;
    expect(pids.some((p) => run.isOwn(p))).toBe(true);
    now += OWN_PID_MEMORY_MS;
    expect(pids.some((p) => run.isOwn(p))).toBe(false);
  });
});

/** PIDs dos filhos deste processo (o agy falso), pelo ps. */
async function childPids(): Promise<number[]> {
  const { execFileSync } = await import('node:child_process');
  await new Promise((ok) => setTimeout(ok, 100));
  const out = execFileSync('ps', ['-o', 'pid=', '--ppid', String(process.pid)], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// ---------------------------------------------------------------- registro

/** Runner controlado pelo teste: cada chamada fica pendente até `start`/`finish`. */
function manualRunner() {
  const jobs: AgyPromptJob[] = [];
  const starts: Array<(r: AgyPromptResult) => void> = [];
  const ends: Array<(o: AgyPromptOutcome) => void> = [];
  const run = ((j: AgyPromptJob) => {
    jobs.push(j);
    return {
      started: new Promise<AgyPromptResult>((ok) => starts.push(ok)),
      finished: new Promise<AgyPromptOutcome>((ok) => ends.push(ok)),
    };
  }) as AgyPromptRunner;
  run.isOwn = () => false;
  const flush = () => new Promise((ok) => setTimeout(ok, 0));
  return {
    run,
    jobs,
    start: async (i: number, r: AgyPromptResult) => (starts[i](r), flush()),
    finish: async (i: number, o: AgyPromptOutcome) => (ends[i](o), flush()),
  };
}

const MAIN = `antigravity-cli:${CONV}`;

function setup(withDeliverer = true, busy?: (agentId: string) => boolean) {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  let registry: MessageRegistry | undefined;
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: 0,
    accounts: () => [],
    sources: () => [],
    accountName: () => undefined,
    messages: () => registry?.reachable() ?? new Set(),
    now: clock.now,
  });
  office.addMain({ id: MAIN, provider: 'antigravity', account: 'antigravity-cli', sessionId: CONV, cwd: '/p/loja', role: 'Agente principal', startedAt: 0, status: 'idle' });
  const closed = new Set<string>([MAIN]);
  const m = manualRunner();
  registry = new MessageRegistry({
    office,
    antigravity: withDeliverer ? { run: m.run, target: (id) => (closed.has(id) ? { conversationId: office.get(id)!.sessionId, cwd: '/p/loja' } : undefined), busy } : undefined,
    now: clock.now,
  });
  return { office, registry, clock, closed, m };
}

const snapAgent = (office: Office, id: string): AgentInfo | undefined => office.commit().snapshot.agents.find((a) => a.id === id);

function sent(r: SendResult): string {
  if (!('message' in r)) throw new Error(`recusada: ${JSON.stringify(r)}`);
  return r.message.id;
}

describe('MessageRegistry: Antigravity (agy -p)', () => {
  it('conversa fechada: canMessage, roda na conversa e na pasta do agente, entregue quando o turno começa', async () => {
    const { office, registry, m } = setup();
    expect(snapAgent(office, MAIN)!.canMessage).toBe(true);
    const id = sent(registry.send({ agentId: MAIN, text: 'roda os testes' }));
    expect(registry.get(id)!.status).toBe('sent');
    expect(m.jobs).toEqual([{ conversation: CONV, cwd: '/p/loja', text: 'roda os testes' }]);
    await m.start(0, { ok: true });
    expect(registry.get(id)!.status).toBe('delivered');
    expect(snapAgent(office, MAIN)!.recent.some((a) => a.text === 'Mensagem pelo Habblaud' && a.detail === 'roda os testes')).toBe(true);
    // A caixa de entrada do plugin nunca entrega mensagens do Antigravity.
    expect(registry.inbox({ session: CONV })).toEqual([]);
  });

  it('pedido do Novo agente ainda rodando (busy): não recebe; quando termina, recebe', () => {
    let spawnTurn = true;
    const { office, registry, m } = setup(true, () => spawnTurn);
    expect(snapAgent(office, MAIN)!.canMessage).toBeUndefined();
    expect(registry.send({ agentId: MAIN, text: 'oi' })).toEqual({ error: 'unavailable', reason: ERR_AGY_BUSY });
    expect(m.jobs).toEqual([]);
    spawnTurn = false;
    office.markDirty();
    expect(snapAgent(office, MAIN)!.canMessage).toBe(true);
    sent(registry.send({ agentId: MAIN, text: 'oi' }));
    expect(m.jobs).toHaveLength(1);
  });

  it('um turno por vez: com o turno rodando, a próxima é recusada; no fim, ferramentas negadas e erro viram atividades', async () => {
    const { office, registry, m } = setup();
    sent(registry.send({ agentId: MAIN, text: 'um' }));
    await m.start(0, { ok: true });
    expect(snapAgent(office, MAIN)!.canMessage).toBeUndefined();
    expect(registry.send({ agentId: MAIN, text: 'dois' })).toEqual({ error: 'unavailable', reason: ERR_AGY_BUSY });
    await m.finish(0, { ok: false, error: 'quota', denied: ['Bash'] });
    const recent = snapAgent(office, MAIN)!.recent;
    expect(recent.some((a) => a.kind === 'error' && a.text === 'Precisou de permissão: continue no Antigravity' && a.detail === 'Bash')).toBe(true);
    expect(recent.some((a) => a.kind === 'error' && a.text === 'O turno pelo Habblaud falhou' && a.detail === 'quota')).toBe(true);
    expect(snapAgent(office, MAIN)!.canMessage).toBe(true);
    sent(registry.send({ agentId: MAIN, text: 'dois' }));
    expect(m.jobs.map((j) => j.text)).toEqual(['um', 'dois']);
  });

  it('recusa logo de cara vira failed (sem atividade de erro repetida)', async () => {
    const { office, registry, m } = setup();
    const id = sent(registry.send({ agentId: MAIN, text: 'oi' }));
    await m.start(0, { ok: false, error: 'conversation not found' });
    await m.finish(0, { ok: false, error: 'conversation not found', denied: [] });
    expect(registry.get(id)).toMatchObject({ status: 'failed', error: 'conversation not found' });
    expect(snapAgent(office, MAIN)!.recent.some((a) => a.text === 'O turno pelo Habblaud falhou')).toBe(false);
  });

  it('conversa aberta num agy, sem entregador ou agente que saiu: recusa com o motivo', () => {
    const { office, registry, closed } = setup();
    closed.delete(MAIN);
    expect(snapAgent(office, MAIN)!.canMessage).toBeUndefined();
    expect(registry.send({ agentId: MAIN, text: 'oi' })).toEqual({ error: 'unavailable', reason: ERR_AGY_OPEN });

    const off = setup(false);
    expect(snapAgent(off.office, MAIN)!.canMessage).toBeUndefined();
    expect(off.registry.send({ agentId: MAIN, text: 'oi' })).toEqual({ error: 'unavailable', reason: ERR_AGY_UNAVAILABLE });
  });

  it('agente que sai durante o turno: a mensagem ainda na fila falha; o fim do turno não quebra nada', async () => {
    const { office, registry, m } = setup();
    const id = sent(registry.send({ agentId: MAIN, text: 'oi' }));
    office.closeMain(MAIN);
    registry.tick();
    expect(registry.get(id)).toMatchObject({ status: 'failed', error: ERR_GONE });
    await m.start(0, { ok: true });
    await m.finish(0, { ok: true, denied: ['Bash'] });
    expect(registry.get(id)!.status).toBe('failed');
  });
});
