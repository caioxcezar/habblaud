// Novo agente e retomada de threads do Habblaud pelo app-server local do Codex, via stdio.
// O pedido é texto de um turn/start. O Codex carrega a conta e o sandbox normalmente. Nenhum socket é aberto para o
// cliente.
//
// Aprovações (issue #116): com `requestApproval` (o PermissionRegistry, que só existe com o terminal interativo
// ligado), os pedidos de comando, de alteração de arquivos e de permissões vão ao escritório e esperam a decisão do
// usuário. Sem ele, ou para o resto (ex.: formulário MCP), o Habblaud recusa sozinho. Nunca aprova sozinho.
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CODEX_FULL_ACCESS, codexPolicyName, isCodexPermissionChoice, type CodexApprovalPolicy, type CodexPermissionChoice } from '../../shared/permission-options';
import { tr } from '../../shared/i18n';
import { createCodexQueueRunner, firstLine, THREAD_ID } from '../messages/codex';
import type { Attachment } from './attachments';
import type { HeadlessHost, ManagedApproval } from './headless';
import { addDenied, cutError, runHeadless, type HeadlessInput, type HeadlessRun, type HeadlessState } from './headless-run';
import type { LaunchResult, SpawnRequest } from './spawn';

export const CODEX_START_TIMEOUT_MS = 30_000;
export const CODEX_TURN_TIMEOUT_MS = 60 * 60_000;

export interface CodexExecJob {
  codexHome: string;
  cwd: string;
  thread?: string;
  approvalPolicy?: CodexApprovalPolicy;
  fullAccess?: boolean;
  restorePermissions?: boolean;
  text: string;
}

export type CodexExecRunner = (job: CodexExecJob) => HeadlessRun;

/**
 * Pedido de aprovação de um turno, com os nomes de ferramenta do hook do Codex (Bash, apply_patch,
 * request_permissions), para o escritório mostrar como mostra os pedidos do hook.
 */
export interface CodexApprovalPrompt {
  thread: string;
  codexHome: string;
  cwd: string;
  tool: string;
  input: Record<string, unknown>;
}

/** `forSession` = `acceptForSession` (ou permissões com `scope: "session"`). */
export type CodexApprovalDecision = { decision: 'allow'; forSession?: boolean } | { decision: 'deny' };

export type CodexApprovalHandler = (req: CodexApprovalPrompt, signal: AbortSignal) => Promise<CodexApprovalDecision>;

export interface CodexExecOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  timeoutMs?: number;
  /** Ponte com o escritório; ausente = recusa todo pedido de aprovação na hora (o comportamento sem registro). */
  requestApproval?: CodexApprovalHandler;
}

/** Itens de alteração de arquivos lembrados por turno (o pedido de aprovação só traz o itemId). */
const MAX_TRACKED_ITEMS = 64;

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

const PATCH_OP: Record<string, string> = { add: 'Add', delete: 'Delete', update: 'Update' };

/**
 * As alterações de um item `fileChange` (`changes: [{path, kind: {type}, diff}]`) no formato do apply_patch, que o
 * codexToolView já sabe resumir ("*** Update File: <caminho>" seguido do diff).
 */
export function patchOf(changes: unknown): string {
  if (!Array.isArray(changes)) return '';
  const parts: string[] = [];
  for (const raw of changes) {
    const c = record(raw);
    const path = nonEmpty(c?.path);
    if (!path) continue;
    const op = PATCH_OP[String(record(c?.kind)?.type)] ?? 'Update';
    const diff = typeof c?.diff === 'string' ? c.diff : '';
    parts.push(`*** ${op} File: ${path}${diff ? `\n${diff.replace(/\n$/, '')}` : ''}`);
  }
  return parts.length ? `*** Begin Patch\n${parts.join('\n')}\n*** End Patch` : '';
}

/**
 * Pedido de aprovação do app-server -> ferramenta e argumentos no formato do hook. undefined = um pedido que o
 * escritório não mostra (fica com a recusa automática).
 */
export function approvalPrompt(
  method: string,
  params: Record<string, unknown>,
  fileChanges: ReadonlyMap<string, unknown>,
): { tool: string; input: Record<string, unknown> } | undefined {
  const reason = nonEmpty(params.reason);
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const host = nonEmpty(record(params.networkApprovalContext)?.host);
      const command = nonEmpty(params.command) ?? '';
      // Acesso à rede: o hook manda o mesmo pedido como Bash com description "network-access <alvo>".
      if (host) return { tool: 'Bash', input: { command, description: `network-access ${host}` } };
      return { tool: 'Bash', input: { command, ...(reason ? { description: reason } : {}) } };
    }
    case 'item/fileChange/requestApproval': {
      const root = nonEmpty(params.grantRoot);
      // Escrever em toda uma pasta pelo resto da sessão: mostra como pedido de permissão, não como um patch.
      if (root) return { tool: 'request_permissions', input: { ...(reason ? { reason } : {}), permissions: { fileSystem: { write: [root] } } } };
      const itemId = nonEmpty(params.itemId);
      return { tool: 'apply_patch', input: { command: itemId ? patchOf(fileChanges.get(itemId)) : '' } };
    }
    case 'item/permissions/requestApproval':
      return { tool: 'request_permissions', input: { ...(reason ? { reason } : {}), permissions: record(params.permissions) ?? {} } };
    default:
      return undefined;
  }
}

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

/** Aprovação dada no escritório -> resposta ao app-server. */
function allowReply(method: string, params: Record<string, unknown>, forSession: boolean): Record<string, unknown> {
  if (method === 'item/permissions/requestApproval') return { permissions: record(params.permissions) ?? {}, scope: forSession ? 'session' : 'turn' };
  return { decision: forSession ? 'acceptForSession' : 'accept' };
}

function createProtocol(job: CodexExecJob, approvals: { request?: CodexApprovalHandler; signal: AbortSignal }) {
  let thread: string | undefined;
  let turn: string | undefined;
  let activeWriter = false;
  const reviewer = { approvalsReviewer: 'user' };
  const approvalPolicy = job.fullAccess ? 'never' : job.approvalPolicy;
  const permissions = {
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(job.fullAccess ? { sandbox: 'danger-full-access' } : {}),
  };
  let restoredSandbox: Record<string, unknown> | undefined;
  let restoredApproval: unknown;
  const openThread = (io: HeadlessInput): void => {
    const options = restoredApproval === undefined ? permissions : { ...permissions, approvalPolicy: restoredApproval };
    io.send(job.thread
      ? { id: 2, method: 'thread/resume', params: { threadId: job.thread, cwd: job.cwd, excludeTurns: true, ...reviewer, ...options } }
      : { id: 2, method: 'thread/start', params: { cwd: job.cwd, threadSource: 'habblaud', ...reviewer, ...options } });
  };
  const fileChanges = new Map<string, unknown>();

  /** Leva o pedido ao escritório; recusa (com ⛔) se o usuário recusar, se ninguém responder ou se a ponte falhar. */
  const askOffice = (ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput): boolean => {
    const method = ev.method as string;
    const params = record(ev.params);
    if (!approvals.request || !thread || !params || params.threadId !== thread) return false;
    const prompt = approvalPrompt(method, params, fileChanges);
    if (!prompt) return false;
    void approvals
      .request({ thread, codexHome: job.codexHome, cwd: job.cwd, ...prompt }, approvals.signal)
      .catch((): CodexApprovalDecision => ({ decision: 'deny' }))
      .then((d) => {
        // Turno encerrado (processo já fechado): não há a quem responder.
        if (approvals.signal.aborted) return;
        if (d.decision === 'allow') io.send({ id: ev.id, result: allowReply(method, params, d.forSession === true) });
        else denyRequest(ev, state, io);
      });
    return true;
  };

  return {
    hasActiveWriter: () => activeWriter,
    initialize: (io: HeadlessInput) => io.send({
      id: 1, method: 'initialize',
      params: { clientInfo: { name: 'habblaud', title: 'Habblaud', version: '1' }, capabilities: { experimentalApi: true, requiredHumanApproval: true } },
    }),
    parse: (ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput) => {
      const method = typeof ev.method === 'string' ? ev.method : undefined;
      if (method && (typeof ev.id === 'string' || typeof ev.id === 'number')) {
        if (!askOffice(ev, state, io)) denyRequest(ev, state, io);
        return;
      }
      const fail = (error: string) => {
        state.error = cutError(error);
        io.close();
      };
      if (ev.id === 1 || ev.id === 2 || ev.id === 3 || ev.id === 4) {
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
          if (job.restorePermissions) {
            // A retomada pode herdar a política de aprovação do último turno.
            io.send({ id: 4, method: 'thread/start', params: { cwd: job.cwd, ephemeral: true, ...reviewer } });
          } else {
            openThread(io);
          }
        } else if (ev.id === 4) {
          const sandbox = record(result?.sandbox);
          if (!job.restorePermissions || typeof sandbox?.type !== 'string' || !codexPolicyName(result?.approvalPolicy)) {
            return fail(tr('o Codex não confirmou as permissões configuradas para a conta'));
          }
          restoredSandbox = sandbox;
          if (!approvalPolicy) restoredApproval = result?.approvalPolicy;
          openThread(io);
        } else if (ev.id === 2) {
          const id = record(result?.thread)?.id;
          if (typeof id !== 'string' || !THREAD_ID.test(id) || (job.thread && id.toLowerCase() !== job.thread.toLowerCase())) {
            return fail(tr('id de thread do Codex inválido'));
          }
          // Uma versão ou política que não confirme o revisor humano não deve executar o pedido.
          if (result?.approvalsReviewer !== 'user') return fail(tr('o Codex não confirmou que as aprovações serão encaminhadas ao Habblaud'));
          const effective = codexPolicyName(result.approvalPolicy);
          if (approvalPolicy && effective !== approvalPolicy) {
            return fail(tr('o Codex não confirmou a política de aprovação escolhida'));
          }
          if (job.fullAccess && record(result.sandbox)?.type !== 'dangerFullAccess') {
            return fail(tr('o Codex não confirmou o acesso total'));
          }
          if (job.restorePermissions && (!restoredSandbox || !isDeepStrictEqual(result.sandbox, restoredSandbox)
            || (restoredApproval !== undefined && !isDeepStrictEqual(result.approvalPolicy, restoredApproval)))) {
            return fail(tr('o Codex não confirmou as permissões configuradas para a conta'));
          }
          state.approvalPolicy = job.fullAccess ? CODEX_FULL_ACCESS : effective;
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
      if (method === 'item/started') {
        // O pedido de aprovação de uma alteração de arquivos só traz o itemId: os arquivos vêm daqui.
        const item = record(params.item);
        if (item?.type === 'fileChange' && typeof item.id === 'string' && fileChanges.size < MAX_TRACKED_ITEMS) fileChanges.set(item.id, item.changes);
      } else if (method === 'item/completed') {
        const item = record(params.item);
        if (typeof item?.id === 'string') fileChanges.delete(item.id);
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

/** Roda um turno no app-server do Codex. O acesso total é aplicado pelo protocolo quando solicitado. */
export function createCodexExecRunner(bin: string, opts: CodexExecOptions = {}): CodexExecRunner {
  const queue = createCodexQueueRunner(bin, { env: opts.env });
  return (job) => {
    const fail = (error: string): HeadlessRun => ({ started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) });
    if (job.thread !== undefined && !THREAD_ID.test(job.thread)) return fail(tr('id de thread do Codex inválido'));
    if (!isAbsolute(job.codexHome)) return fail(tr('pasta da conta do Codex inválida'));
    if (!job.text.trim()) return fail(tr('o Codex precisa de um pedido'));
    if (!isAbsolute(job.cwd) || !insideRepo(job.cwd)) return fail(tr('escolha uma pasta dentro de um repositório Git para o Codex'));
    // Fim do turno (ou do processo): descarta os pedidos ainda abertos no escritório.
    const ac = new AbortController();
    const { hasActiveWriter, ...protocol } = createProtocol(job, { request: opts.requestApproval, signal: ac.signal });
    const run = runHeadless(bin, ['app-server', '--listen', 'stdio://'], {
      cwd: job.cwd,
      env: { ...(opts.env ?? process.env), CODEX_HOME: job.codexHome },
      startTimeoutMs: opts.startTimeoutMs ?? CODEX_START_TIMEOUT_MS,
      timeoutMs: opts.timeoutMs ?? CODEX_TURN_TIMEOUT_MS,
      ...protocol,
      label: 'codex',
      stderrLine: (stderr) => firstLine(stderr.trim().split(/\r?\n/).at(-1)),
    });
    void run.finished.finally(() => ac.abort());
    const { thread, codexHome, text } = job;
    if (!thread) return run;
    // Só enfileira se a retomada foi recusada antes de enviar o pedido ao Codex.
    const queued = run.started.then((start) => {
      if (!start.ok && hasActiveWriter() && !job.approvalPolicy && !job.fullAccess && !job.restorePermissions) return queue({ thread, codexHome, text });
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

/** Usa a confirmação do app-server enquanto o rollout ainda descreve um turno anterior. */
export function managedApprovalSnapshot(state: ManagedApproval, observedAt: number | undefined, controlsAvailable: boolean, fullAccessAvailable = false) {
  const effective = state.effective;
  return {
    ...(effective && (observedAt === undefined || observedAt < effective.turnRequestedAt)
      ? { permissionMode: effective.policy } : {}),
    ...(controlsAvailable ? { approvalChoice: state.desired, approvalPending: state.desired !== state.applied, ...(fullAccessAvailable ? { codexFullAccessAvailable: true } : {}) } : {}),
  };
}

/** Congela a escolha deste envio e só a marca como ativa após o app-server aceitar o turno. */
export function runManagedCodexTurn(
  launch: CodexExecRunner,
  job: CodexExecJob,
  state: ManagedApproval | undefined,
  onApplied: () => void,
): HeadlessRun {
  if (!state) return launch(job);
  const selection = state.desired;
  const turnRequestedAt = Date.now();
  const restorePermissions = state.applied !== selection && (state.applied === CODEX_FULL_ACCESS || selection === null);
  const run = launch({
    ...job,
    ...permissionOverrides(selection),
    ...(restorePermissions ? { restorePermissions } : {}),
  });
  void run.started.then((start) => {
    if (!start.ok || (selection !== null && !start.approvalPolicy)) return;
    if (selection === CODEX_FULL_ACCESS && start.approvalPolicy !== CODEX_FULL_ACCESS) return;
    state.applied = selection;
    state.effective = start.approvalPolicy ? { policy: start.approvalPolicy, turnRequestedAt } : undefined;
    onApplied();
  });
  return run;
}

function permissionOverrides(choice: CodexPermissionChoice | null): Pick<CodexExecJob, 'approvalPolicy' | 'fullAccess'> {
  if (choice === CODEX_FULL_ACCESS) return { fullAccess: true };
  return choice ? { approvalPolicy: choice } : {};
}

export function createCodexLauncher(opts: {
  run: (job: CodexExecJob, files?: readonly Attachment[]) => HeadlessRun;
  codexHome: () => string | undefined;
  host: HeadlessHost;
}): (req: SpawnRequest, files?: readonly Attachment[]) => Promise<LaunchResult> {
  return async (req, files) => {
    const home = opts.codexHome();
    if (!home) return { ok: false, error: tr('nenhuma conta do Codex encontrada neste computador') };
    const choice = isCodexPermissionChoice(req.permissionChoice) ? req.permissionChoice : null;
    const turnRequestedAt = Date.now();
    const run = opts.run({ codexHome: home, cwd: req.folder, text: req.prompt, ...permissionOverrides(choice) }, files);
    const start = await run.started;
    if (!start.ok) return start;
    opts.host.track('codex', start.id, {
      cwd: req.folder, home,
      approval: {
        desired: choice,
        applied: choice,
        effective: start.approvalPolicy ? { policy: start.approvalPolicy, turnRequestedAt } : undefined,
      },
    }, run, 'spawn');
    return { ok: true, how: 'cli' };
  };
}
