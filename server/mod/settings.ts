// Leitura/gravação atômica de settings.json do Claude Code e migração do tap de statusline e do hook de permissão
// antigos (usados pelo instalador do mod tanto no servidor quanto no CLI scripts/mod-install.ts). Node puro.
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { describeStateMigration, LEGACY_NAME, migrateLegacyStateDir } from '../legacy';
import { tr } from '../../shared/i18n';

export type Settings = Record<string, unknown>;
type Rec = Record<string, unknown>;
type StatusLine = Record<string, unknown> & { type?: unknown; command?: unknown };

export type SettingsPlanAction =
  | { action: 'uninstall'; settings: Settings; message: string }
  | { action: 'none'; message: string }
  | { action: 'skip'; message: string };

const TAP_NAME = 'statusline-tap.mjs';
const HOOK_NAME = 'permission-hook.mjs';
const HOOK_EVENT = 'PermissionRequest';

const WRAPPED =
  /^\s*(?:"[^"]*"|'(?:[^']|'\\'')*'|\S+)\s+("[^"]*statusline-tap\.mjs"|'(?:[^']|'\\'')*statusline-tap\.mjs'|\S*statusline-tap\.mjs)(?:\s+--(?:\s+([\s\S]*))?)?\s*$/;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function shellUnquote(s: string): string | undefined {
  const m = /^'((?:[^']|'\\'')*)'$/.exec(s);
  return m ? m[1].replace(/'\\''/g, "'") : undefined;
}

function unquotePath(q: string): string {
  if (q.startsWith('"')) return q.slice(1, -1);
  return shellUnquote(q) ?? q;
}

function decodeOriginal(arg: string): string {
  const t = arg.trim();
  return shellUnquote(t) ?? t;
}

export function isTapCommand(cmd: unknown): cmd is string {
  return typeof cmd === 'string' && cmd.includes(TAP_NAME);
}

function unwrapTapCommand(cmd: string): { tapPath: string; original: string } | undefined {
  const m = WRAPPED.exec(cmd);
  if (!m) return undefined;
  return { tapPath: unquotePath(m[1]), original: m[2] ? decodeOriginal(m[2]) : '' };
}

function statusLineOf(settings: Settings): StatusLine | undefined {
  const sl = settings.statusLine;
  return sl && typeof sl === 'object' && !Array.isArray(sl) ? (sl as StatusLine) : undefined;
}

/** Plano de remoção do tap de statusline antigo. */
export function planTapUninstall(settings: Settings): SettingsPlanAction {
  const sl = statusLineOf(settings);
  if (!sl || !isTapCommand(sl.command)) return { action: 'none', message: tr('não estava instalado') };
  const cur = unwrapTapCommand(sl.command);
  if (!cur) return { action: 'skip', message: tr('o comando menciona o tap, mas não no formato esperado; confira à mão') };
  if (!cur.original) {
    const rest = { ...settings };
    delete rest.statusLine;
    return { action: 'uninstall', settings: rest, message: tr('statusline criado pelo Habblaud removido') };
  }
  return { action: 'uninstall', settings: { ...settings, statusLine: { ...sl, command: cur.original } }, message: `restaurado: ${cur.original}` };
}

function isOurHook(h: unknown): boolean {
  const r = rec(h);
  return !!r && typeof r.command === 'string' && r.command.includes(HOOK_NAME);
}

function hookEventList(settings: Settings): { hooks: Rec; list: unknown[] } | string {
  if (settings.hooks !== undefined && !rec(settings.hooks)) return tr('"hooks" em formato desconhecido; nada foi alterado');
  const hooks = rec(settings.hooks) ?? {};
  if (hooks[HOOK_EVENT] !== undefined && !Array.isArray(hooks[HOOK_EVENT])) {
    return tr('"hooks.{0}" em formato desconhecido; nada foi alterado', [HOOK_EVENT]);
  }
  return { hooks, list: (hooks[HOOK_EVENT] as unknown[] | undefined) ?? [] };
}

function withoutOurHooks(list: unknown[]): { list: unknown[]; removed: number } {
  let removed = 0;
  const out: unknown[] = [];
  for (const g of list) {
    const group = rec(g);
    if (!group || !Array.isArray(group.hooks)) {
      out.push(g);
      continue;
    }
    const kept = group.hooks.filter((h) => !isOurHook(h));
    removed += group.hooks.length - kept.length;
    if (kept.length === group.hooks.length) out.push(g);
    else if (kept.length) out.push({ ...group, hooks: kept });
  }
  return { list: out, removed };
}

/** Hook de permissão antigo instalado nesta conta (o primeiro), ou undefined. */
export function installedHook(settings: Settings): Rec | undefined {
  const ev = hookEventList(settings);
  if (typeof ev === 'string') return undefined;
  for (const g of ev.list) {
    const hooks = rec(g)?.hooks;
    if (!Array.isArray(hooks)) continue;
    const h = hooks.find(isOurHook);
    if (h) return h as Rec;
  }
  return undefined;
}

/** Plano de remoção do hook de permissão antigo. */
export function planHookUninstall(settings: Settings): SettingsPlanAction {
  const ev = hookEventList(settings);
  if (typeof ev === 'string') return { action: 'skip', message: ev };
  const { list, removed } = withoutOurHooks(ev.list);
  if (!removed) return { action: 'none', message: tr('não estava instalado') };
  const hooks: Rec = { ...ev.hooks };
  if (list.length) hooks[HOOK_EVENT] = list;
  else delete hooks[HOOK_EVENT];
  const next: Settings = { ...settings };
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return { action: 'uninstall', settings: next, message: tr('hook do Habblaud removido') };
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** `~/...` para o que está no HOME; no Windows também com `\`. */
export function tildify(p: string, home: string): string {
  if (p !== home && !p.startsWith(`${home}/`) && !p.startsWith(`${home}${sep}`)) return p;
  return `~${p.slice(home.length).split(sep).join('/')}`;
}

export function readSettings(file: string): { settings: Settings; raw?: string } | { error: string } {
  if (!existsSync(file)) return { settings: {} };
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    return { error: tr('não consegui ler ({0})', [(err as Error).message]) };
  }
  if (!raw.trim()) return { settings: {}, raw };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: tr('não é um objeto JSON; nada foi alterado') };
    return { settings: parsed as Settings, raw };
  } catch {
    return { error: tr('JSON inválido; nada foi alterado') };
  }
}

/** Backup + gravação atômica preservando a permissão do arquivo. Devolve o caminho do backup. */
export function writeSettings(file: string, settings: Settings, raw: string | undefined, now: Date): string | undefined {
  let mode = 0o600;
  if (raw !== undefined) mode = statSync(file).mode & 0o777;
  const tmp = `${file}.habblaud-tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode });
  chmodSync(tmp, mode);
  let current: string | undefined;
  try {
    current = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      unlinkSync(tmp);
      throw err;
    }
  }
  if (current !== raw) {
    unlinkSync(tmp);
    throw new Error(tr('o arquivo mudou desde a leitura; nada foi alterado, rode o comando de novo'));
  }
  let backup: string | undefined;
  if (current !== undefined) {
    backup = `${file}.habblaud-backup-${stamp(now)}`;
    for (let i = 2; existsSync(backup); i++) backup = `${file}.habblaud-backup-${stamp(now)}-${i}`;
    writeFileSync(backup, current, { mode: 0o600 });
  }
  renameSync(tmp, file);
  return backup;
}

/** Pasta do uso capturado (HABBLAUD_USAGE_DIR ou ~/.habblaud/usage). */
export function usageDirOf(env: NodeJS.ProcessEnv, home: string): string {
  const d = env.HABBLAUD_USAGE_DIR?.trim();
  return d ? resolve(d.replace(/^~(?=\/|$)/, home)) : join(home, '.habblaud', 'usage');
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return tr('{0} dias', [Math.round(h / 24)]);
}

/** Leva ~/.codetown (nome antigo) para ~/.habblaud. */
export function migrateLegacyState(home: string, dryRun: boolean): string | undefined {
  if (dryRun) {
    let legacy = false;
    try {
      legacy = statSync(join(home, `.${LEGACY_NAME}`)).isDirectory();
    } catch {
      legacy = false;
    }
    return legacy ? tr('~ ~/.{0} (nome antigo) vai para ~/.habblaud (simulação: nada movido)', [LEGACY_NAME]) : undefined;
  }
  const r = migrateLegacyStateDir(home);
  const msg = describeStateMigration(r);
  return msg && `${r.error ? '!' : '✓'} ${msg}`;
}
