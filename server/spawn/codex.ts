// Novo agente e retomada de threads do Habblaud pelo app-server local do Codex, via stdio.
// O pedido é texto de um turn/start. O Codex carrega a conta e o sandbox normalmente, e o Habblaud
// recusa as solicitações de aprovação encaminhadas ao cliente. Nenhum socket é aberto para o cliente.
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tr } from '../../shared/i18n';
import { createCodexQueueRunner, firstLine, THREAD_ID } from '../messages/codex';
import type { Attachment } from './attachments';
import type { HeadlessHost } from './headless';
import { addDenied, cutError, runHeadless, type HeadlessInput, type HeadlessRun, type HeadlessState } from './headless-run';
import type { LaunchResult, SpawnRequest } from './spawn';

export const CODEX_START_TIMEOUT_MS = 30_000;
export const CODEX_TURN_TIMEOUT_MS = 60 * 60_000;

export interface CodexExecJob {
  codexHome: string;
  cwd: string;
  thread?: string;
  text: string;
}

export type CodexExecRunner = (job: CodexExecJob) => HeadlessRun;

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/** Exige um repositório como o codex exec, inclusive quando .git é um arquivo de worktree. */
function insideRepo(folder: string): boolean {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

function denyRequest(ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput): void {
  const reply = (result: Record<string, unknown>) => io.send({ id: ev.id, result });
  switch (ev.method) {
    case 'item/commandExecution/requestApproval':
      addDenied(state, tr('Comando'));
      return reply({ decision: 'decline' });
    case 'item/fileChange/requestApproval':
      addDenied(state, tr('Alteração de arquivos'));
      return reply({ decision: 'decline' });
    case 'item/permissions/requestApproval':
      addDenied(state, tr('Permissões'));
      return reply({ permissions: {}, scope: 'turn' });
    case 'mcpServer/elicitation/request':
      addDenied(state, tr('Ferramenta MCP'));
      return reply({ action: 'decline' });
    default:
      if (typeof ev.method === 'string' && ev.method.endsWith('/requestApproval')) addDenied(state, tr('Permissões'));
      io.send({ id: ev.id, error: { code: -32601, message: tr('método não permitido') } });
  }
}

function createProtocol(job: CodexExecJob) {
  let thread: string | undefined;
  let turn: string | undefined;
  let activeWriter = false;
  const reviewer = { approvalsReviewer: 'user' };
  return {
    hasActiveWriter: () => activeWriter,
    initialize: (io: HeadlessInput) => io.send({
      id: 1, method: 'initialize',
      params: { clientInfo: { name: 'habblaud', title: 'Habblaud', version: '1' }, capabilities: { experimentalApi: true, requiredHumanApproval: true } },
    }),
    parse: (ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput) => {
      const method = typeof ev.method === 'string' ? ev.method : undefined;
      if (method && (typeof ev.id === 'string' || typeof ev.id === 'number')) {
        denyRequest(ev, state, io);
        return;
      }
      const fail = (error: string) => {
        state.error = cutError(error);
        io.close();
      };
      if (ev.id === 1 || ev.id === 2 || ev.id === 3) {
        const result = record(ev.result);
        const rpcError = record(ev.error);
        if (typeof rpcError?.message === 'string') {
          // O app-server já tentou adquirir o lock. Um arquivo órfão não produz este erro.
          activeWriter = ev.id === 2 && !!job.thread && rpcError.code === -32600
            && rpcError.message === `thread ${job.thread.toLowerCase()} already has an active writer`;
          return fail(rpcError.message);
        }
        if (ev.id === 1) {
          io.send({ method: 'initialized' });
          io.send(job.thread
            ? { id: 2, method: 'thread/resume', params: { threadId: job.thread, cwd: job.cwd, excludeTurns: true, ...reviewer } }
            : { id: 2, method: 'thread/start', params: { cwd: job.cwd, threadSource: 'habblaud', ...reviewer } });
        } else if (ev.id === 2) {
          const id = record(result?.thread)?.id;
          if (typeof id !== 'string' || !THREAD_ID.test(id) || (job.thread && id.toLowerCase() !== job.thread.toLowerCase())) {
            return fail(tr('id de thread do Codex inválido'));
          }
          // Uma versão ou política que não confirme o revisor humano não deve executar o pedido.
          if (result?.approvalsReviewer !== 'user') return fail(tr('o Codex não confirmou que as aprovações serão encaminhadas ao Habblaud'));
          thread = id;
          io.send({ id: 3, method: 'turn/start', params: { threadId: thread, ...reviewer, input: [{ type: 'text', text: job.text, text_elements: [] }] } });
        } else {
          const id = record(result?.turn)?.id;
          if (typeof id !== 'string' || !thread) return fail(tr('o turno do Codex falhou'));
          turn = id;
          state.id = thread;
        }
        return;
      }
      const params = record(ev.params);
      if (!thread || params?.threadId !== thread) return;
      if (method === 'item/completed') {
        const item = record(params.item);
        if (item?.status === 'declined' && item.type === 'commandExecution') addDenied(state, tr('Comando'));
        if (item?.status === 'declined' && item.type === 'fileChange') addDenied(state, tr('Alteração de arquivos'));
      } else if (method === 'turn/completed') {
        const result = record(params.turn);
        if (!result || result.id !== turn) return;
        if (result.status === 'completed') {
          state.done = true;
          io.close();
        } else {
          const message = record(result.error)?.message;
          fail(typeof message === 'string' ? message : tr('o turno do Codex falhou'));
        }
      }
    },
  };
}

/** Roda um turno no app-server do Codex, sem opções que modifiquem o sandbox ou a confiança. */
export function createCodexExecRunner(bin: string, opts: { env?: NodeJS.ProcessEnv; startTimeoutMs?: number; timeoutMs?: number } = {}): CodexExecRunner {
  const queue = createCodexQueueRunner(bin, { env: opts.env });
  return (job) => {
    const fail = (error: string): HeadlessRun => ({ started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) });
    if (job.thread !== undefined && !THREAD_ID.test(job.thread)) return fail(tr('id de thread do Codex inválido'));
    if (!isAbsolute(job.codexHome)) return fail(tr('pasta da conta do Codex inválida'));
    if (!job.text.trim()) return fail(tr('o Codex precisa de um pedido'));
    if (!isAbsolute(job.cwd) || !insideRepo(job.cwd)) return fail(tr('escolha uma pasta dentro de um repositório Git para o Codex'));
    const { hasActiveWriter, ...protocol } = createProtocol(job);
    const run = runHeadless(bin, ['app-server', '--listen', 'stdio://'], {
      cwd: job.cwd,
      env: { ...(opts.env ?? process.env), CODEX_HOME: job.codexHome },
      startTimeoutMs: opts.startTimeoutMs ?? CODEX_START_TIMEOUT_MS,
      timeoutMs: opts.timeoutMs ?? CODEX_TURN_TIMEOUT_MS,
      ...protocol,
      label: 'codex',
      stderrLine: (stderr) => firstLine(stderr.trim().split(/\r?\n/).at(-1)),
    });
    const { thread, codexHome, text } = job;
    if (!thread) return run;
    // Só enfileira se a retomada foi recusada antes de enviar o pedido ao Codex.
    const queued = run.started.then((start) => {
      if (!start.ok && hasActiveWriter()) return queue({ thread, codexHome, text });
    });
    return {
      pid: run.pid,
      started: queued.then((result) => {
        if (result?.ok) return { ok: true, id: thread };
        return result ?? run.started;
      }),
      finished: queued.then((result) => result ? { ...result, denied: [] } : run.finished),
    };
  };
}

export function createCodexLauncher(opts: {
  run: (job: CodexExecJob, files?: readonly Attachment[]) => HeadlessRun;
  codexHome: () => string | undefined;
  host: HeadlessHost;
}): (req: SpawnRequest, files?: readonly Attachment[]) => Promise<LaunchResult> {
  return async (req, files) => {
    const home = opts.codexHome();
    if (!home) return { ok: false, error: tr('nenhuma conta do Codex encontrada neste computador') };
    const run = opts.run({ codexHome: home, cwd: req.folder, text: req.prompt }, files);
    const start = await run.started;
    if (!start.ok) return start;
    opts.host.track('codex', start.id, { cwd: req.folder, home }, run, 'spawn');
    return { ok: true, how: 'cli' };
  };
}
