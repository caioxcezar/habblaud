// Turnos sem tela do Antigravity CLI via `agy acp` (Agent Client Protocol, JSON-RPC 2.0 sobre stdio).
// Usado tanto pelo Novo agente (session/new; spawn/antigravity.ts) quanto pelas mensagens pela caixa para conversas
// fechadas (session/resume; messages/antigravity.ts).
//
// Diferença chave em relação ao `agy -p`:
// - no modo `-p`, o agy nega sozinho qualquer ação que precise de aprovação e cancela o turno;
// - no `agy acp`, o servidor pausa o passo e manda `session/request_permission`, aguardando a decisão do cliente
//   (ligada ao PermissionRegistry do Habblaud). Sem aprovação disponível (sem página aberta, permissões desligadas ou
//   prazo vencido), recusa com `reject_once` e registra a ação negada para o agente avisar o usuário.
// Nunca passa `--dangerously-skip-permissions`, `--mode`, `--model` nem `--settings`: respeita as regras do agy.
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { tr } from '../../shared/i18n';
import type { AgyAcpMode } from '../../shared/permission-options';
import { firstLine } from '../messages/codex';
import { isConversationId } from '../sources/antigravity/transcript';
import { addDenied, cutError, runHeadless, type HeadlessInput, type HeadlessRun, type HeadlessState } from './headless-run';

/** Prazo para o `agy acp` subir o servidor de linguagem e abrir/retomar a sessão. */
export const AGY_ACP_START_TIMEOUT_MS = 60_000;
/** Limite de um turno no `agy acp` (1 h + 1 min de folga). */
export const AGY_ACP_TURN_TIMEOUT_MS = (60 * 60 + 60) * 1_000;
/** Atraso máximo antes de encerrar o stdin se o `session/close` não responder após o turno. */
const CLOSE_GRACE_MS = 2_000;

export interface AgyAcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AgyAcpPermissionPrompt {
  sessionId: string;
  cwd: string;
  tool: string;
  args: Record<string, unknown>;
  title?: string;
  options: AgyAcpPermissionOption[];
}

export type AgyAcpPermissionDecision =
  | { decision: 'allow'; optionId?: string }
  | { decision: 'deny'; /** true = usuário clicou em Recusar no Habblaud (não repetir aviso ⛔). */ byUser?: boolean };

export type AgyAcpPermissionHandler = (req: AgyAcpPermissionPrompt, signal: AbortSignal) => Promise<AgyAcpPermissionDecision>;

export interface AgyAcpJob {
  /** Pasta do projeto (enviada em session/new ou session/resume). */
  cwd: string;
  /** Prompt do usuário para session/prompt. */
  prompt: string;
  /** Conversa existente a retomar (`session/resume`); ausente = conversa nova (`session/new`). */
  conversation?: string;
  mode?: AgyAcpMode;
}

export interface AgyAcpOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  timeoutMs?: number;
  /** Ponte de aprovação pelo escritório; ausente = recusa qualquer `session/request_permission` na hora. */
  requestPermission?: AgyAcpPermissionHandler;
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function parseOptions(raw: unknown): AgyAcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AgyAcpPermissionOption[] = [];
  for (const item of raw) {
    const o = rec(item);
    const optionId = str(o?.optionId);
    if (!optionId) continue;
    out.push({
      optionId,
      ...(str(o?.name) ? { name: str(o?.name) } : {}),
      ...(str(o?.kind) ? { kind: str(o?.kind) } : {}),
    });
  }
  return out;
}

/** Escolhe a opção de aprovação (`allow_once` ou primeira opção de allow). */
export function pickAllowOption(options: readonly AgyAcpPermissionOption[], preferredId?: string): string | undefined {
  if (preferredId && options.some((o) => o.optionId === preferredId)) return preferredId;
  return (
    options.find((o) => o.kind === 'allow_once')?.optionId ??
    options.find((o) => o.optionId === 'allow')?.optionId ??
    options.find((o) => o.kind?.startsWith('allow'))?.optionId
  );
}

/** Escolhe a opção de recusa (`reject_once` ou fallback `deny`). */
export function pickRejectOption(options: readonly AgyAcpPermissionOption[]): string | undefined {
  return (
    options.find((o) => o.kind === 'reject_once')?.optionId ??
    options.find((o) => o.optionId === 'deny')?.optionId ??
    options.find((o) => o.kind?.startsWith('reject'))?.optionId
  );
}

function replyPermission(io: HeadlessInput, id: string | number, optionId: string | undefined): void {
  const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  io.send({ jsonrpc: '2.0', id, result: { outcome } });
}

function deniedLabel(tool: string, title?: string): string {
  return (title && title.trim()) || tool || tr('Permissões');
}

/** Protocolo JSON-RPC 2.0 do `agy acp` (1 turno: initialize -> session/new|resume -> [session/set_mode] -> session/prompt -> session/close). */
export function createAgyAcpProtocol(job: AgyAcpJob, opts: { requestPermission?: AgyAcpPermissionHandler; signal: AbortSignal }) {
  let sessionId: string | undefined;
  let settingMode = false;
  let closing = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const finishClose = (io: HeadlessInput): void => {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = undefined;
    io.close();
  };

  const requestClose = (io: HeadlessInput): void => {
    if (closing) return;
    closing = true;
    if (!sessionId) return finishClose(io);
    io.send({ jsonrpc: '2.0', id: 4, method: 'session/close', params: { sessionId } });
    closeTimer = setTimeout(() => finishClose(io), CLOSE_GRACE_MS);
    closeTimer.unref?.();
  };

  const handlePermission = (ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput): void => {
    const reqId = ev.id as string | number;
    const params = rec(ev.params);
    const tc = rec(params?.toolCall);
    const options = parseOptions(params?.options);
    const tool = str(tc?.name) ?? str(tc?.kind) ?? 'tool';
    const args = rec(tc?.args) ?? rec(tc?.rawInput) ?? {};
    const title = str(tc?.title);
    const sid = str(params?.sessionId) ?? sessionId ?? job.conversation ?? '';
    const rejectId = pickRejectOption(options);

    const deny = (byUser: boolean): void => {
      if (!byUser) addDenied(state, deniedLabel(tool, title));
      if (!opts.signal.aborted) replyPermission(io, reqId, rejectId);
    };

    if (!opts.requestPermission) {
      deny(false);
      return;
    }

    void opts
      .requestPermission({ sessionId: sid, cwd: job.cwd, tool, args, ...(title ? { title } : {}), options }, opts.signal)
      .then((res) => {
        if (opts.signal.aborted) return;
        if (res.decision === 'allow') {
          const allowId = pickAllowOption(options, res.optionId);
          if (allowId) return replyPermission(io, reqId, allowId);
          deny(false);
          return;
        }
        deny(res.byUser === true);
      })
      .catch(() => {
        deny(false);
      });
  };

  return {
    cleanup: () => {
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = undefined;
    },
    initialize: (io: HeadlessInput) => {
      io.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'habblaud', version: '1' },
        },
      });
    },
    parse: (ev: Record<string, unknown>, state: HeadlessState, io: HeadlessInput) => {
      const method = typeof ev.method === 'string' ? ev.method : undefined;
      if (method && (typeof ev.id === 'string' || typeof ev.id === 'number')) {
        if (method === 'session/request_permission') {
          handlePermission(ev, state, io);
          return;
        }
        io.send({ jsonrpc: '2.0', id: ev.id, error: { code: -32601, message: tr('método não permitido') } });
        return;
      }

      const fail = (error: string): void => {
        settingMode = false;
        state.error = cutError(error);
        requestClose(io);
      };

      if (ev.id === 1 || ev.id === 2 || ev.id === 3 || ev.id === 4 || (ev.id === 5 && settingMode)) {
        if (ev.id === 4) {
          finishClose(io);
          return;
        }
        const rpcError = rec(ev.error);
        if (rpcError) {
          const msg = str(rpcError.message) ?? tr('o agy falhou');
          return fail(msg);
        }
        const result = rec(ev.result);
        if (ev.id === 5) {
          settingMode = false;
          if (ev.jsonrpc !== '2.0' || !result || 'error' in ev) {
            return fail(tr('o Antigravity não confirmou o modo de execução escolhido'));
          }
        }
        if (ev.id === 1) {
          if (job.conversation) {
            io.send({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/resume',
              params: { sessionId: job.conversation, cwd: job.cwd, mcpServers: [] },
            });
          } else {
            io.send({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: job.cwd, mcpServers: [] },
            });
          }
        } else if (ev.id === 2) {
          const id = str(result?.sessionId) ?? job.conversation;
          if (!id || !isConversationId(id) || (job.conversation && id.toLowerCase() !== job.conversation.toLowerCase())) {
            return fail(tr('id de conversa do Antigravity inválido'));
          }
          sessionId = id;
          if (job.mode !== undefined) {
            settingMode = true;
            io.send({ jsonrpc: '2.0', id: 5, method: 'session/set_mode', params: { sessionId, modeId: job.mode } });
            return;
          }
        }
        if (ev.id === 5 || ev.id === 2) {
          state.id = sessionId;
          io.send({
            jsonrpc: '2.0',
            id: 3,
            method: 'session/prompt',
            params: { sessionId, prompt: [{ type: 'text', text: job.prompt }] },
          });
        } else if (ev.id === 3) {
          const stopReason = str(result?.stopReason);
          if (stopReason === 'cancelled') {
            state.error ??= tr('o turno do Antigravity foi cancelado');
          } else {
            state.done = true;
          }
          requestClose(io);
        }
      }
    },
  };
}

/** Roda um turno do Antigravity pelo `agy acp` (stdio JSON-RPC). Nunca passa `--dangerously-skip-permissions`. */
export function runAgyAcp(bin: string, job: AgyAcpJob, opts: AgyAcpOptions = {}): HeadlessRun {
  const fail = (error: string): HeadlessRun => ({
    started: Promise.resolve({ ok: false, error }),
    finished: Promise.resolve({ ok: false, error, denied: [] }),
  });

  if (job.conversation !== undefined && !isConversationId(job.conversation)) {
    return fail(tr('id de conversa do Antigravity inválido'));
  }
  if (!isAbsolute(job.cwd) || !isDir(job.cwd)) {
    return fail(tr('a pasta da conversa não existe mais ({0})', [job.cwd]));
  }
  if (!job.prompt.trim()) {
    return fail(tr('o Antigravity precisa de um pedido'));
  }
  if (job.prompt.includes('\0') || job.cwd.includes('\0')) {
    return fail(tr('a mensagem tem caracteres que não dá para mandar ao Antigravity'));
  }

  const ac = new AbortController();
  const protocol = createAgyAcpProtocol(job, { requestPermission: opts.requestPermission, signal: ac.signal });
  const run = runHeadless(bin, ['acp'], {
    cwd: job.cwd,
    env: opts.env,
    startTimeoutMs: opts.startTimeoutMs ?? AGY_ACP_START_TIMEOUT_MS,
    timeoutMs: opts.timeoutMs ?? AGY_ACP_TURN_TIMEOUT_MS,
    initialize: protocol.initialize,
    parse: protocol.parse,
    label: 'agy',
    stderrLine: (stderr) => firstLine(stderr.trim().split(/\r?\n/).at(-1)),
  });
  void run.finished.finally(() => {
    protocol.cleanup();
    ac.abort();
  });
  return run;
}
