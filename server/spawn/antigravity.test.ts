// Novo agente do Antigravity: o `agy -p --output-format stream-json` (binário falso que imita os eventos reais do agy
// 1.5.21; nunca o agy de verdade), o reconhecimento dos PIDs pelo host e o lançador. Dados sintéticos.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { tempDir } from '../test/fixtures';
import { PRINT_TIMEOUT_S } from '../messages/antigravity';
import { agyPrintArgs, createAgyLauncher, createAgyStartRunner, parseAgyEvent } from './antigravity';
import { HeadlessHost, OWN_PID_MEMORY_MS } from './headless';
import type { HeadlessOutcome, HeadlessState } from './headless-run';

setQuiet(true);

const FAKE_RUNS = process.platform !== 'win32';
const CONV = '1c9227f0-4e21-47c5-a6d8-61dc05651539';

// Imita o agy -p --output-format stream-json: init primeiro; o pedido decide o resto.
const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const prompt = (args.find((a) => a.startsWith('--print=')) || '').slice('--print='.length);
if (args.some((a) => a.startsWith('--dangerously') || a.startsWith('--settings') || a.startsWith('--mode') || a.startsWith('--model'))) {
  process.stderr.write('opção proibida\\n');
  process.exit(2);
}
if (prompt === 'sem-login') {
  process.stderr.write('error: not signed in\\n');
  process.exit(1);
}
out({ event: 'init', conversation_id: '${CONV}', init: { cwd: process.cwd(), tools: ['run_command'] } });
out({ event: 'step_update', step_update: { conversation_id: '${CONV}', step_index: 0, state: 'DONE', step_type: 'user_input' } });
const result = (r) => out({ event: 'result', result: { conversation_id: '${CONV}', duration_seconds: 1, num_turns: 1, ...r } });
if (prompt === 'negado') {
  setTimeout(() => result({ status: 'SUCCESS', response: 'feito', denied_actions: [{ action: 'command', display_name: 'Bash' }] }), 100);
} else if (prompt === 'erro') {
  result({ status: 'ERROR', error: 'model overloaded' });
  process.exit(1);
} else {
  setTimeout(() => result({ status: 'SUCCESS', response: 'oi' }), 100);
}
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
const runner = () => createAgyStartRunner(bin, { env: { PATH: process.env.PATH, FAKE_AGY_LOG: log } });

describe('argumentos e eventos do agy -p', () => {
  it('pedido com "=" (nunca vira opção), stream-json, prazo e sem slash commands', () => {
    expect(agyPrintArgs('--dangerously-skip-permissions')).toEqual([
      '--print=--dangerously-skip-permissions',
      '--output-format=stream-json',
      `--print-timeout=${PRINT_TIMEOUT_S}s`,
      '--disable-slash-commands',
    ]);
  });

  it('init dá o id; result conta o fim, o erro e as ações negadas', () => {
    const s: HeadlessState = { denied: [] };
    parseAgyEvent({ event: 'init', conversation_id: 'x' }, s);
    expect(s.id).toBeUndefined();
    parseAgyEvent({ event: 'init', conversation_id: CONV }, s);
    expect(s.id).toBe(CONV);
    parseAgyEvent({ event: 'result', result: { status: 'SUCCESS', denied_actions: [{ action: 'command', display_name: 'Bash' }, { action: 'edit' }] } }, s);
    expect([s.done, s.denied]).toEqual([true, ['Bash', 'edit']]);
    parseAgyEvent({ event: 'result', result: { status: 'ERROR', error: 'quota' } }, s);
    expect(s.error).toBe('quota');
  });
});

describe('agy -p (binário falso)', () => {
  it.runIf(FAKE_RUNS)('conversa nova: id logo no começo, na pasta escolhida, sem opções que aprovam ou mudam a configuração', async () => {
    const r = runner()({ cwd: tmp.dir, prompt: '--mode=auto faça X' });
    expect(await r.started).toEqual({ ok: true, id: CONV });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls()).toEqual([{ args: agyPrintArgs('--mode=auto faça X'), cwd: tmp.dir }]);
  });

  it.runIf(FAKE_RUNS)('ações negadas no fim; erro do turno; falha antes do init com a linha do stderr', async () => {
    expect(await runner()({ cwd: tmp.dir, prompt: 'negado' }).finished).toEqual({ ok: true, denied: ['Bash'] });
    const err = runner()({ cwd: tmp.dir, prompt: 'erro' });
    expect(await err.started).toEqual({ ok: true, id: CONV });
    expect(await err.finished).toEqual({ ok: false, error: 'model overloaded', denied: [] });
    expect(await runner()({ cwd: tmp.dir, prompt: 'sem-login' }).started).toEqual({ ok: false, error: 'error: not signed in' });
    expect(await runner()({ cwd: tmp.dir, prompt: '  ' }).started).toEqual({ ok: false, error: 'o Antigravity precisa de um pedido' });
  });

  it.runIf(FAKE_RUNS)('lançador: entrega a conversa ao host, que reconhece o PID como do Habblaud; sem a pasta do CLI não roda', async () => {
    const host = new HeadlessHost();
    const launch = createAgyLauncher({ run: runner(), home: () => '/home/x/.gemini/antigravity-cli', host });
    expect(await launch({ folder: tmp.dir, prompt: 'faça X' })).toEqual({ ok: true, how: 'cli' });
    expect(host.heldList('antigravity', '/home/x/.gemini/antigravity-cli')).toEqual([{ id: CONV, cwd: tmp.dir }]);
    expect(host.heldList('antigravity', '/outra')).toEqual([]);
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
