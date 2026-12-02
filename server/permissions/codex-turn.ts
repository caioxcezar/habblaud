// Ponte entre os pedidos de aprovação do app-server do Codex (Novo agente e mensagens, spawn/codex.ts) e o
// PermissionRegistry (issue #116). O escritório mostra o pedido no agente; aprovar responde `accept` (ou
// `acceptForSession`, pela sugestão "para a sessão"); recusar, deixar vencer o prazo ou não ter quem responda
// (ninguém olhando, agente que não aparece no escritório) recusa. Nunca aprova sozinho.
import type { CodexApprovalDecision, CodexApprovalHandler, CodexApprovalPrompt } from '../spawn/codex';
import type { CodexTurnPermissionRequest, InProcessPermissionResult } from './registry';
import { requestWhenKnown } from './retry';

export function createCodexPermissionBridge(opts: {
  permissions: { requestCodexTurn(req: CodexTurnPermissionRequest, signal?: AbortSignal): Promise<InProcessPermissionResult> };
  /** Poll da fonte do Codex: o agente recém-criado pode ainda não estar no escritório no primeiro pedido. */
  refresh?: () => void;
  retryDelayMs?: number;
  maxRetries?: number;
}): CodexApprovalHandler {
  return async (prompt: CodexApprovalPrompt, signal: AbortSignal): Promise<CodexApprovalDecision> => {
    const req: CodexTurnPermissionRequest = {
      thread: prompt.thread,
      codexHome: prompt.codexHome,
      cwd: prompt.cwd,
      tool: prompt.tool,
      input: prompt.input,
      session: true,
    };
    const res = await requestWhenKnown(() => opts.permissions.requestCodexTurn(req, signal), signal, opts);
    if (res.status === 'decided' && res.behavior === 'allow') return { decision: 'allow', forSession: res.suggestion === 0 };
    return { decision: 'deny' };
  };
}
