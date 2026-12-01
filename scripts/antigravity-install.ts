// Instala (ou remove) os hooks do Habblaud no Google Antigravity (App e CLI `agy`). Roda no HOST, com tsx:
//
//   npm run antigravity:install     # acrescenta a chave "habblaud" em ~/.gemini/config/hooks.json (backup antes)
//   npm run antigravity:uninstall   # remove só a chave "habblaud" (os outros hooks ficam intactos)
//   npm run antigravity:status      # mostra se os hooks estão instalados e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --node <caminho>)
//
// Reaproveita utilitários de scripts/codex-install.ts e scripts/statusline-install.ts (DRY).
// Nota: não registra PreToolUse para nunca interferir nas regras de permissão do Antigravity; observa via
// SessionStart, PreInvocation, PostToolUse (matcher "*"), PostInvocation e Stop + leitura ao vivo do transcript.jsonl.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverAntigravityDirs } from '../server/sources/antigravity/accounts';
import { chooseNode, DEFAULT_PORT, hookCommand, MIN_NODE_MAJOR, nodeMajor } from './codex-install';
import { readSettings, tildify, writeSettings, type Settings } from './statusline-install';
import { tr } from '../shared/i18n';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'mod', 'habblaud-antigravity', 'hook.mjs');
export const HOOK_KEY = 'habblaud';
export const CONFIG_NAME = 'antigravity-hook.json';
export const HOOK_TIMEOUT_S = 5;

const USAGE = tr(
  'Uso: npm run antigravity:<install|uninstall|status> [-- opções]\n\n  install     acrescenta o hook "habblaud" em ~/.gemini/config/hooks.json (faz backup antes)\n  uninstall   remove o hook "habblaud" (os outros hooks ficam intactos)\n  status      mostra se o hook está instalado e se o Habblaud está respondendo\n\nOpções:\n  --dry-run        mostra o que mudaria, sem gravar nada\n  --port <n>       porta do Habblaud (padrão: HABBLAUD_PORT ou {0})\n  --node <caminho> o Node {1}+ que roda o hook\n  -h, --help       mostra esta ajuda',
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
  help: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  const opts: CliOptions = {
    cmd: 'status',
    dryRun: false,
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
    console.log(tr('Habblaud em 127.0.0.1:{0}: {1}', [opts.port, up ? tr('respondendo') : tr('fora do ar')]));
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
