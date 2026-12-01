// Eventos dos hooks do Codex (POST /api/codex/events): delega ao manipulador genérico em server/hooks/events.ts.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountEntry } from '../accounts/service';
import { accountOfDir, handleProviderEvent, parseProviderEvent, type ProviderEventSpec } from '../hooks/events';
import type { CodexLive } from '../sources/codex/live';

export interface CodexHookEvent {
  /** Conta calculada pelo hook (basename do CODEX_HOME). */
  account?: string;
  /** Pasta CODEX_HOME da sessão, no computador onde o hook roda. */
  codexHome?: string;
  /** O stdin do hook (hook_event_name, session_id...). */
  event: Record<string, unknown>;
}

const CODEX_SPEC: ProviderEventSpec = {
  homeKey: 'codexHome',
  eventNameKey: 'hook_event_name',
  label: 'Codex',
  logKey: 'codex-event',
};

/** Corpo de POST /api/codex/events. Sem `event` (objeto com hook_event_name): 400. */
export function parseCodexEvent(raw: unknown): CodexHookEvent {
  const { account, homeDir, event } = parseProviderEvent(raw, CODEX_SPEC);
  return { ...(account ? { account } : {}), ...(homeDir ? { codexHome: homeDir } : {}), event };
}

/** Conta do Codex de um evento do hook (pelo CODEX_HOME ou fallback no rótulo calculado pelo hook). */
export function codexAccountOf(entries: readonly AccountEntry[], account: string | undefined, codexHome: string | undefined): string | undefined {
  return accountOfDir(entries, account, codexHome);
}

/** Trata POST /api/codex/events (método e Host já conferidos). `ok` = a fonte do Codex aproveitou o evento. */
export function handleCodexEvent(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { live?: CodexLive; entries: () => readonly AccountEntry[] },
): Promise<void> {
  return handleProviderEvent(req, res, CODEX_SPEC, deps);
}
