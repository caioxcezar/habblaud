// Novo agente do Codex: o `codex exec --json` / `codex exec resume --json` (binário falso que imita os eventos reais do
// codex-cli 0.172.0; nunca o Codex de verdade), o host das conversas sem tela e o lançador. Dados sintéticos.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { tempDir } from '../test/fixtures';
import { codexExecArgs, codexNote, codexStderrLine, createCodexExecRunner, createCodexLauncher, parseCodexEvent, type CodexExecJob } from './codex';
import { HeadlessHost, HOLD_MS } from './headless';
import type { HeadlessOutcome, HeadlessRun, HeadlessState } from './headless-run';

setQuiet(true);

/** O binário falso é um script com shebang: no Windows o spawn (sem shell) não o roda. */
const FAKE_RUNS = process.platform !== 'win32';

const NEW = '01a233b3-1efe-7493-b0c9-111c0c0cd18b';
const OLD = '019f0000-0000-7000-8000-000000000001';

// Imita o codex exec --json: thread.started primeiro; o pedido decide o resto.
const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, cwd: process.cwd(), home: process.env.CODEX_HOME }) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const prompt = args[args.length - 1];
const opts = args.slice(0, args.indexOf('--'));
if (opts.some((a) => a.startsWith('--dangerously') || a.startsWith('--skip') || a === '-c' || a.startsWith('--sandbox'))) {
  process.stderr.write('opção proibida\\n');
  process.exit(2);
}
if (prompt === 'pasta-ruim') {
  process.stderr.write('Reading additional input from stdin...\\nNot inside a trusted directory and --skip-git-repo-check was not specified.\\n');
  process.exit(1);
}
const thread = args[1] === 'resume' ? args[3] : '${NEW}';
out({ type: 'thread.started', thread_id: thread });
out({ type: 'turn.started' });
if (prompt === 'limite') {
  out({ type: 'error', message: 'You have hit your usage limit.' });
  out({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } });
  process.exit(1);
} else if (prompt === 'reconecta') {
  out({ type: 'error', message: 'Reconnecting... 1/5' });
  setTimeout(() => out({ type: 'turn.completed', usage: {} }), 50);
} else if (prompt === 'lento') {
  setTimeout(() => { out({ type: 'turn.completed' }); }, 10000);
} else if (prompt === 'mudo') {
  // não diz o thread
} else {
  setTimeout(() => { out({ type: 'item.completed', item: { type: 'agent_message', text: 'feito' } }); out({ type: 'turn.completed', usage: {} }); }, 100);
}
`;
// "mudo" precisa sair do roteiro antes do thread.started.
const MUTE = SCRIPT.replace("out({ type: 'thread.started', thread_id: thread });", "if (prompt !== 'mudo') out({ type: 'thread.started', thread_id: thread });").replace("// não diz o thread", 'setTimeout(() => {}, 10000);');

let tmp: ReturnType<typeof tempDir>;
let bin: string;
let log: string;
beforeEach(() => {
  tmp = tempDir();
  bin = join(tmp.dir, 'codex');
  writeFileSync(bin, MUTE);
  chmodSync(bin, 0o755);
  log = join(tmp.dir, 'chamadas.log');
});
afterEach(() => tmp.cleanup());

const calls = (): Array<{ args: string[]; cwd: string; home: string }> =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { args: string[]; cwd: string; home: string })
    : [];

const runner = (o: { startTimeoutMs?: number; timeoutMs?: number } = {}) => createCodexExecRunner(bin, { env: { PATH: process.env.PATH, FAKE_CODEX_LOG: log }, ...o });
const job = (over: Partial<CodexExecJob> = {}): CodexExecJob => ({ codexHome: join(tmp.dir, 'home'), cwd: tmp.dir, text: 'faça X', ...over });

describe('argumentos e eventos do codex exec', () => {
  it('thread novo ou retomado, sempre com o texto depois de "--"', () => {
    expect(codexExecArgs({ text: '-x resume' })).toEqual(['exec', '--json', '--', '-x resume']);
    expect(codexExecArgs({ thread: OLD, text: 'mais' })).toEqual(['exec', 'resume', '--json', OLD, '--', 'mais']);
  });

  it('thread.started dá o id (só UUID); erro e turno que falhou; turno concluído', () => {
    const s: HeadlessState = { denied: [] };
    parseCodexEvent({ type: 'thread.started', thread_id: 'nome-qualquer' }, s);
    expect(s.id).toBeUndefined();
    parseCodexEvent({ type: 'thread.started', thread_id: NEW }, s);
    parseCodexEvent({ type: 'thread.started', thread_id: OLD }, s);
    expect(s.id).toBe(NEW);
    parseCodexEvent({ type: 'error', message: 'limite' }, s);
    expect(s.error).toBe('limite');
    parseCodexEvent({ type: 'turn.failed', error: { message: 'limite de uso' } }, s);
    expect(s.error).toBe('limite de uso');
    parseCodexEvent({ type: 'turn.completed' }, s);
    expect(s.done).toBe(true);
  });

  it('stderr: a linha que explica (não o "Reading additional input"); pasta não confiável vira dica', () => {
    const err = 'Reading additional input from stdin...\nNot inside a trusted directory and --skip-git-repo-check was not specified.\n';
    expect(codexStderrLine(err)).toBe('Not inside a trusted directory and --skip-git-repo-check was not specified.');
    expect(codexStderrLine('')).toBeUndefined();
    expect(codexNote(codexStderrLine(err)!)).toMatch(/não é confiável para o Codex/);
    expect(codexNote('outro erro')).toBe('outro erro');
  });
});

describe('codex exec (binário falso)', () => {
  it.runIf(FAKE_RUNS)('thread novo: id logo no começo, na pasta e com o CODEX_HOME da conta, sem opções perigosas', async () => {
    const r = runner()(job({ text: '--dangerously-bypass-approvals-and-sandbox' }));
    expect(await r.started).toEqual({ ok: true, id: NEW });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls()).toEqual([{ args: ['exec', '--json', '--', '--dangerously-bypass-approvals-and-sandbox'], cwd: tmp.dir, home: join(tmp.dir, 'home') }]);
  });

  it.runIf(FAKE_RUNS)('resume: mesmo thread; turno que falha depois de começar (limite de uso) conta no fim', async () => {
    const r = runner()(job({ thread: OLD, text: 'limite' }));
    expect(await r.started).toEqual({ ok: true, id: OLD });
    expect(await r.finished).toEqual({ ok: false, error: 'You have hit your usage limit.', denied: [] });
    expect(calls()[0].args).toEqual(['exec', 'resume', '--json', OLD, '--', 'limite']);
  });

  it.runIf(FAKE_RUNS)('erro transitório (reconexão) seguido de turn.completed e retorno 0: o turno deu certo', async () => {
    const r = runner()(job({ text: 'reconecta' }));
    expect(await r.started).toEqual({ ok: true, id: NEW });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    const s: HeadlessState = { denied: [] };
    parseCodexEvent({ type: 'error', message: 'Reconnecting... 1/5' }, s);
    parseCodexEvent({ type: 'turn.completed' }, s);
    expect([s.done, s.error]).toEqual([true, undefined]);
  });

  it.runIf(FAKE_RUNS)('pasta recusada: falha antes do thread, com a linha certa do stderr', async () => {
    const r = runner()(job({ text: 'pasta-ruim' }));
    expect(await r.started).toEqual({ ok: false, error: 'Not inside a trusted directory and --skip-git-repo-check was not specified.' });
    expect((await r.finished).ok).toBe(false);
  });

  it.runIf(FAKE_RUNS)('prazos: sem thread a tempo, e turno longo demais (o processo é morto)', async () => {
    const mute = runner({ startTimeoutMs: 200 })(job({ text: 'mudo' }));
    expect(await mute.started).toEqual({ ok: false, error: 'o codex não começou a conversa em 0 s' });
    const slow = runner({ timeoutMs: 300 })(job({ text: 'lento' }));
    expect(await slow.started).toEqual({ ok: true, id: NEW });
    expect(await slow.finished).toEqual({ ok: false, error: 'o codex não terminou o turno em 0 min', denied: [] });
  });

  it('id inválido, pasta da conta relativa, pedido vazio e binário ausente nem rodam', async () => {
    expect(await runner()(job({ thread: 'x; rm -rf /' })).started).toEqual({ ok: false, error: 'id de thread do Codex inválido' });
    expect(await runner()(job({ codexHome: 'relativa' })).started).toEqual({ ok: false, error: 'pasta da conta do Codex inválida' });
    expect(await runner()(job({ text: '  ' })).started).toEqual({ ok: false, error: 'o Codex precisa de um pedido' });
    const missing = createCodexExecRunner(join(tmp.dir, 'nao-existe'))(job());
    expect(await missing.started).toEqual({ ok: false, error: `não consegui rodar o codex (${join(tmp.dir, 'nao-existe')})` });
    expect(calls()).toEqual([]);
  });
});

/** Um turno controlado pelo teste. */
function fakeRun(): { run: HeadlessRun; end: (o: HeadlessOutcome) => void } {
  let end!: (o: HeadlessOutcome) => void;
  const finished = new Promise<HeadlessOutcome>((r) => (end = r));
  return { run: { started: Promise.resolve({ ok: true, id: NEW }), finished }, end };
}

describe('HeadlessHost', () => {
  it('ocupado durante o turno; no escritório por HOLD_MS depois; conta confere; aviso no fim', async () => {
    let clock = 1_000;
    const ended: Array<{ id: string; ok: boolean; kind: string }> = [];
    const host = new HeadlessHost({ now: () => clock, onFinished: (c, o, kind) => ended.push({ id: c.id, ok: o.ok, kind }) });
    expect(host.holds('codex', NEW)).toBe(false);
    const t = fakeRun();
    host.track('codex', NEW, { cwd: '/p', home: '/h' }, t.run, 'spawn');
    expect([host.holds('codex', NEW, '/h'), host.holds('codex', NEW, '/outra'), host.busy('codex', NEW)]).toEqual([true, false, true]);
    clock += 10 * HOLD_MS; // turno longo: continua segurando enquanto roda
    expect(host.holds('codex', NEW)).toBe(true);
    t.end({ ok: false, error: 'x', denied: [] });
    await t.run.finished;
    await Promise.resolve();
    expect(ended).toEqual([{ id: NEW, ok: false, kind: 'spawn' }]);
    expect([host.busy('codex', NEW), host.holds('codex', NEW)]).toEqual([false, true]);
    expect(host.get('codex', NEW)).toMatchObject({ cwd: '/p', home: '/h' });
    clock += HOLD_MS - 1;
    expect(host.holds('codex', NEW)).toBe(true);
    clock += 1;
    expect(host.holds('codex', NEW)).toBe(false);
    expect(host.get('codex', NEW)).toBeUndefined();
  });
});

describe('lançador do Codex', () => {
  it.runIf(FAKE_RUNS)('começa o thread na conta e o entrega ao host; pasta recusada vira dica; sem conta não roda', async () => {
    const host = new HeadlessHost();
    const launch = createCodexLauncher({ run: runner(), codexHome: () => join(tmp.dir, 'home'), host });
    expect(await launch({ folder: tmp.dir, prompt: 'faça X' })).toEqual({ ok: true, how: 'cli' });
    expect(host.holds('codex', NEW, join(tmp.dir, 'home'))).toBe(true);
    const bad = await launch({ folder: tmp.dir, prompt: 'pasta-ruim' });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toMatch(/não é confiável para o Codex/);
    const none = createCodexLauncher({ run: runner(), codexHome: () => undefined, host });
    expect(await none({ folder: tmp.dir, prompt: 'x' })).toEqual({ ok: false, error: 'nenhuma conta do Codex encontrada neste computador' });
  });
});
