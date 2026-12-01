// Contas do Antigravity (Google Antigravity App e CLI `agy`): cada pasta em `~/.gemini/antigravity*` (ex.:
// `~/.gemini/antigravity`, `~/.gemini/antigravity-cli`). Node puro e sem dependências do servidor: também é importado
// por scripts/docker-up.ts (via tsx) no host.
//
// Privacidade: NUNCA lê credenciais nem configurações pessoais — só confere a existência de `brain/` (ou de
// `settings.json` + `builtin/`). No Docker o host manda os metadados prontos em HABBLAUD_ACCOUNTS.
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { detectExternalAccounts, expandHome, type DetectedAccount } from '../../accounts/detect';

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** A pasta tem a cara de um diretório de dados do Antigravity (`brain/` ou `settings.json` + `builtin/`)? */
export function isAntigravityDir(p: string): boolean {
  if (isDir(join(p, 'brain'))) return true;
  return isFile(join(p, 'settings.json')) && isDir(join(p, 'builtin'));
}

/**
 * Pastas do Antigravity observadas. HABBLAUD_ANTIGRAVITY_DIRS (lista separada por vírgula) substitui a detecção e
 * vale como veio (só precisa existir). Senão: `~/.gemini/antigravity*` que passem em `isAntigravityDir`.
 * Ordem estável: `antigravity` (App) primeiro, depois `antigravity-cli`, depois alfabética.
 */
export function discoverAntigravityDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_ANTIGRAVITY_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  const geminiRoot = join(home, '.gemini');
  const found: string[] = [];
  try {
    for (const ent of readdirSync(geminiRoot, { withFileTypes: true })) {
      if (!ent.name.startsWith('antigravity')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = join(geminiRoot, ent.name);
      if (isAntigravityDir(p)) found.push(p);
    }
  } catch {
    // ~/.gemini inexistente ou ilegível
  }
  const dirs = [...new Set(found.map((p) => expandHome(p, home)))];
  const rank = (d: string) => {
    const b = basename(d).toLowerCase();
    return b === 'antigravity' ? 0 : b === 'antigravity-cli' ? 1 : 2;
  };
  dirs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return dirs;
}

/** Letras candidatas de uma conta do Antigravity (sem colidir com as contas já existentes). */
function letterCandidates(dir: string): string[] {
  const base = basename(dir).toLowerCase();
  const out: string[] = [];
  if (base === 'antigravity-cli') out.push('G', 'A');
  else if (base === 'antigravity-ide') out.push('I', 'A', 'G');
  else {
    const suffix = /^antigravity[-_.]+([a-z])/i.exec(base)?.[1]?.toUpperCase();
    if (suffix) out.push(suffix);
    out.push('A', 'G');
  }
  out.push('V', 'Y', 'M', 'N', 'Z');
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

function defaultAccountName(dir: string, short: string, count: number): string {
  const base = basename(dir).toLowerCase();
  if (base === 'antigravity-cli') return 'Antigravity CLI';
  if (base === 'antigravity-ide') return 'Antigravity IDE';
  if (base === 'antigravity') return count > 1 ? 'Antigravity App' : 'Antigravity';
  return count > 1 ? `Antigravity ${short}` : 'Antigravity';
}

export interface AntigravityDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letras e cores já usadas pelas outras ferramentas (não se repetem). */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/** Uma conta por pasta do Antigravity, NA MESMA ORDEM de `dirs`. */
export function detectAntigravityAccounts(dirs: string[], opts: AntigravityDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  return detectExternalAccounts(dirs, {
    provider: 'antigravity',
    home,
    env,
    defaultDir: join(home, '.gemini', 'antigravity-cli'),
    taken: opts.taken,
    letterCandidates,
    defaultName: defaultAccountName,
  });
}
