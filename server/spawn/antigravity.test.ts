// Novo agente do Antigravity: o `agy acp` (servidor ACP falso que imita o agy 1.5.22; nunca o agy de verdade),
// o reconhecimento dos PIDs pelo host, o encaminhamento de permissões e o lançador. Dados sintéticos.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { tempDir } from '../test/fixtures';
import { createAgyLauncher, createAgyStartRunner, runManagedAgyTurn } from './antigravity';
import { HeadlessHost, OWN_PID_MEMORY_MS, type ManagedAgyMode } from './headless';
import type { HeadlessOutcome } from './headless-run';

setQuiet(true);

const FAKE_RUNS = process.platform !== 'win32';
const CONV = '1c9227f0-4e21-47c5-a6d8-61dc05651539';

// Imita o agy acp (stdio JSON-RPC): initialize -> session/new -> session/prompt -> session/close.
const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] !== 'acp' || args.some((a) => a.startsWith('--dangerously') || a.startsWith('--settings') || a.startsWith('--mode') || a.startsWith('--model'))) {
  process.stderr.write('opção proibida\\n');
  process.exit(2);
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    if (process.env.FAKE_AGY_NO_LOGIN === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'error: not signed in' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${CONV}' } });
  } else if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const prompt = msg.params?.prompt?.[0]?.text ?? '';
    if (prompt === 'negado') {
      pendingPromptId = msg.id;
      send({
        jsonrpc: '2.0',
        id: 'p1',
        method: 'session/request_permission',
        params: {
          sessionId: '${CONV}',
          toolCall: { name: 'run_command', args: { CommandLine: 'git push' }, title: 'Bash' },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
        },
      });
    } else if (prompt === 'erro') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'model overloaded' } });
    } else {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 50);
    }
  } else if (msg.id === 'p1' && pendingPromptId !== null) {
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
const runner = (envExtra: NodeJS.ProcessEnv = {}) =>
  createAgyStartRunner(bin, { env: { PATH: process.env.PATH, FAKE_AGY_LOG: log, ...envExtra } });

describe('agy acp no Novo agente (binário falso)', () => {
  it.runIf(FAKE_RUNS)('conversa nova: id logo no começo, na pasta escolhida, sem opções que aprovam ou mudam a configuração', async () => {
    const r = runner()({ cwd: tmp.dir, prompt: '--mode=auto faça X' });
    expect(await r.started).toEqual({ ok: true, id: CONV });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls()).toEqual([{ args: ['acp'], cwd: tmp.dir }]);
  });

  it.runIf(FAKE_RUNS)('ações negadas sem handler; erro do turno; falha antes de session/new; prompt vazio', async () => {
    expect(await runner()({ cwd: tmp.dir, prompt: 'negado' }).finished).toEqual({ ok: true, denied: ['Bash'] });
    const err = runner()({ cwd: tmp.dir, prompt: 'erro' });
    expect(await err.started).toEqual({ ok: true, id: CONV });
    expect(await err.finished).toEqual({ ok: false, error: 'model overloaded', denied: [] });
    expect(await runner({ FAKE_AGY_NO_LOGIN: '1' })({ cwd: tmp.dir, prompt: 'oi' }).started).toEqual({ ok: false, error: 'error: not signed in' });
    expect(await runner()({ cwd: tmp.dir, prompt: '  ' }).started).toEqual({ ok: false, error: 'o Antigravity precisa de um pedido' });
  });

  it.runIf(FAKE_RUNS)('lançador: entrega a conversa ao host, que reconhece o PID como do Habblaud; sem a pasta do CLI não roda', async () => {
    const host = new HeadlessHost();
    const launch = createAgyLauncher({ run: runner(), home: () => '/home/x/.gemini/antigravity-cli', host });
    expect(await launch({ folder: tmp.dir, prompt: 'faça X' })).toEqual({ ok: true, how: 'cli' });
    expect(host.heldList('antigravity', '/home/x/.gemini/antigravity-cli')).toEqual([{ id: CONV, cwd: tmp.dir }]);
    expect(host.heldList('antigravity', '/outra')).toEqual([]);
    expect(host.get('antigravity', CONV)?.agyMode).toEqual({ desired: 'default', active: 'default' });
    const none = createAgyLauncher({ run: runner(), home: () => undefined, host });
    expect((await none({ folder: tmp.dir, prompt: 'x' })).ok).toBe(false);
    expect(calls()).toHaveLength(1);
  });
});

describe('HeadlessHost: PIDs do Habblaud', () => {
  it('rodando e até OWN_PID_MEMORY_MS depois do fim', async () => {
    let clock = 0;
    const host = new HeadlessHost({ now: () => clock });
    let end!: (o: HeadlessOutcome) => void;
    const finished = new Promise<HeadlessOutcome>((r) => (end = r));
    host.track('antigravity', CONV, { cwd: '/p', home: '/h' }, { pid: 4242, finished }, 'message');
    expect([host.isOwnPid(4242), host.isOwnPid(1)]).toEqual([true, false]);
    clock += 10 * OWN_PID_MEMORY_MS;
    expect(host.isOwnPid(4242)).toBe(true);
    end({ ok: true, denied: [] });
    await finished;
    await Promise.resolve();
    clock += OWN_PID_MEMORY_MS - 1;
    expect(host.isOwnPid(4242)).toBe(true);
    clock += 1;
    expect(host.isOwnPid(4242)).toBe(false);
  });
});


it('captura o modo do turno e preserva a escolha feita enquanto ele começa', async () => {
  const host = new HeadlessHost();
  const mode: ManagedAgyMode = { active: 'default', desired: 'auto' };
  const run = runManagedAgyTurn((selected) => {
    expect(selected).toBe('auto');
    return { started: Promise.resolve({ ok: true }), finished: Promise.resolve({ ok: true, denied: [] }) };
  }, mode, () => {});
  host.track('antigravity', CONV, { cwd: tmp.dir, home: '/home/x', agyMode: mode }, run, 'message');
  mode.desired = 'plan';
  expect(mode.active).toBe('default');
  await run.started;
  expect(host.get('antigravity', CONV)?.agyMode).toEqual({ active: 'auto', desired: 'plan' });

  const failed = runManagedAgyTurn((selected) => {
    expect(selected).toBe('plan');
    return { started: Promise.resolve({ ok: false }) };
  }, mode, () => {});
  await failed.started;
  expect(mode).toEqual({ active: 'auto', desired: 'plan' });
});
