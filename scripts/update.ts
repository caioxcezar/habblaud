// Atualiza o Habblaud a partir do remoto que a branch atual segue (git fetch + fast-forward), reconstrói e atualiza o
// que já está instalado. Roda no HOST, com tsx:
//
//   npm run update                 # se houver versão nova: fast-forward, npm ci, build e reinstala o que já existe
//   npm run update -- --dry-run    # só mostra o que faria (o git fetch roda, mas nada muda na pasta)
//   npm run update -- --force      # refaz npm ci, build e as reinstalações mesmo sem versão nova
//   npm run update -- --test       # também roda npm test (mostra o resultado; falhas não interrompem)
//
// Nunca mistura: com alterações locais, sem remoto seguido ou com commits locais que o remoto não tem, para e explica.
// Antes de mudar a pasta, cria a tag pre-update-<data> (desfazer: git reset --hard <tag>) e grava um marcador de
// atualização pendente em <.git>/habblaud-update.json: se algo falhar depois do fast-forward (npm ci, build, um
// instalador), a próxima rodada RETOMA as etapas que faltam em vez de dizer que já está na versão mais nova. O marcador
// só sai quando tudo terminou bem.
//
// A etapa final (mod do Claude Code e instaladores) roda num PROCESSO NOVO (`npm run update -- --etapa-final`), depois
// do build: assim usa o código da versão nova, inclusive o do próprio atualizador e o do mod-install.ts. Ela atualiza só
// o que já está instalado: o mod nas contas que o têm, os hooks do Codex só nas pastas que já os têm (com a porta e a
// espera já configuradas), os hooks do Antigravity se estiverem lá e o statusline de uso dele por conta própria
// (`--somente-uso` quando só ele existe). Nunca instala nada novo. Não sobe nem para o servidor: no fim diz como reiniciar.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverClaudeDirs } from '../server/accounts/detect';
import { hooksFilePath, inspectInstalled, isOurStatusLine, readHookPort, settingsFile } from './antigravity-install';
import { discoverCodexHomes, isOurHandler, isValidWait, readHookConfig } from './codex-install';
import { makeClaudeRunner, readPackageVersion, updateInstalledMods } from './mod-install';
import { readSettings, shellQuote, tildify } from './statusline-install';
import { tr } from '../shared/i18n';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = tr(
  'Uso: npm run update [-- opções]\n\nAtualiza a partir do remoto que a branch atual segue (só fast-forward), reconstrói e atualiza o que já está instalado.\n\nOpções:\n  --dry-run   mostra o que faria, sem mudar nada (o git fetch roda)\n  --force     refaz npm ci, build e as reinstalações mesmo sem versão nova\n  --test      também roda npm test (as falhas não interrompem)\n  -h, --help  mostra esta ajuda',
);

/** A etapa final, num processo novo (com o código da versão nova). Não é para uso direto. */
export const FINAL_STEP_FLAG = '--etapa-final';
export const FINAL_STEP_ARGS = ['run', 'update', '--', FINAL_STEP_FLAG];
export const PENDING_FILE = 'habblaud-update.json';

export interface UpdateOptions {
  dryRun: boolean;
  force: boolean;
  test: boolean;
  help: boolean;
  /** Interno: só a etapa final (mod e instaladores). */
  finalStep: boolean;
}

export function parseArgs(argv: string[]): UpdateOptions {
  const o: UpdateOptions = { dryRun: false, force: false, test: false, help: false, finalStep: false };
  for (const a of argv) {
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--force') o.force = true;
    else if (a === '--test') o.test = true;
    else if (a === FINAL_STEP_FLAG) o.finalStep = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(tr('opção desconhecida: {0}\n\n{1}', [a, USAGE]));
  }
  return o;
}

// ---------------------------------------------------------------------------------------------
// Funções puras (testadas em server/test/update.test.ts)
// ---------------------------------------------------------------------------------------------

export interface GitState {
  branch: string;
  /** A referência seguida pela branch (ex.: origin/main). */
  upstream?: string;
  /** Nome configurado do remoto; "." indica outra branch do mesmo repositório. */
  remote?: string;
  /** `git status --porcelain` não vazio. */
  dirty: boolean;
  /** Commits locais que o remoto não tem / commits do remoto que a pasta não tem (depois do fetch). */
  ahead: number;
  behind: number;
}

export type GitPlan = { action: 'blocked'; reason: string } | { action: 'up-to-date' } | { action: 'fast-forward'; behind: number };

export function planGit(s: GitState): GitPlan {
  if (s.branch === 'HEAD') return { action: 'blocked', reason: tr('a pasta não está numa branch (HEAD solto); faça checkout da branch que você usa (ex.: git checkout main)') };
  if (s.dirty) return { action: 'blocked', reason: tr('há alterações locais não commitadas; faça commit ou git stash antes de atualizar') };
  if (!s.upstream) return { action: 'blocked', reason: tr('a branch {0} não segue nenhum remoto; configure com git branch --set-upstream-to=origin/main', [s.branch]) };
  if (s.ahead > 0) return { action: 'blocked', reason: tr('a branch {0} tem {1} commit(s) que {2} não tem; atualizar misturaria o histórico. Resolva à mão (git pull --rebase ou git merge {2})', [s.branch, s.ahead, s.upstream]) };
  if (s.behind === 0) return { action: 'up-to-date' };
  return { action: 'fast-forward', behind: s.behind };
}

/** Atualização que começou e não terminou (gravada antes do fast-forward). */
export interface PendingUpdate {
  tag: string;
  from: string;
  startedAt: number;
}

export type RunPlan = { action: 'blocked'; reason: string } | { action: 'up-to-date' } | { action: 'run'; fastForward: boolean; resume: boolean };

/**
 * O que esta rodada faz. Com uma atualização pendente, retoma (mesmo sem versão nova); sem nada pendente e sem versão
 * nova, só com --force. Os bloqueios do git valem sempre (inclusive na retomada).
 */
export function planRun(git: GitPlan, pending: PendingUpdate | undefined, force: boolean): RunPlan {
  if (git.action === 'blocked') return git;
  const fastForward = git.action === 'fast-forward';
  if (!fastForward && !pending && !force) return { action: 'up-to-date' };
  return { action: 'run', fastForward, resume: !!pending };
}

export interface Installed {
  /** Pastas do Codex cujo hooks.json tem os hooks do Habblaud (só elas são atualizadas). */
  codexHomes: string[];
  /** O hooks.json do Antigravity tem a chave "habblaud". */
  antigravity: boolean;
  /** O settings.json do agy tem o statusLine do Habblaud (antigravity:install -- --uso). */
  antigravityUsage: boolean;
}

/** O que já está configurado e precisa sobreviver à reinstalação. */
export interface SavedConfig {
  codexPort?: number;
  codexWaitS?: number;
  antigravityPort?: number;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);

/** O hooks.json de uma pasta do Codex tem algum handler do Habblaud? */
export function codexHasOurHooks(file: Rec): boolean {
  const hooks = rec(file.hooks);
  if (!hooks) return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g) => Array.isArray(rec(g)?.hooks) && (rec(g)!.hooks as unknown[]).some(isOurHandler)));
}

const validPort = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 65_536;

interface ReinstallStep {
  label: string;
  installer: 'codex' | 'antigravity';
  args: string[];
}

/** Planeja uma reinstalação por pasta do Codex já configurada e atualiza só as integrações existentes do Antigravity. */
export function reinstallSteps(i: Installed, cfg: SavedConfig = {}): ReinstallStep[] {
  const steps: ReinstallStep[] = [];
  const codexExtra = [...(validPort(cfg.codexPort) ? ['--port', String(cfg.codexPort)] : []), ...(isValidWait(cfg.codexWaitS) ? ['--espera', String(cfg.codexWaitS)] : [])];
  for (const dir of i.codexHomes) {
    steps.push({ label: tr('Hooks do Codex ({0})', [dir]), installer: 'codex', args: ['--conta', dir, ...codexExtra] });
  }
  const agyPort = validPort(cfg.antigravityPort) ? ['--port', String(cfg.antigravityPort)] : [];
  if (i.antigravity) {
    steps.push(
      i.antigravityUsage
        ? { label: tr('Hooks e uso do Antigravity'), installer: 'antigravity', args: ['--uso', ...agyPort] }
        : { label: tr('Hooks do Antigravity'), installer: 'antigravity', args: agyPort },
    );
  } else if (i.antigravityUsage) {
    steps.push({ label: tr('Uso do Antigravity (statusline)'), installer: 'antigravity', args: ['--somente-uso'] });
  }
  return steps;
}

// ---------------------------------------------------------------------------------------------
// Efeitos
// ---------------------------------------------------------------------------------------------

export function detectInstalled(env: NodeJS.ProcessEnv, home: string): Installed {
  const codexHomes = discoverCodexHomes(env, home)
    .dirs.filter((dir) => {
      const read = readSettings(join(dir, 'hooks.json'));
      return 'settings' in read && codexHasOurHooks(read.settings);
    });
  const agyHooks = readSettings(hooksFilePath(home));
  const agySettings = readSettings(settingsFile(home));
  return {
    codexHomes,
    antigravity: 'settings' in agyHooks && inspectInstalled(agyHooks.settings).installed,
    antigravityUsage: 'settings' in agySettings && isOurStatusLine(agySettings.settings.statusLine),
  };
}

export function readSavedConfig(home: string): SavedConfig {
  const codex = readHookConfig(home);
  const cfg: SavedConfig = {};
  if (validPort(codex?.port)) cfg.codexPort = codex!.port;
  if (typeof codex?.permissionTimeoutS === 'number') cfg.codexWaitS = codex.permissionTimeoutS;
  const agyPort = readHookPort(home);
  if (validPort(agyPort)) cfg.antigravityPort = agyPort;
  return cfg;
}

export function readPending(gitDir: string): PendingUpdate | undefined {
  try {
    const j = rec(JSON.parse(readFileSync(join(gitDir, PENDING_FILE), 'utf8')));
    if (j && typeof j.tag === 'string' && typeof j.from === 'string') return { tag: j.tag, from: j.from, startedAt: typeof j.startedAt === 'number' ? j.startedAt : 0 };
  } catch {
    // ausente ou ilegível: nada pendente
  }
  return undefined;
}

export function writePending(gitDir: string, p: PendingUpdate): void {
  writeFileSync(join(gitDir, PENDING_FILE), `${JSON.stringify(p)}\n`);
}

export function clearPending(gitDir: string): void {
  rmSync(join(gitDir, PENDING_FILE), { force: true });
}

function git(args: string[], cwd = ROOT): { code: number; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function gitDir(): string {
  const d = git(['rev-parse', '--git-dir']).out || '.git';
  return isAbsolute(d) ? d : join(ROOT, d);
}

/**
 * npm com a saída à vista. Rodando por `npm run update`, usa o mesmo npm (npm_execpath) pelo Node, sem shell. Sem ele,
 * o `npm` do PATH: os argumentos destas etapas são fixos. Os instaladores recebem seus argumentos diretamente pelo Node.
 */
function npm(args: string[]): number {
  const cli = process.env.npm_execpath;
  const r =
    cli && /\.c?js$/i.test(cli)
      ? spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, stdio: 'inherit', windowsHide: true })
      : process.platform === 'win32'
        ? spawnSync(`npm ${args.map((a) => (/^[\w.:/=-]+$/.test(a) ? a : `"${a}"`)).join(' ')}`, { cwd: ROOT, stdio: 'inherit', shell: true, windowsHide: true })
        : spawnSync('npm', args, { cwd: ROOT, stdio: 'inherit' });
  return r.status ?? 1;
}

export function readGitState(cwd = ROOT): GitState {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).out || 'HEAD';
  const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
  const upstream = up.code === 0 && up.out ? up.out : undefined;
  const remote = upstream ? git(['config', '--get', `branch.${branch}.remote`], cwd).out || undefined : undefined;
  const dirty = git(['status', '--porcelain'], cwd).out.length > 0;
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const [a, b] = git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], cwd).out.split(/\s+/).map(Number);
    ahead = Number.isFinite(a) ? a : 0;
    behind = Number.isFinite(b) ? b : 0;
  }
  return { branch, upstream, remote, dirty, ahead, behind };
}

/** A referência de uma branch local já está disponível no repositório. */
export function fetchArgs(state: GitState): string[] | undefined {
  if (state.remote && state.remote !== '.') return ['fetch', '--tags', '--prune', '--', state.remote];
}

function manualCommand({ installer, args }: ReinstallStep): string {
  const flags = args.map((arg, i) => {
    if (args[i - 1] !== '--conta') return arg;
    return process.platform === 'win32' ? `'${arg.replace(/'/g, "''")}'` : shellQuote(arg);
  });
  return `run ${installer}:install${flags.length ? ` -- ${flags.join(' ')}` : ''}`;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class Fatal extends Error {}

const say = (s: string) => console.log(s);

/** Etapa final, já com o código novo: mod e instaladores do que existe. Sucesso total apaga o marcador. */
function finalStep(env: NodeJS.ProcessEnv, home: string): number {
  const version = readPackageVersion(ROOT);
  say(tr('\n==> Mod do Claude Code (só nas contas que já o têm)'));
  const mod = updateInstalledMods(
    discoverClaudeDirs(env, home).map((dir) => ({ dir, label: tildify(dir, home) })),
    { env, home, root: ROOT, version, claude: makeClaudeRunner() },
  );
  for (const l of mod.lines) say(`  ${l.level === 'warn' ? '! ' : ''}${l.text}`);
  if (!mod.lines.length) say(mod.installed ? tr('  já na versão {0}', [version]) : tr('  não instalado (para instalar: npm run mod:install)'));

  const installed = detectInstalled(env, home);
  let failed = 0;
  for (const s of reinstallSteps(installed, readSavedConfig(home))) {
    say(`\n==> ${s.label}`);
    // Caminhos vindos da descoberta podem ter espaços ou caracteres especiais de shell.
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', `${s.installer}-install.ts`), 'install', ...s.args], {
      cwd: ROOT, stdio: 'inherit', windowsHide: true,
    });
    if (r.status !== 0) {
      failed++;
      say(tr('  ! falhou; rode à mão: npm {0}', [manualCommand(s)]));
    }
  }

  if (failed || mod.failed) {
    say(tr('\nA atualização ficou incompleta: rode npm run update de novo para retomar (o código novo já está na pasta).'));
    return 1;
  }
  clearPending(gitDir());
  say(tr('\nPronto. Reinicie o Habblaud para usar a versão nova: no Docker, npm run docker:up; no modo Node, pare o servidor e rode npm start.'));
  if (mod.installed) say(tr('Sessões abertas do Claude Code: /reload-plugins.'));
  if (installed.codexHomes.length) say(tr('Codex: se algum hook mudou, aprove de novo em /hooks.'));
  return 0;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const env = process.env;
  const home = env.HOME || homedir();
  if (opts.finalStep) {
    process.exitCode = finalStep(env, home);
    return;
  }

  // 1. O que há de novo no remoto (o fetch não mexe na pasta) e se há uma atualização pela metade.
  let state = readGitState();
  const fetch = fetchArgs(state);
  if (fetch) {
    say(tr('==> Buscando novidades em {0}', [state.upstream!]));
    const f = git(fetch);
    if (f.code !== 0) throw new Fatal(tr('o git fetch falhou: {0}', [f.err || String(f.code)]));
    state = readGitState();
  }
  const dir = gitDir();
  const pending = readPending(dir);
  const run = planRun(planGit(state), pending, opts.force);
  if (run.action === 'blocked') throw new Fatal(run.reason);
  const before = readPackageVersion(ROOT);
  if (run.action === 'up-to-date') {
    say(tr('Já está na versão mais nova de {0} ({1}). Para refazer mesmo assim: npm run update -- --force', [state.upstream!, before]));
    return;
  }

  if (opts.dryRun) {
    if (run.resume) say(tr('[dry-run] retomaria a atualização interrompida (tag {0})', [pending!.tag]));
    if (run.fastForward) say(tr('[dry-run] avançaria {0} commit(s) até {1}', [state.behind, state.upstream!]));
    else if (!run.resume) say(tr('[dry-run] sem versão nova; refaria tudo (--force)'));
    say(tr('[dry-run] rodaria npm ci e npm run build{0}', [opts.test ? tr(' e npm test') : '']));
    say(tr('[dry-run] conferiria o mod do Habblaud em {0} conta(s) do Claude Code', [discoverClaudeDirs(env, home).length]));
    const steps = reinstallSteps(detectInstalled(env, home), readSavedConfig(home));
    for (const s of steps) say(tr('[dry-run] {0}: npm {1}', [s.label, manualCommand(s)]));
    if (!steps.length) say(tr('[dry-run] nenhum hook do Codex ou do Antigravity instalado: nada a reinstalar'));
    return;
  }

  // 2. Ponto de retorno e marcador de pendência ANTES de mexer na pasta; depois o fast-forward.
  let tag = pending?.tag;
  if (run.resume) say(tr('Retomando a atualização interrompida (ponto de retorno: tag {0}).', [tag!]));
  if (!tag) {
    tag = `pre-update-${stamp(new Date())}`;
    if (git(['tag', tag]).code !== 0) throw new Fatal(tr('não consegui criar a tag {0}', [tag]));
    say(tr('Ponto de retorno: tag {0} (desfazer: git reset --hard {0} && npm ci && npm run build)', [tag]));
  }
  writePending(dir, { tag, from: pending?.from ?? before, startedAt: pending?.startedAt ?? Date.now() });
  if (run.fastForward) {
    const m = git(['merge', '--ff-only', '@{u}']);
    if (m.code !== 0) throw new Fatal(tr('o fast-forward falhou: {0}', [m.err || String(m.code)]));
  }
  const from = pending?.from ?? before;
  const after = readPackageVersion(ROOT);
  say(from === after ? tr('Versão: {0}', [after]) : tr('Versão: {0} → {1}', [from, after]));

  // 3. Dependências e build.
  say(tr('\n==> npm ci'));
  if (npm(['ci']) !== 0) throw new Fatal(tr('o npm ci falhou; rode npm run update de novo para retomar (ponto de retorno: {0})', [tag]));
  if (opts.test) {
    say(tr('\n==> npm test (as falhas não interrompem a atualização)'));
    npm(['test']);
  }
  say(tr('\n==> npm run build'));
  if (npm(['run', 'build']) !== 0) throw new Fatal(tr('o build falhou; rode npm run update de novo para retomar (ponto de retorno: {0})', [tag]));

  // 4. Mod e instaladores num processo novo: com o código da versão nova (este processo ainda tem o antigo carregado).
  process.exitCode = npm(FINAL_STEP_ARGS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Fatal ? tr('[update] Parei: {0}', [err.message]) : tr('[update] Erro: {0}', [(err as Error).message ?? String(err)]));
    process.exitCode = 1;
  });
}

