// Base comum das rotas de eventos de hook (POST /api/codex/events, POST /api/antigravity/events): valida o corpo,
// resolve a conta pelo caminho do diretório no host (ou no container) e entrega o evento à fonte ao vivo (HookLive).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import type { AccountEntry } from '../accounts/service';
import { HttpError, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import type { HookLive } from '../sources/live';
import { tr } from '../../shared/i18n';

type Rec = Record<string, unknown>;

export interface ProviderHookEvent {
  account?: string;
  homeDir?: string;
  event: Rec;
}

export interface ProviderEventSpec {
  /** Nome da chave do diretório no corpo (ex.: 'codexHome', 'antigravityHome'). */
  homeKey: string;
  /** Chave do nome do evento dentro de `event` (ex.: 'hook_event_name', 'hookEventName'). */
  eventNameKey: string;
  /** Rótulo legível da ferramenta para logs e erro 400 (ex.: 'Codex', 'Antigravity'). */
  label: string;
  /** Prefixo para log.warnOnce (ex.: 'codex-event', 'antigravity-event'). */
  logKey: string;
}

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function shortStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
}

/** Valida o corpo `{account?, <homeKey>?, event: {<eventNameKey>: string, ...}}`. */
export function parseProviderEvent(raw: unknown, spec: Pick<ProviderEventSpec, 'homeKey' | 'eventNameKey' | 'label'>): ProviderHookEvent {
  const r = rec(raw);
  const event = rec(r?.event);
  if (!r || !event || typeof event[spec.eventNameKey] !== 'string') {
    throw new HttpError(400, `esperado {account?, ${spec.homeKey}?, event: <JSON do hook do ${spec.label}>}`);
  }
  const out: ProviderHookEvent = { event };
  const account = shortStr(r.account, 200);
  const homeDir = shortStr(r[spec.homeKey], 4_096);
  if (account) out.account = account;
  if (homeDir) out.homeDir = homeDir;
  return out;
}

/**
 * Resolve o id da conta de um evento do hook: casa primeiro pelo caminho da pasta da ferramenta (no host,
 * AccountInfo.configDir, ou no container, entry.dir), senão cai no `account` calculado pelo hook.
 */
export function accountOfDir(entries: readonly AccountEntry[], account: string | undefined, homeDir: string | undefined): string | undefined {
  if (homeDir && isAbsolute(homeDir)) {
    const abs = resolve(homeDir);
    const e = entries.find((x) => resolve(x.detected.configDir) === abs || resolve(x.dir) === abs);
    if (e) return e.id;
  }
  return account;
}

/** Trata um POST de evento de hook (método e Host já conferidos). `ok` = a fonte aproveitou o evento. */
export async function handleProviderEvent(
  req: IncomingMessage,
  res: ServerResponse,
  spec: ProviderEventSpec,
  deps: { live?: HookLive; entries: () => readonly AccountEntry[] },
): Promise<void> {
  const body = parseProviderEvent(await readJson(req), spec);
  let ok = false;
  if (deps.live) {
    try {
      ok = deps.live.applyHookEvent(accountOfDir(deps.entries(), body.account, body.homeDir), body.event) === true;
    } catch (err) {
      log.warnOnce(`${spec.logKey}:${errMsg(err)}`, tr('Eventos do {0}: falha ao aplicar um evento ({1}).', [spec.label, errMsg(err)]));
    }
  }
  sendJson(res, 200, { ok });
}
