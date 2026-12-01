// Contas do Codex: uma pasta CODEX_HOME por conta (~/.codex, ~/.codex-trabalho...). Node puro e sem dependências
// do servidor: também é importado por scripts/docker-up.ts (via tsx) no host.
//
// Descoberta: HABBLAUD_CODEX_DIRS (lista separada por vírgula) substitui tudo; senão CODEX_HOME e `$HOME/.codex*`
// que tenham cara de pasta do Codex (isCodexHome). Letra da conta: o alias de shell `alias x='CODEX_HOME=... codex'`
// (sem CODEX_HOME = a pasta padrão); sem alias, uma letra derivada que não colide com as do Claude Code. Cor: da
// paleta das contas, sem repetir as do Claude Code. Nome: "Codex" (ou "Codex X" com mais de uma conta). O plano
// vem depois, dos arquivos de sessão (rate_limits.plan_type).
//
// Privacidade: NUNCA lê `auth.json` nem `config.toml` (só confere se existem, em isCodexHome); dos arquivos de shell,
// só as linhas `alias X='... codex ...'`. No Docker o host manda tudo pronto em HABBLAUD_ACCOUNTS (`provider:
// 'codex'`, com o `configDir` do host: é nele que o `codex queue` roda).
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  detectExternalAccounts,
  expandHome,
  isCodexHome,
  parseAccountOverrides,
  type AccountOverride,
  type DetectedAccount,
} from '../../accounts/detect';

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

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Pasta padrão do Codex: CODEX_HOME ou $HOME/.codex. */
export function defaultCodexHome(env: NodeJS.ProcessEnv, home: string): string {
  const raw = env.CODEX_HOME?.trim();
  return raw ? expandHome(raw, home) : join(home, '.codex');
}

/**
 * Pastas do Codex observadas. HABBLAUD_CODEX_DIRS (lista separada por vírgula) substitui a detecção e vale como
 * veio (só precisa existir: uma conta recém-criada ainda não tem sessões). Senão: CODEX_HOME e `$HOME/.codex*` que
 * passem em isCodexHome. Ordem estável: a padrão primeiro, depois alfabética.
 */
export function discoverCodexDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_CODEX_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  const found: string[] = [];
  const main = defaultCodexHome(env, home);
  if (isCodexHome(main)) found.push(main);
  try {
    for (const ent of readdirSync(home, { withFileTypes: true })) {
      if (!ent.name.startsWith('.codex')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = join(home, ent.name);
      if (isCodexHome(p)) found.push(p);
    }
  } catch {
    // $HOME ilegível (ex.: container sem home)
  }
  const dirs = [...new Set(found.map((p) => expandHome(p, home)))];
  dirs.sort((a, b) => (a === main ? 0 : 1) - (b === main ? 0 : 1) || a.localeCompare(b));
  return dirs;
}

/** Overrides das contas do Codex em HABBLAUD_ACCOUNTS (vindos do host, no Docker). */
export function codexOverrides(raw: string | undefined): AccountOverride[] {
  return parseAccountOverrides(raw).filter((o) => o.provider === 'codex');
}

/** Letras candidatas de uma conta sem alias: a inicial do sufixo (".codex-trabalho" → T), X, Y, Z... e o alfabeto. */
function letterCandidates(dir: string): string[] {
  const suffix = /^\.?codex[-_.]+([A-Za-z])/i.exec(basename(dir))?.[1]?.toUpperCase();
  const out = suffix ? [suffix] : [];
  out.push('X', 'Y', 'Z', 'W', 'V', 'U');
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

export interface CodexDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letras e cores já usadas pelas contas do Claude Code (não se repetem). */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/**
 * Uma conta por pasta do Codex, NA MESMA ORDEM de `dirs`. `configDir` é o caminho para exibição e para o `codex
 * queue` (no Docker, o do host, vindo de HABBLAUD_ACCOUNTS). Sem e-mail (não sai sem ler credenciais) e sem plano
 * (vem dos arquivos de sessão).
 */
export function detectCodexAccounts(dirs: string[], opts: CodexDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  return detectExternalAccounts(dirs, {
    provider: 'codex',
    home,
    env,
    defaultDir: defaultCodexHome(env, home),
    taken: opts.taken,
    letterCandidates,
    defaultName: (_dir, short, count) => (count > 1 ? `Codex ${short}` : 'Codex'),
  });
}

const PLAN_NAMES: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  promax: 'Pro Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  edu_plus: 'Edu Plus',
  edu_pro: 'Edu Pro',
};

/** `rate_limits.plan_type` do Codex ("plus", "pro", "self_serve_business_usage_based"...) para exibir. */
export function codexPlanLabel(raw: unknown): string | undefined {
  const v = str(raw)?.toLowerCase();
  if (!v || v === 'unknown') return undefined;
  if (PLAN_NAMES[v]) return PLAN_NAMES[v];
  return v
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ')
    .slice(0, 40);
}
