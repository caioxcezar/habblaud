// Pedidos de aprovação do Antigravity (via `agy acp`, `session/request_permission`): título, resumo e argumentos
// a partir do `toolCall` do ACP, reaproveitando o mapeamento de ferramentas do Antigravity (mapAntigravityTool) e
// os formatadores de atividade e terminal do Habblaud (tudo mascarado e truncado).
import { describeTool, maskSecrets, truncate } from '../../shared/activity';
import type { TerminalInputKind } from '../../shared/types';
import { mapAntigravityTool } from '../sources/antigravity/transcript';
import { TITLE_ARG_MAX, toolView } from '../sources/terminal';
import type { AgyAcpPermissionDecision, AgyAcpPermissionHandler, AgyAcpPermissionPrompt } from '../spawn/antigravity-acp';
import type { AntigravityPermissionRequest, AntigravityPermissionResult } from './registry';

export interface AntigravityToolView {
  tool: string;
  title: string;
  text: string;
  icon: string;
  input?: string;
  inputKind?: TerminalInputKind;
}

type Rec = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Título, resumo e argumentos de um pedido de permissão do Antigravity ACP. */
export function antigravityToolView(rawTool: string, rawArgs: Rec, cwd?: string, fallbackTitle?: string): AntigravityToolView {
  const mapped = mapAntigravityTool(rawTool, rawArgs);
  const desc = describeTool(mapped.tool, mapped.input);
  const view = toolView(mapped.tool, mapped.input, cwd);
  const extra = str(fallbackTitle);
  const title =
    mapped.tool === rawTool && extra && view.title === rawTool
      ? `${rawTool}(${truncate(maskSecrets(extra), TITLE_ARG_MAX)})`
      : view.title;
  return {
    tool: mapped.tool,
    title,
    text: desc.text,
    icon: desc.icon,
    ...(view.input ? { input: view.input } : {}),
    ...(view.inputKind ? { inputKind: view.inputKind } : {}),
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    t.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Ponte entre `session/request_permission` do `agy acp` e o `PermissionRegistry`.
 * Se o agente recém-criado ainda não entrou no `Office` (`unknown-session`), chama `refresh` (poll da fonte) e
 * tenta novamente por alguns instantes antes de recusar.
 */
export function createAgyPermissionBridge(opts: {
  permissions: { requestAntigravity(req: AntigravityPermissionRequest, signal?: AbortSignal): Promise<AntigravityPermissionResult> };
  refresh?: () => void;
  retryDelayMs?: number;
  maxRetries?: number;
}): AgyAcpPermissionHandler {
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const maxRetries = opts.maxRetries ?? 8;

  return async (prompt: AgyAcpPermissionPrompt, signal: AbortSignal): Promise<AgyAcpPermissionDecision> => {
    const alwaysByIndex = new Map<number, string>();
    const alwaysOptions: Array<{ index: number; label: string }> = [];
    prompt.options.forEach((o, i) => {
      if (o.kind !== 'allow_always') return;
      alwaysByIndex.set(i, o.optionId);
      alwaysOptions.push({ index: i, label: o.name ?? o.optionId });
    });

    const req: AntigravityPermissionRequest = {
      sessionId: prompt.sessionId,
      cwd: prompt.cwd,
      tool: prompt.tool,
      args: prompt.args,
      ...(prompt.title ? { title: prompt.title } : {}),
      ...(alwaysOptions.length ? { alwaysOptions } : {}),
    };

    let res = await opts.permissions.requestAntigravity(req, signal);
    for (let attempt = 0; attempt < maxRetries && res.status === 'skipped' && res.reason === 'unknown-session' && !signal.aborted; attempt++) {
      opts.refresh?.();
      res = await opts.permissions.requestAntigravity(req, signal);
      if (res.status !== 'skipped' || res.reason !== 'unknown-session' || signal.aborted) break;
      await sleep(retryDelayMs, signal);
    }

    if (res.status === 'decided' && res.behavior === 'allow') {
      const optionId = res.suggestion !== undefined ? alwaysByIndex.get(res.suggestion) : undefined;
      return { decision: 'allow', ...(optionId ? { optionId } : {}) };
    }
    if (res.status === 'decided' && res.behavior === 'deny') {
      return { decision: 'deny', byUser: true };
    }
    return { decision: 'deny', byUser: false };
  };
}
