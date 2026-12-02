// Agentes do Codex começados pelo escritório (Novo agente, issue #36): um thread novo por `codex exec --json` na pasta
// escolhida, e as instruções seguintes pela caixa de mensagens por `codex exec resume --json <thread> -- <texto>`.
//
// Conferido no codex-cli 0.172.0 (Linux):
// - o `thread.started` (com o `thread_id`) é o primeiro evento do `--json`, antes do turno: dá para devolver o agente
//   na hora; o rollout é o mesmo que a fonte do Codex já lê (session_meta com source "exec");
// - o thread fica com o lock (thread-writer-locks/) só enquanto o processo roda: depois do turno, nenhum dono o
//   carrega, e um `codex queue` fica parado na fila (com --resume, ele pede um daemon local que não está no ar). Por
//   isso a instrução seguinte vai por `codex exec resume`, que retoma o mesmo thread e roda um turno sem tela; um
//   turno por vez (spawn/headless.ts), senão dois processos escreveriam no mesmo thread;
// - pasta fora de um repositório ou não confiável: o Codex recusa na hora ("Not inside a trusted directory and
//   --skip-git-repo-check was not specified"), e o Habblaud mostra isso. Nunca passa --skip-git-repo-check;
// - o pedido vai depois de `--` (um pedido "-x" ou "resume" continua sendo pedido).
// Nunca usa --dangerously-bypass-approvals-and-sandbox, --dangerously-bypass-hook-trust, --trust, -c, --enable,
// --disable, --sandbox nem --approve-for-me: o sandbox e as aprovações ficam como a pessoa configurou no Codex (no
// modo sem tela, o que precisaria de aprovação não é aprovado sozinho). CODEX_HOME = a pasta da conta escolhida.
import { isAbsolute } from 'node:path';
import { tr } from '../../shared/i18n';
import { firstLine, THREAD_ID } from '../messages/codex';
import type { HeadlessHost } from './headless';
import { cutError, runHeadless, type HeadlessRun, type HeadlessState } from './headless-run';
import type { ProviderLauncher } from './spawn';

/** Prazo para o Codex dizer o thread (ele sobe e confere a pasta antes). */
export const CODEX_START_TIMEOUT_MS = 30_000;
/** Prazo de um turno sem tela (o processo é morto depois disso). */
export const CODEX_TURN_TIMEOUT_MS = 60 * 60_000;

export interface CodexExecJob {
  /** Pasta CODEX_HOME da conta. */
  codexHome: string;
  /** Pasta do projeto (o turno roda nela). */
  cwd: string;
  /** Thread a retomar; ausente = thread novo. */
  thread?: string;
  /** O pedido ou a mensagem, como foi digitado. */
  text: string;
}

export type CodexExecRunner = (job: CodexExecJob) => HeadlessRun;

/** Argumentos do `codex`: thread novo (`exec`) ou retomado (`exec resume <id>`), sempre com o texto depois de `--`. */
export function codexExecArgs(job: Pick<CodexExecJob, 'thread' | 'text'>): string[] {
  return job.thread ? ['exec', 'resume', '--json', job.thread, '--', job.text] : ['exec', '--json', '--', job.text];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Um evento do `codex exec --json`: thread.started (id), error/turn.failed (erro), turn.completed (fim). */
export function parseCodexEvent(ev: Record<string, unknown>, state: HeadlessState): void {
  switch (ev.type) {
    case 'thread.started':
      if (typeof ev.thread_id === 'string' && THREAD_ID.test(ev.thread_id)) state.id ??= ev.thread_id;
      break;
    case 'error':
      if (typeof ev.message === 'string' && ev.message.trim()) state.error = cutError(ev.message);
      break;
    case 'turn.failed': {
      const msg = isObj(ev.error) ? ev.error.message : undefined;
      state.error = typeof msg === 'string' && msg.trim() ? cutError(msg) : (state.error ?? tr('o turno do Codex falhou'));
      break;
    }
    case 'turn.completed':
      // Um `error` antes (reconexão do stream) não conta: o turno terminou bem.
      state.done = true;
      delete state.error;
      break;
  }
}

/** A linha do stderr do Codex que explica a falha (a última: antes vem "Reading additional input from stdin..."). */
export function codexStderrLine(stderr: string): string | undefined {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Reading (additional )?(input|prompt) from stdin/i.test(l));
  return firstLine(lines[lines.length - 1]);
}

/** Frase para a tela quando o Codex recusou a pasta. */
export function codexNote(error: string): string {
  return /trusted directory|skip-git-repo-check/i.test(error)
    ? tr('a pasta não é confiável para o Codex (ou não é um repositório git): rode `codex` nela uma vez no computador e aceite o aviso')
    : error;
}

/** Roda `codex exec` com o binário dado. */
export function createCodexExecRunner(bin: string, opts: { env?: NodeJS.ProcessEnv; startTimeoutMs?: number; timeoutMs?: number } = {}): CodexExecRunner {
  return (job) => {
    const fail = (error: string): HeadlessRun => ({ started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) });
    if (job.thread !== undefined && !THREAD_ID.test(job.thread)) return fail(tr('id de thread do Codex inválido'));
    if (!isAbsolute(job.codexHome)) return fail(tr('pasta da conta do Codex inválida'));
    if (!job.text.trim()) return fail(tr('o Codex precisa de um pedido'));
    return runHeadless(bin, codexExecArgs(job), {
      cwd: job.cwd,
      env: { ...(opts.env ?? process.env), CODEX_HOME: job.codexHome },
      startTimeoutMs: opts.startTimeoutMs ?? CODEX_START_TIMEOUT_MS,
      timeoutMs: opts.timeoutMs ?? CODEX_TURN_TIMEOUT_MS,
      parse: parseCodexEvent,
      label: 'codex',
      stderrLine: codexStderrLine,
    });
  };
}

/**
 * Lançador do Novo agente para o Codex: começa o thread na pasta, espera o `thread.started` e entrega o turno ao host
 * (a conversa fica no escritório e recebe as mensagens seguintes). `codexHome` = a pasta da conta usada.
 */
export function createCodexLauncher(opts: { run: CodexExecRunner; codexHome: () => string | undefined; host: HeadlessHost }): ProviderLauncher {
  return async (req) => {
    const home = opts.codexHome();
    if (!home) return { ok: false, error: tr('nenhuma conta do Codex encontrada neste computador') };
    const run = opts.run({ codexHome: home, cwd: req.folder, text: req.prompt });
    const s = await run.started;
    if (!s.ok) return { ok: false, error: codexNote(s.error) };
    opts.host.track('codex', s.id, { cwd: req.folder, home }, run, 'spawn');
    return { ok: true, how: 'cli' };
  };
}
