// Instala (ou remove) os hooks do Habblaud no Google Antigravity (App e CLI `agy`). Roda no HOST, com tsx:
//
//   npm run antigravity:install     # acrescenta a chave "habblaud" em ~/.gemini/config/hooks.json (backup antes)
//   npm run antigravity:uninstall   # remove só a chave "habblaud" (os outros hooks ficam intactos)
//   npm run antigravity:status      # mostra se os hooks estão instalados e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --node <caminho>, --uso)
//
// Com `--uso` ele também mostra a cota semanal (a do /usage do agy) no cartão de uso: copia
// mod/habblaud-antigravity/statusline.mjs para ~/.habblaud/antigravity-statusline.mjs e acrescenta um `statusLine`
// (com `stack_with_default`: a linha padrão do agy continua) em ~/.gemini/antigravity-cli/settings.json, com backup. Um
// statusLine que já exista e não seja do Habblaud NÃO é trocado (sai com 1). Sem `--uso` o settings.json nunca é tocado.
//
// Reaproveita utilitários de scripts/codex-install.ts e scripts/statusline-install.ts (DRY).
// Nota: não registra PreToolUse para nunca interferir nas regras de permissão do Antigravity; observa via
// SessionStart, PreInvocation, PostToolUse (matcher "*"), PostInvocation e Stop + leitura ao vivo do transcript.jsonl.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverAntigravityDirs } from '../server/sources/antigravity/accounts';
import { chooseNode, DEFAULT_PORT, hookCommand, MIN_NODE_MAJOR, nodeMajor } from './codex-install';
import { readSettings, tildify, writeSettings, type Settings } from './statusline-install';
import { tr } from '../shared/i18n';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'mod', 'habblaud-antigravity', 'hook.mjs');
export const STATUSLINE_SOURCE = join(ROOT, 'mod', 'habblaud-antigravity', 'statusline.mjs');
export const HOOK_KEY = 'habblaud';
export const CONFIG_NAME = 'antigravity-hook.json';
export const HOOK_TIMEOUT_S = 5;

const USAGE = tr(
  'Uso: npm run antigravity:<install|uninstall|status> [-- opções]\n\n  install     acrescenta o hook "habblaud" em ~/.gemini/config/hooks.json (faz backup antes)\n  uninstall   remove o hook "habblaud" (os outros hooks ficam intactos)\n  status      mostra se o hook está instalado e se o Habblaud está respondendo\n\nOpções:\n  --dry-run        mostra o que mudaria, sem gravar nada\n  --port <n>       porta do Habblaud (padrão: HABBLAUD_PORT ou {0})\n  --node <caminho> o Node {1}+ que roda o hook\n  --uso            também mostra a cota semanal no cartão de uso: acrescenta um statusLine em\n                   ~/.gemini/antigravity-cli/settings.json (com backup; um statusLine que não seja do Habblaud não é trocado)\n  --somente-uso    só o statusline de uso, sem tocar nos hooks (o npm run update usa quando só ele está instalado)\n  -h, --help       mostra esta ajuda',
  [DEFAULT_PORT, MIN_NODE_MAJOR],
);

type Rec = Record<string, unknown>;

export function hooksFilePath(home: string): string {
  return join(home, '.gemini', 'config', 'hooks.json');
}

/** Objeto do hook "habblaud" no formato de hooks.json do Antigravity (camelCase / flat + grouped em PostToolUse). */
export function buildHookSpec(command: string): Rec {
  const handler = { type: 'command', command, timeout: HOOK_TIMEOUT_S };
  return {
    SessionStart: [handler],
    PreInvocation: [handler],
    PostToolUse: [{ matcher: '*', hooks: [handler] }],
    PostInvocation: [handler],
    Stop: [handler],
  };
}

export type PlanResult =
  | { action: 'install' | 'uninstall'; file: Settings; message: string }
  | { action: 'none'; message: string };

export function planInstall(current: Settings, command: string): PlanResult {
  const desired = buildHookSpec(command);
  const existing = current[HOOK_KEY];
  if (JSON.stringify(existing) === JSON.stringify(desired)) {
    return { action: 'none', message: tr('já instalado') };
  }
  const next: Settings = { ...current, [HOOK_KEY]: desired };
  return {
    action: 'install',
    file: next,
    message: existing === undefined ? tr('instalado') : tr('atualizado'),
  };
}

export function planUninstall(current: Settings): PlanResult {
  if (!(HOOK_KEY in current)) return { action: 'none', message: tr('não estava instalado') };
  const next: Settings = { ...current };
  delete next[HOOK_KEY];
  return { action: 'uninstall', file: next, message: tr('removido') };
}

export function inspectInstalled(current: Settings): { installed: boolean; command?: string } {
  const entry = current[HOOK_KEY];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { installed: false };
  const ss = (entry as Rec).SessionStart;
  const cmd = Array.isArray(ss) && ss[0] && typeof (ss[0] as Rec).command === 'string' ? ((ss[0] as Rec).command as string) : undefined;
  return { installed: !!cmd, command: cmd };
}

// ---------------------------------------------------------------------------------------------
// Uso (cota semanal): statusLine do agy (testado em server/test/antigravity-install-usage.test.ts)
// ---------------------------------------------------------------------------------------------

const STATUSLINE_MARK = 'antigravity-statusline.mjs';

export const statuslineCopy = (home: string): string => join(home, '.habblaud', STATUSLINE_MARK);
export const settingsFile = (home: string): string => join(home, '.gemini', 'antigravity-cli', 'settings.json');
/** Pasta do uso: HABBLAUD_USAGE_DIR (a mesma que o statusline e o servidor respeitam) ou ~/.habblaud/usage. */
export const usageDirOf = (home: string, env: NodeJS.ProcessEnv = {}): string => env.HABBLAUD_USAGE_DIR?.trim() || join(home, '.habblaud', 'usage');
export const quotaFile = (home: string, env: NodeJS.ProcessEnv = {}): string => join(usageDirOf(home, env), 'antigravity-quota.json');

/** O agy parte o comando nos espaços e não tira aspas; no Windows, `/` e sem aspas rodam em cmd, PowerShell e bash. */
export function statusLineEntry(copyPath: string): Rec {
  return { type: 'command', command: `node ${copyPath.replace(/\\/g, '/')}`, stack_with_default: true };
}

/** É do Habblaud se o comando termina no nome da cópia (não basta conter: `meu-antigravity-statusline.mjs.sh` não é). */
const OUR_COMMAND_RE = /(^|[\s/\\'"])antigravity-statusline\.mjs['"]?\s*$/;
export function isOurStatusLine(v: unknown): boolean {
  return !!v && typeof v === 'object' && typeof (v as Rec).command === 'string' && OUR_COMMAND_RE.test((v as Rec).command as string);
}

export type UsagePlan = { action: 'install' | 'uninstall'; file: Settings; message: string } | { action: 'none'; message: string } | { action: 'refuse'; message: string };

export function planUsageInstall(current: Settings, copyPath: string): UsagePlan {
  if (/[\s"'$`]/.test(copyPath)) return { action: 'refuse', message: tr('o caminho {0} tem espaço ou aspas: o statusline não rodaria', [copyPath]) };
  const existing = current.statusLine;
  if (existing !== undefined && !isOurStatusLine(existing)) return { action: 'refuse', message: tr('já tem um statusLine que não é do Habblaud; não troquei (encadeie o seu comando com o do Habblaud ou remova o seu)') };
  const wanted = statusLineEntry(copyPath);
  if (JSON.stringify(existing) === JSON.stringify(wanted)) return { action: 'none', message: tr('já instalado') };
  return { action: 'install', file: { ...current, statusLine: wanted }, message: existing === undefined ? tr('instalado') : tr('atualizado') };
}

export function planUsageUninstall(current: Settings): UsagePlan {
  if (!isOurStatusLine(current.statusLine)) return { action: 'none', message: tr('sem statusLine do Habblaud') };
  const { statusLine: _sl, ...rest } = current;
  return { action: 'uninstall', file: rest, message: tr('removido') };
}

function installUsage(home: string, opts: CliOptions, env: NodeJS.ProcessEnv): boolean {
  const settings = settingsFile(home);
  const label = tildify(settings, home);
  const copy = statuslineCopy(home);
  const read = readSettings(settings);
  if ('error' in read) {
    console.error(tr('{0}: {1}. O uso não foi instalado.', [label, read.error]));
    return false;
  }
  const plan = planUsageInstall(read.settings, copy);
  if (plan.action === 'refuse') {
    console.error(tr('{0}: {1}. O uso não foi instalado.', [label, plan.message]));
    return false;
  }
  const sameCopy = existsSync(copy) && readFileSync(copy, 'utf8') === readFileSync(STATUSLINE_SOURCE, 'utf8');
  if (opts.dryRun) {
    console.log(tr('[dry-run] {0}: {1}; {2}: {3}.', [tildify(copy, home), sameCopy ? tr('já instalado') : tr('seria copiado'), label, plan.message]));
    return true;
  }
  if (!sameCopy) {
    mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
    copyFileSync(STATUSLINE_SOURCE, copy);
    console.log(tr('{0}: copiado.', [tildify(copy, home)]));
  }
  if (plan.action === 'install') {
    mkdirSync(dirname(settings), { recursive: true });
    const backup = writeSettings(settings, plan.file, read.raw, new Date());
    console.log(tr('{0}: {1}{2}.', [label, plan.message, backup ? tr(' (backup em {0})', [tildify(backup, home)]) : '']));
  } else console.log(`${label}: ${plan.message}.`);
  console.log(tr('Uso: a cota aparece no cartão do Antigravity depois que o agy renderizar a primeira tela. Arquivo: {0}', [tildify(quotaFile(home, env), home)]));
  return true;
}

function uninstallUsage(home: string, opts: CliOptions, env: NodeJS.ProcessEnv): boolean {
  const settings = settingsFile(home);
  const label = tildify(settings, home);
  const read = readSettings(settings);
  let ok = true;
  if ('error' in read) console.log(tr('{0}: {1}; não mexi.', [label, read.error]));
  else {
    const plan = planUsageUninstall(read.settings);
    if (plan.action !== 'uninstall') console.log(`${label}: ${plan.message}.`);
    else if (opts.dryRun) console.log(tr('[dry-run] {0}: o statusLine do Habblaud seria removido.', [label]));
    else {
      try {
        const backup = writeSettings(settings, plan.file, read.raw, new Date());
        console.log(tr('{0}: statusLine do Habblaud removido{1}.', [label, backup ? tr(' (backup em {0})', [tildify(backup, home)]) : '']));
      } catch (err) {
        console.error(tr('{0}: não consegui gravar ({1})', [label, (err as Error).message]));
        ok = false;
      }
    }
  }
  if (ok) {
    // a cópia e o arquivo da cota (da pasta de HABBLAUD_USAGE_DIR, se houver, e da padrão)
    for (const f of new Set([statuslineCopy(home), quotaFile(home, env), quotaFile(home)])) {
      if (!existsSync(f)) continue;
      if (opts.dryRun) console.log(tr('[dry-run] {0}: seria removido.', [tildify(f, home)]));
      else rmSync(f, { force: true });
    }
  }
  return ok;
}

function usageStatus(home: string, env: NodeJS.ProcessEnv): string {
  const read = readSettings(settingsFile(home));
  if ('error' in read) return tr('Uso (cota semanal): {0}; desligado. Para ligar: npm run antigravity:install -- --uso', [read.error]);
  const sl = read.settings.statusLine;
  if (sl === undefined) return tr('Uso (cota semanal): desligado. Para ligar: npm run antigravity:install -- --uso');
  if (!isOurStatusLine(sl)) return tr('Uso (cota semanal): o settings.json tem um statusLine que não é do Habblaud; a cota não é lida.');
  if (JSON.stringify(sl) !== JSON.stringify(statusLineEntry(statuslineCopy(home)))) return tr('Uso (cota semanal): ligado, mas diferente do esperado; rode npm run antigravity:install -- --uso');
  try {
    const sec = Math.max(0, Math.round((Date.now() - statSync(quotaFile(home, env)).mtimeMs) / 1000));
    return tr('Uso (cota semanal): ligado; última leitura há {0}.', [sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`]);
  } catch {
    return tr('Uso (cota semanal): ligado; ainda sem leitura (abra o agy).');
  }
}

/** Porta gravada por uma instalação anterior em ~/.habblaud/antigravity-hook.json (undefined = não há). */
export function readHookPort(home: string): number | undefined {
  try {
    const j = JSON.parse(readFileSync(join(home, '.habblaud', CONFIG_NAME), 'utf8')) as { port?: unknown };
    return typeof j.port === 'number' && Number.isInteger(j.port) && j.port > 0 && j.port < 65_536 ? j.port : undefined;
  } catch {
    return undefined;
  }
}

function probeNode(bin: string | undefined): string | undefined {
  try {
    if (!bin) {
      const sh = process.env.SHELL || '/bin/sh';
      return execFileSync(sh, ['-lc', 'node --version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3_000 }).trim();
    }
    if (!existsSync(bin)) return undefined;
    return execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3_000 }).trim();
  } catch {
    return undefined;
  }
}

export interface CliOptions {
  cmd: 'install' | 'uninstall' | 'status';
  dryRun: boolean;
  port: number;
  node?: string;
  usage: boolean;
  /** Só o statusline de uso: os hooks e o antigravity-hook.json ficam como estão. */
  onlyUsage: boolean;
  help: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  const opts: CliOptions = {
    cmd: 'status',
    dryRun: false,
    usage: false,
    onlyUsage: false,
    port: Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : DEFAULT_PORT,
    help: false,
  };
  let gotCmd = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!gotCmd && (a === 'install' || a === 'uninstall' || a === 'status')) {
      opts.cmd = a;
      gotCmd = true;
    } else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--uso') opts.usage = true;
    else if (a === '--somente-uso') {
      opts.usage = true;
      opts.onlyUsage = true;
    }
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--port') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0 || n >= 65_536) throw new Error(tr('porta inválida'));
      opts.port = n;
    } else if (a === '--node') {
      const n = argv[++i]?.trim();
      if (!n || !isAbsolute(n)) throw new Error(tr('--node precisa de um caminho absoluto'));
      opts.node = n;
    } else {
      throw new Error(tr('opção desconhecida: {0}\n\n{1}', [a, USAGE]));
    }
  }
  return opts;
}

async function checkHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return false;
    const j = (await res.json()) as { ok?: boolean };
    return j?.ok === true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const home = process.env.HOME || homedir();
  const hooksFile = hooksFilePath(home);
  const dirs = discoverAntigravityDirs(process.env, home);

  if (opts.cmd === 'status') {
    const read = readSettings(hooksFile);
    const info = 'settings' in read ? inspectInstalled(read.settings) : { installed: false };
    const up = await checkHealth(opts.port);
    console.log(tr('Arquivo de hooks: {0} ({1})', [tildify(hooksFile, home), info.installed ? tr('instalado') : tr('não instalado')]));
    if (info.command) console.log(tr('  Comando: {0}', [info.command]));
    console.log(tr('Pastas do Antigravity encontradas: {0}', [dirs.length ? dirs.map((d) => tildify(d, home)).join(', ') : tr('nenhuma')]));
    console.log(usageStatus(home, process.env));
    console.log(tr('Habblaud em 127.0.0.1:{0}: {1}', [opts.port, up ? tr('respondendo') : tr('fora do ar')]));
    return;
  }

  if (opts.cmd === 'install' && opts.onlyUsage) {
    if (!installUsage(home, opts, process.env)) process.exitCode = 1;
    return;
  }

  const read = readSettings(hooksFile);
  if ('error' in read) {
    console.error(tr('Não foi possível ler {0}: {1}', [tildify(hooksFile, home), read.error]));
    process.exit(1);
  }

  let plan: PlanResult;
  if (opts.cmd === 'install') {
    const chosen = opts.node
      ? { bin: opts.node, chosen: probeNode(opts.node) }
      : chooseNode(probeNode, ['/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath]);
    if (opts.node && (nodeMajor(chosen.chosen) ?? 0) < MIN_NODE_MAJOR) {
      console.warn(tr('Atenção: {0} parece anterior ao Node {1}.', [opts.node, MIN_NODE_MAJOR]));
    }
    const command = hookCommand(HOOK_SCRIPT, chosen.bin);
    plan = planInstall(read.settings, command);
  } else {
    plan = planUninstall(read.settings);
  }

  if (plan.action === 'none') {
    console.log(`${tildify(hooksFile, home)}: ${plan.message}.`);
  } else if (opts.dryRun) {
    console.log(tr('[dry-run] {0}: seria {1}.', [tildify(hooksFile, home), plan.message]));
  } else {
    mkdirSync(dirname(hooksFile), { recursive: true });
    const backup = writeSettings(hooksFile, plan.file, read.raw, new Date());
    console.log(tr('{0}: {1}{2}.', [tildify(hooksFile, home), plan.message, backup ? tr(' (backup em {0})', [tildify(backup, home)]) : '']));
  }

  if (opts.cmd === 'uninstall' && !uninstallUsage(home, opts, process.env)) process.exitCode = 1;
  if (opts.cmd === 'install' && opts.usage && !installUsage(home, opts, process.env)) process.exitCode = 1;

  if (opts.cmd === 'install' && !opts.dryRun) {
    const cfgDir = join(home, '.habblaud');
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cfgDir, CONFIG_NAME), `${JSON.stringify({ port: opts.port }, null, 2)}\n`, { mode: 0o600 });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
