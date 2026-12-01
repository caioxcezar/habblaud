// Eventos dos hooks do Codex (a parte "ao vivo" da fonte do Codex): o script de hook manda o stdin do evento para
// POST /api/codex/events e a rota repassa aqui. A fonte do Codex (sources/codex/source.ts) implementa.
export type { HookLive as CodexLive } from '../live';
