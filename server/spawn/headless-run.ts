// Um turno de um agente sem tela: roda o binário sem
// shell, lê os eventos JSONL do stdout à medida que chegam e conta duas coisas:
// - `started`: o processo disse o id da conversa (o thread do Codex), ou desistiu antes disso;
// - `finished`: o turno terminou (ok, erro e ferramentas negadas).
// Quem interpreta os eventos é o `parse` de cada ferramenta. Sem shell, com prazo e um teto por linha.
import { spawn } from 'node:child_process';
import { tr } from '../../shared/i18n';
import { firstLine } from '../messages/codex';

const LINE_MAX = 1024 * 1024;
const STDERR_MAX = 64 * 1024;
const ERROR_MAX = 300;
const DENIED_MAX = 10;

export type HeadlessStart = { ok: true; id: string; approvalPolicy?: string } | { ok: false; error: string };

/** Como o turno terminou. `denied` = ações que precisariam de aprovação e a ferramenta negou sozinha. */
export interface HeadlessOutcome {
  ok: boolean;
  error?: string;
  denied: string[];
}

export interface HeadlessRun {
  /** O processo disse o id da conversa, ou terminou/venceu antes disso. Nunca rejeita. */
  started: Promise<HeadlessStart>;
  /** Fim do turno. Nunca rejeita. */
  finished: Promise<HeadlessOutcome>;
  /** PID do processo (undefined se nem começou). */
  pid?: number;
}

/** O que o `parse` de cada ferramenta vai preenchendo com os eventos. */
export interface HeadlessState {
  id?: string;
  approvalPolicy?: string;
  /** Último erro que a ferramenta contou (evento de erro ou de turno que falhou). */
  error?: string;
  /** O turno terminou bem (evento de fim de turno). */
  done?: boolean;
  denied: string[];
}

export interface HeadlessInput {
  send: (message: Record<string, unknown>) => void;
  close: () => void;
}

export interface HeadlessRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Prazo do turno inteiro. */
  timeoutMs: number;
  /** Prazo para dizer o id da conversa (depois disso, o processo é morto e conta como falha). */
  startTimeoutMs: number;
  /** Lê um evento JSON do stdout. */
  parse: (ev: Record<string, unknown>, state: HeadlessState, input: HeadlessInput) => void;
  /** Abre stdin para um protocolo de ida e volta. */
  initialize?: (input: HeadlessInput) => void;
  /** Nome da ferramenta nas mensagens de erro ("codex", "agy"). */
  label: string;
  /** A linha do stderr que explica a falha (padrão: a primeira não vazia). */
  stderrLine?: (stderr: string) => string | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function cutError(s: string): string {
  const t = s.trim();
  return t.length > ERROR_MAX ? `${t.slice(0, ERROR_MAX - 1)}…` : t;
}

/** Junta uma ação negada à lista (sem repetir, com teto). */
export function addDenied(state: HeadlessState, name: unknown): void {
  if (typeof name !== 'string' || !name.trim() || state.denied.length >= DENIED_MAX) return;
  const n = name.trim().slice(0, 60);
  if (!state.denied.includes(n)) state.denied.push(n);
}

/** Roda um turno sem tela. Nunca lança: falha vira `{ok: false}` nas duas promessas. */
export function runHeadless(bin: string, args: string[], opts: HeadlessRunOptions): HeadlessRun {
  const state: HeadlessState = { denied: [] };
  let resolveStarted!: (r: HeadlessStart) => void;
  const started = new Promise<HeadlessStart>((r) => (resolveStarted = r));
  let resolveFinished!: (o: HeadlessOutcome) => void;
  const finished = new Promise<HeadlessOutcome>((r) => (resolveFinished = r));
  const run: HeadlessRun = { started, finished };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: [opts.initialize ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
  } catch {
    // Argumento que não dá para passar a um processo (ex.: caractere NUL no texto).
    const error = tr('o texto tem caracteres que não dá para mandar ao {0}', [opts.label]);
    resolveStarted({ ok: false, error });
    resolveFinished({ ok: false, error, denied: [] });
    return run;
  }
  run.pid = child.pid;
  const input: HeadlessInput = {
    send: (message) => {
      if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    close: () => child.stdin?.end(),
  };
  child.stdin?.on('error', () => {
    // O processo pode fechar stdin antes de stdout/stderr. O evento close dá o resultado.
  });

  let timedOut: 'start' | 'turn' | undefined;
  let spawnError: NodeJS.ErrnoException | undefined;
  let stderr = '';
  let pending = '';
  let skipping = false;

  const kill = (): void => {
    try {
      child.kill();
    } catch {
      // já saiu
    }
  };
  const startTimer = setTimeout(() => {
    if (state.id) return;
    timedOut = 'start';
    kill();
  }, opts.startTimeoutMs);
  const turnTimer = setTimeout(() => {
    timedOut = 'turn';
    kill();
  }, opts.timeoutMs);
  startTimer.unref?.();
  turnTimer.unref?.();

  const startedResult = (id: string): HeadlessStart =>
    ({ ok: true, id, ...(state.approvalPolicy ? { approvalPolicy: state.approvalPolicy } : {}) });

  const onLine = (line: string): void => {
    const t = line.trim();
    if (!t.startsWith('{')) return;
    let ev: unknown;
    try {
      ev = JSON.parse(t);
    } catch {
      return;
    }
    if (!isObj(ev)) return;
    const had = state.id;
    try {
      opts.parse(ev, state, input);
    } catch {
      // evento estranho: ignora
    }
    if (!had && state.id) {
      clearTimeout(startTimer);
      resolveStarted(startedResult(state.id));
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    let data = chunk;
    while (data) {
      const nl = data.indexOf('\n');
      const piece = nl < 0 ? data : data.slice(0, nl);
      data = nl < 0 ? '' : data.slice(nl + 1);
      if (!skipping) {
        pending += piece;
        if (pending.length > LINE_MAX) {
          pending = '';
          skipping = true;
        }
      }
      if (nl >= 0) {
        if (!skipping) onLine(pending);
        pending = '';
        skipping = false;
      }
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < STDERR_MAX) stderr += chunk.slice(0, STDERR_MAX - stderr.length);
  });
  child.on('error', (err: NodeJS.ErrnoException) => {
    spawnError = err;
  });
  child.on('close', (code) => {
    clearTimeout(startTimer);
    clearTimeout(turnTimer);
    if (pending && !skipping) onLine(pending);
    let outcome: HeadlessOutcome;
    if (spawnError && (spawnError.code === 'ENOENT' || spawnError.code === 'EACCES')) {
      outcome = { ok: false, error: tr('não consegui rodar o {0} ({1})', [opts.label, bin]), denied: [] };
    } else if (timedOut === 'start') {
      outcome = { ok: false, error: tr('o {0} não começou a conversa em {1} s', [opts.label, Math.round(opts.startTimeoutMs / 1_000)]), denied: state.denied };
    } else if (timedOut === 'turn') {
      outcome = { ok: false, error: tr('o {0} não terminou o turno em {1} min', [opts.label, Math.round(opts.timeoutMs / 60_000)]), denied: state.denied };
    } else if (code === 0 && (state.done || (!opts.initialize && !state.error))) {
      // O fim do turno vale mais que um erro avisado no meio.
      outcome = { ok: true, denied: state.denied };
    } else {
      const error = state.error ?? (opts.stderrLine ?? firstLine)(stderr) ?? tr('o {0} falhou (código {1})', [opts.label, String(code ?? '?')]);
      outcome = { ok: false, error: cutError(error), denied: state.denied };
    }
    resolveStarted(state.id ? startedResult(state.id) : { ok: false, error: outcome.error ?? tr('o {0} não começou a conversa', [opts.label]) });
    resolveFinished(outcome);
  });
  opts.initialize?.(input);
  return run;
}
