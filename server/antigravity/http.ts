// Eventos dos hooks do Antigravity (POST /api/antigravity/events): delega ao manipulador genérico em
// server/hooks/events.ts, como server/codex/http.ts faz para o Codex.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountEntry } from '../accounts/service';
import { handleProviderEvent, type ProviderEventSpec } from '../hooks/events';
import type { HookLive } from '../sources/live';

export const ANTIGRAVITY_SPEC: ProviderEventSpec = {
  homeKey: 'antigravityHome',
  eventNameKey: 'hookEventName',
  label: 'Antigravity',
  logKey: 'antigravity-event',
};

/** Trata POST /api/antigravity/events (método e Host já conferidos). `ok` = a fonte do Antigravity aproveitou o evento. */
export function handleAntigravityEvent(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { live?: HookLive; entries: () => readonly AccountEntry[] },
): Promise<void> {
  return handleProviderEvent(req, res, ANTIGRAVITY_SPEC, deps);
}
