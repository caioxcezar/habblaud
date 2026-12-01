// Atualiza o Habblaud a partir do remoto que a branch atual segue (git fetch + fast-forward), reconstrói e atualiza o
// que já está instalado. Roda no HOST, com tsx:
//
//   npm run update                 # se houver versão nova: fast-forward, npm ci, build e reinstala o que já existe
//   npm run update -- --dry-run    # só mostra o que faria (o git fetch roda, mas nada muda na pasta)
//   npm run update -- --force      # refaz npm ci, build e as reinstalações mesmo sem versão nova
//   npm run update -- --test       # também roda npm test (mostra o resultado; falhas não interrompem)
//
// Nunca mistura: com alterações locais, sem remoto seguido ou com commits locais que o remoto não tem, para e explica.
// Antes de mudar a pasta, cria a tag pre-update-<data> (desfazer: git reset --hard <tag>). Reinstala só o que já está
// instalado (o mod nas contas que o têm, os hooks do Codex e os do Antigravity, e o --uso se estiver ligado): nunca
// instala nada novo. Não sobe nem para o servidor (depende de como cada um roda o Habblaud): no fim diz como reiniciar.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverClaudeDirs } from '../server/accounts/detect';
import { hooksFilePath, inspectInstalled, isOurStatusLine, settingsFile } from './antigravity-install';
import { discoverCodexHomes, isOurHandler } from './codex-install';
import { makeClaudeRunner, readPackageVersion, updateInstalledMods } from './mod-install';
import { readSettings, tildify } from './statusline-install';
import { tr } from '../shared/i18n';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = tr(
  'Uso: npm run update [-- opções]\n\nAtualiza a partir do remoto que a branch atual segue (só fast-forward), reconstrói e atualiza o que já está instalado.\n\nOpções:\n  --dry-run   mostra o que faria, sem mudar nada (o git fetch roda)\n  --force     refaz npm ci, build e as reinstalações mesmo sem versão nova\n  --test      também roda npm test (as falhas não interrompem)\n  -h, --help  mostra esta ajuda',
);

export interface UpdateOptions {
  dryRun: boolean;
  force: boolean;
  test: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): UpdateOptions {
  const o: UpdateOptions = { dryRun: false, force: false, test: false, help: false };
  for (const a of argv) {
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--force') o.force = true;
    else if (a === '--test') o.test = true;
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
  /** O remoto que a branch segue (ex.: origin/main); undefined = não segue nenhum. */
  upstream?: string;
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

export interface Installed {
  /** Pastas do Codex cujo hooks.json tem os hooks do Habblaud. */
  codexHomes: string[];
  /** O hooks.json do Antigravity tem a chave "habblaud". */
  antigravity: boolean;
  /** O settings.json do agy tem o statusLine do Habblaud (antigravity:install -- --uso). */
  antigravityUsage: boolean;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);

/** O hooks.json de uma pasta do Codex tem algum handler do Habblaud? */
export function codexHasOurHooks(file: Rec): boolean {
  const hooks = rec(file.hooks);
  if (!hooks) return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g) => Array.isArray(rec(g)?.hooks) && (rec(g)!.hooks as unknown[]).some(isOurHandler)));
}

/** Os instaladores a rodar de novo, com os argumentos (sempre os mesmos `npm run` que a pessoa rodaria). */
export function reinstallSteps(i: Installed): Array<{ label: string; args: string[] }> {
  const steps: Array<{ label: string; args: string[] }> = [];
  if (i.codexHomes.length) steps.push({ label: tr('Hooks do Codex'), args: ['run', 'codex:install'] });
  if (i.antigravity || i.antigravityUsage) {
    steps.push(
      i.antigravityUsage
        ? { label: tr('Hooks e uso do Antigravity'), args: ['run', 'antigravity:install', '--', '--uso'] }
        : { label: tr('Hooks do Antigravity'), args: ['run', 'antigravity:install'] },
    );
  }
  return steps;
}

// ---------------------------------------------------------------------------------------------
// Efeitos
// ---------------------------------------------------------------------------------------------

export function detectInstalled(env: NodeJS.ProcessEnv, home: string): Installed {
  const codexHomes = discoverCodexHomes(env, home).dirs.filter((dir) => {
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

function git(args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/**
 * npm com a saída à vista. Rodando por `npm run update`, usa o mesmo npm (npm_execpath) pelo Node, sem shell. Sem ele,
 * o `npm` do PATH: no Windows é um .cmd, que só roda pelo shell, então vai como uma linha só (os argumentos são fixos,
 * nunca vêm do usuário).
 */
function npm(args: string[]): number {
  const cli = process.env.npm_execpath;
  const r =
    cli && /\.c?js$/i.test(cli)
      ? spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, stdio: 'inherit', windowsHide: true })
      : process.platform === 'win32'
        ? spawnSync(`npm ${args.join(' ')}`, { cwd: ROOT, stdio: 'inherit', shell: true, windowsHide: true })
        : spawnSync('npm', args, { cwd: ROOT, stdio: 'inherit' });
  return r.status ?? 1;
}

function readGitState(): GitState {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).out || 'HEAD';
  const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = up.code === 0 && up.out ? up.out : undefined;
  const dirty = git(['status', '--porcelain']).out.length > 0;
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const [a, b] = git(['rev-list', '--left-right', '--count', `HEAD...${upstream}`]).out.split(/\s+/).map(Number);
    ahead = Number.isFinite(a) ? a : 0;
    behind = Number.isFinite(b) ? b : 0;
  }
  return { branch, upstream, dirty, ahead, behind };
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class Fatal extends Error {}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const env = process.env;
  const home = env.HOME || homedir();
  const say = (s: string) => console.log(s);

  // 1. O que há de novo no remoto (o fetch não mexe na pasta).
  let state = readGitState();
  if (state.upstream) {
    const remote = state.upstream.split('/')[0];
    say(tr('==> Buscando novidades em {0}', [state.upstream]));
    const f = git(['fetch', remote, '--tags', '--prune']);
    if (f.code !== 0) throw new Fatal(tr('o git fetch falhou: {0}', [f.err || String(f.code)]));
    state = readGitState();
  }
  const plan = planGit(state);
  if (plan.action === 'blocked') throw new Fatal(plan.reason);
  const before = readPackageVersion(ROOT);
  if (plan.action === 'up-to-date' && !opts.force) {
    say(tr('Já está na versão mais nova de {0} ({1}). Para refazer mesmo assim: npm run update -- --force', [state.upstream!, before]));
    return;
  }

  const installed = detectInstalled(env, home);
  const claudeDirs = discoverClaudeDirs(env, home);
  const steps = reinstallSteps(installed);
  if (opts.dryRun) {
    say(plan.action === 'fast-forward' ? tr('[dry-run] avançaria {0} commit(s) até {1}', [plan.behind, state.upstream!]) : tr('[dry-run] sem versão nova; refaria tudo (--force)'));
    say(tr('[dry-run] rodaria npm ci e npm run build{0}', [opts.test ? tr(' e npm test') : '']));
    say(tr('[dry-run] conferiria o mod do Habblaud em {0} conta(s) do Claude Code', [claudeDirs.length]));
    for (const s of steps) say(tr('[dry-run] {0}: npm {1}', [s.label, s.args.join(' ')]));
    if (!steps.length) say(tr('[dry-run] nenhum hook do Codex ou do Antigravity instalado: nada a reinstalar'));
    return;
  }

  // 2. Ponto de retorno e fast-forward.
  const tag = `pre-update-${stamp(new Date())}`;
  if (git(['tag', tag]).code !== 0) throw new Fatal(tr('não consegui criar a tag {0}', [tag]));
  say(tr('Ponto de retorno: tag {0} (desfazer: git reset --hard {0} && npm ci && npm run build)', [tag]));
  if (plan.action === 'fast-forward') {
    const m = git(['merge', '--ff-only', state.upstream!]);
    if (m.code !== 0) throw new Fatal(tr('o fast-forward falhou: {0}', [m.err || String(m.code)]));
  }
  const after = readPackageVersion(ROOT);
  say(before === after ? tr('Versão: {0}', [after]) : tr('Versão: {0} → {1}', [before, after]));

  // 3. Dependências e build (com o código novo, num processo novo).
  say(tr('\n==> npm ci'));
  if (npm(['ci']) !== 0) throw new Fatal(tr('o npm ci falhou (ponto de retorno: {0})', [tag]));
  if (opts.test) {
    say(tr('\n==> npm test (as falhas não interrompem a atualização)'));
    npm(['test']);
  }
  say(tr('\n==> npm run build'));
  if (npm(['run', 'build']) !== 0) throw new Fatal(tr('o build falhou (ponto de retorno: {0})', [tag]));

  // 4. O que já estava instalado, com o código novo. Os instaladores rodam como processos novos (leem o código novo).
  say(tr('\n==> Mod do Claude Code (só nas contas que já o têm)'));
  const mod = updateInstalledMods(
    claudeDirs.map((dir) => ({ dir, label: tildify(dir, home) })),
    { env, home, root: ROOT, version: after, claude: makeClaudeRunner() },
  );
  for (const l of mod.lines) say(`  ${l.level === 'warn' ? '! ' : ''}${l.text}`);
  if (!mod.lines.length) say(mod.installed ? tr('  já na versão {0}', [after]) : tr('  não instalado (para instalar: npm run mod:install)'));
  let failed = 0;
  for (const s of steps) {
    say(`\n==> ${s.label}`);
    if (npm(s.args) !== 0) {
      failed++;
      say(tr('  ! falhou; rode à mão: npm {0}', [s.args.join(' ')]));
    }
  }

  say(tr('\nPronto. Reinicie o Habblaud para usar a versão nova: no Docker, npm run docker:up; no modo Node, pare o servidor e rode npm start.'));
  if (mod.installed) say(tr('Sessões abertas do Claude Code: /reload-plugins.'));
  if (installed.codexHomes.length) say(tr('Codex: se algum hook mudou, aprove de novo em /hooks.'));
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Fatal ? tr('[update] Parei: {0}', [err.message]) : tr('[update] Erro: {0}', [(err as Error).message ?? String(err)]));
    process.exitCode = 1;
  });
}

