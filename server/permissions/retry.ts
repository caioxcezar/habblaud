// Pedidos de aprovação feitos em processo por agentes começados pelo Habblaud (Antigravity ACP, app-server do Codex):
// o primeiro pedido pode chegar antes de a fonte mostrar o agente no escritório (`unknown-session`). Nesse caso força
// um poll da fonte (`refresh`) e tenta de novo por alguns instantes antes de desistir.
import type { InProcessPermissionResult } from './registry';

export const RETRY_DELAY_MS = 250;
export const MAX_RETRIES = 8;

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

const unknown = (r: InProcessPermissionResult): boolean => r.status === 'skipped' && r.reason === 'unknown-session';

/** Faz o pedido; com `unknown-session`, chama `refresh` e repete até `maxRetries` vezes (ou até o `signal`). */
export async function requestWhenKnown(
  request: () => Promise<InProcessPermissionResult>,
  signal: AbortSignal,
  opts: { refresh?: () => void; retryDelayMs?: number; maxRetries?: number } = {},
): Promise<InProcessPermissionResult> {
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const maxRetries = opts.maxRetries ?? MAX_RETRIES;
  let res = await request();
  for (let attempt = 0; attempt < maxRetries && unknown(res) && !signal.aborted; attempt++) {
    opts.refresh?.();
    res = await request();
    if (!unknown(res) || signal.aborted) break;
    await sleep(retryDelayMs, signal);
  }
  return res;
}
