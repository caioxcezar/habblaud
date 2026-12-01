// Onde está o `claude` do Claude Code neste computador. Usado pelo terminal interativo (pty/manager.ts), pelo Novo
// agente (spawn/spawn.ts) e pelo auxiliar do host (scripts/codex-bridge.ts). Node puro e sem dependências.
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { tr } from '../shared/i18n';

/** O arquivo existe e pode ser executado (no Windows basta existir: lá não há permissão de execução). */
export function isExecutableFile(file: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Procura um executável no PATH (no Windows, também com as extensões de PATHEXT, se o nome não tiver uma). */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, cwd = process.cwd()): string | undefined {
  const sep = platform === 'win32' ? ';' : ':';
  const envValue = (key: string) => platform === 'win32'
    ? env[Object.keys(env).sort().find((k) => k.toUpperCase() === key) ?? key]
    : env[key];
  const exts =
    platform === 'win32' && !extname(name) ? ['.exe', ...(envValue('PATHEXT') ?? '.COM;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase())] : [''];
  const dirs = (envValue('PATH') ?? (platform === 'win32' ? '' : env.Path ?? '')).split(sep).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = resolve(cwd, platform === 'win32' ? dir.replace(/^"([^"]+)"$/, '$1') : dir, name + ext);
      if (isExecutableFile(file, platform)) return file;
    }
  }
  return undefined;
}

/**
 * O executável do Claude Code: HABBLAUD_CLAUDE_BIN (um caminho, ou um nome procurado
 * no PATH) ou o `claude` do PATH. undefined se não achar.
 */
export function claudeBinFrom(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const set = env.HABBLAUD_CLAUDE_BIN?.trim();
  if (!set) return findExecutable('claude', env, platform);
  return /[\\/]/.test(set) ? resolve(set) : findExecutable(set, env, platform);
}

/** O `claude` que dá para rodar: o de claudeBinFrom, se o arquivo existe e é executável. */
export function runnableClaudeBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const bin = claudeBinFrom(env, platform);
  return bin && isExecutableFile(bin, platform) ? bin : undefined;
}

export interface ClaudeLaunch {
  file: string;
  args: string[];
}

function readLauncher(file: string, encoding: BufferEncoding): string | undefined {
  try {
    if (!statSync(file).isFile()) return undefined;
    return readFileSync(file, encoding);
  } catch {
    return undefined;
  }
}

// Layouts global e local do npm. Só reconhecemos os pontos de entrada do pacote do Claude.
const NPM_INVOCATION = /^(?:"%_prog%"[ \t]+)?"%~?dp0%?[\\/]?((?:node_modules[\\/]|\.\.[\\/])@anthropic-ai[\\/]claude-code[\\/](?:cli\.js|bin[\\/]claude\.exe))"[ \t]+%\*$/i;
const BUN_TARGET = /(?:^|(?:^|[\\/])node_modules[\\/])@anthropic-ai[\\/]claude-code[\\/](cli\.js|bin[\\/]claude\.exe)$/i;

function bunTarget(file: string): string | undefined {
  // Após o caminho UTF-16LE, o .bunx guarda aspas, NUL, metadados do shebang (se houver) e as flags.
  const metadata = readLauncher(file.slice(0, -4) + '.bunx', 'utf16le');
  const entry = metadata && /^([^"\0]+)"\0/.exec(metadata);
  if (!entry) return undefined;
  const path = entry[1];
  const kind = path.match(BUN_TARGET)?.[1].toLowerCase();
  if (!kind) return undefined;
  const flags = metadata.charCodeAt(metadata.length - 1);
  const source = metadata.slice(entry[0].length, -1);
  const absolute = isAbsolute(path) ? 8 : 0;
  const native = kind !== 'cli.js' && flags === (0xab30 | absolute) && source === '';
  // Um cli.js com shebang de Node sem argumentos também pode ser executado diretamente.
  const node = kind === 'cli.js' && flags === (0xab37 | absolute) && source.slice(0, -4) === 'node '
    && source.charCodeAt(5) === (path.length + 1) * 2 && source.charCodeAt(6) === 0
    && source.charCodeAt(7) === 10 && source.charCodeAt(8) === 0;
  return native || node ? resolve(dirname(dirname(file)), path) : undefined;
}

function unsupportedLauncher(file: string): Error {
  return new Error(tr('O lançador do Claude Code não é reconhecido ou está incompleto: {0}. Informe o executável real.', [file]));
}

function launchTarget(target: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, localNode?: string): ClaudeLaunch {
  if (!/\.js$/i.test(target)) return { file: target, args: [...args] };
  const node = localNode && isExecutableFile(localNode) ? localNode : findExecutable('node.exe', env, 'win32', cwd) ?? process.execPath;
  return { file: node, args: [target, ...args] };
}

/**
 * No Windows, resolve lançadores conhecidos para o executável real, preservando o argv e o PID.
 * Um batch desconhecido exige que o usuário informe o executável real. Nenhum argumento passa pelo cmd.exe.
 */
export function resolveClaudeLaunch(bin: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): ClaudeLaunch {
  if (process.platform !== 'win32') return { file: bin, args: [...args] };
  const file = isAbsolute(bin) || /[\\/]/.test(bin) ? resolve(cwd, bin) : findExecutable(bin, env, 'win32', cwd);
  if (!file) throw new Error(tr('o comando "{0}" não foi encontrado no PATH', [bin]));
  const dir = dirname(file);

  if (/\.(cmd|bat)$/i.test(file)) {
    const line = readLauncher(file, 'utf8')?.trimEnd().split(/\r?\n/).at(-1)?.trim();
    // O shim do npm para cli.js termina na linha que expande _prog; o shim nativo chama o .exe diretamente.
    const invocation = line?.replace(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (?:set PATHEXT=%PATHEXT:;\.JS;=;% & )?(?="%_prog%")/i, '');
    const entry = invocation?.match(NPM_INVOCATION)?.[1];
    if (entry) {
      const target = resolve(dir, entry);
      const script = /\.js$/i.test(entry);
      if (isExecutableFile(target) && script === /^"%_prog%"/i.test(invocation ?? '')) return launchTarget(target, args, env, cwd, join(dir, 'node.exe'));
    }
    throw unsupportedLauncher(file);
  }

  if (/\.exe$/i.test(file)) {
    const target = bunTarget(file);
    if (target) {
      if (!isExecutableFile(target)) throw unsupportedLauncher(file);
      return launchTarget(target, args, env, cwd);
    }
  }
  return { file, args: [...args] };
}
