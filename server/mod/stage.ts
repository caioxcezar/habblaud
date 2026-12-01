// Cópia estável dos plugins do Claude Code (mod/ + .claude-plugin/marketplace.json) na pasta de dados do app
// (XDG_DATA_HOME/habblaud/mod) com troca atômica. Necessária para o AppImage (cujo caminho de montagem /tmp/.mount_XXXX
// muda a cada abertura) e útil também no .deb e no modo Node para manter um diretório fixo para o Claude Code.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** Os três plugins do Claude Code empacotados no marketplace do Habblaud. */
export const BUNDLED_PLUGINS = ['habblaud', 'habblaud-permissoes', 'habblaud-mensagens'] as const;

/**
 * Pasta estável dos plugins na pasta de dados do app:
 * - `HABBLAUD_MOD_DIR` (se definida);
 * - `XDG_DATA_HOME/habblaud/mod` (se definida);
 * - macOS: `~/Library/Application Support/habblaud/mod`;
 * - Windows: `%LOCALAPPDATA%/habblaud/mod`;
 * - Linux/Unix: `~/.local/share/habblaud/mod`.
 */
export function stableModDir(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform): string {
  const override = env.HABBLAUD_MOD_DIR?.trim();
  if (override) return resolve(override.replace(/^~(?=[\\/]|$)/, home));
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return join(resolve(xdg.replace(/^~(?=[\\/]|$)/, home)), 'habblaud', 'mod');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'habblaud', 'mod');
  if (platform === 'win32') return join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'habblaud', 'mod');
  return join(home, '.local', 'share', 'habblaud', 'mod');
}

/** Confere se `rootDir` tem o manifesto do marketplace e as pastas dos três plugins empacotados. */
export function hasBundledMod(rootDir: string): boolean {
  if (!existsSync(join(rootDir, '.claude-plugin', 'marketplace.json'))) return false;
  return BUNDLED_PLUGINS.every((name) => existsSync(join(rootDir, 'mod', name, '.claude-plugin', 'plugin.json')));
}

/** Versão gravada no `.claude-plugin/marketplace.json` de uma pasta (ou undefined se não existir/for inválido). */
export function readMarketplaceVersion(dir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, '.claude-plugin', 'marketplace.json'), 'utf8')) as { version?: unknown };
    return typeof raw.version === 'string' && raw.version ? raw.version : undefined;
  } catch {
    return undefined;
  }
}

/** Copia recursivamente arquivos regulares (pulando pastas de teste) preservando permissões. */
function copyDirTree(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'tests' || ent.name === 'node_modules') continue;
    const from = join(src, ent.name);
    const to = join(dst, ent.name);
    if (ent.isDirectory()) {
      copyDirTree(from, to);
    } else if (ent.isFile()) {
      copyFileSync(from, to);
      try {
        chmodSync(to, statSync(from).mode & 0o777);
      } catch {
        // Windows ou FS sem chmod: segue sem falhar.
      }
    }
  }
}

/** Remove restos `.staging-*` ou `.old-*` de uma troca anterior interrompida. */
function cleanLeftovers(targetDir: string): void {
  const parent = dirname(targetDir);
  const base = basename(targetDir);
  if (!existsSync(parent)) return;
  try {
    for (const ent of readdirSync(parent)) {
      if (ent.startsWith(`${base}.staging-`) || ent.startsWith(`${base}.old-`)) {
        rmSync(join(parent, ent), { recursive: true, force: true });
      }
    }
  } catch {
    // limpeza oportunista
  }
}

/**
 * Copia `.claude-plugin/marketplace.json` e `mod/{habblaud,habblaud-permissoes,habblaud-mensagens}` de `sourceRoot`
 * para `targetDir` usando staging + rename atômico, removendo a versão anterior ao final.
 */
export function syncStableMod(sourceRoot: string, targetDir: string): { version?: string } {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  cleanLeftovers(targetDir);

  const suffix = `${process.pid}-${Date.now()}`;
  const staging = `${targetDir}.staging-${suffix}`;
  const backup = `${targetDir}.old-${suffix}`;
  try {
    mkdirSync(join(staging, '.claude-plugin'), { recursive: true });
    copyFileSync(join(sourceRoot, '.claude-plugin', 'marketplace.json'), join(staging, '.claude-plugin', 'marketplace.json'));
    for (const name of BUNDLED_PLUGINS) {
      copyDirTree(join(sourceRoot, 'mod', name), join(staging, 'mod', name));
    }
    const hadTarget = existsSync(targetDir);
    if (hadTarget) renameSync(targetDir, backup);
    try {
      renameSync(staging, targetDir);
    } catch (err) {
      if (hadTarget && existsSync(backup) && !existsSync(targetDir)) {
        try {
          renameSync(backup, targetDir);
        } catch {
          // melhor esforço para restaurar
        }
      }
      throw err;
    }
    if (hadTarget) rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return { version: readMarketplaceVersion(targetDir) };
}
