// npm run update (scripts/update.ts): quando atualiza, quando para, quando retoma e o que reinstala (só o que já existe,
// com a configuração que já existe). Os instaladores rodam de verdade com um HOME temporário.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPending,
  codexHasOurHooks,
  detectInstalled,
  fetchArgs,
  FINAL_STEP_ARGS,
  parseArgs,
  planGit,
  planRun,
  readGitState,
  readPending,
  readSavedConfig,
  reinstallSteps,
  writePending,
  type GitState,
} from '../../scripts/update';
import { tempDir } from './fixtures';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const BASE: GitState = { branch: 'main', upstream: 'origin/main', dirty: false, ahead: 0, behind: 0 };
const OURS = { type: 'command', command: 'node C:/x/habblaud/mod/habblaud-codex/hook.mjs', async: true, timeout: 5 };

function home(): string {
  const t = tempDir('habblaud-update-');
  cleanups.push(t.cleanup);
  return t.dir;
}

/** Pasta do Codex com cara de Codex (o que discoverCodexDirs reconhece), com ou sem os hooks do Habblaud. */
function codexDir(h: string, name: string, withOurHooks: boolean): string {
  const d = join(h, name);
  mkdirSync(join(d, 'sessions'), { recursive: true });
  writeFileSync(join(d, 'config.toml'), '');
  if (withOurHooks) writeFileSync(join(d, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [OURS] }] } }));
  return d;
}

function write(file: string, body: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
}

/** Roda um script de scripts/ com tsx, como o npm run faria, com o HOME dado. */
function script(name: string, args: string[], h: string, env: NodeJS.ProcessEnv = {}): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, ['--import', 'tsx', resolve(__dirname, '../../scripts', name), ...args], {
      env: { ...process.env, HOME: h, USERPROFILE: h, HABBLAUD_LANG: 'pt-BR', HABBLAUD_PORT: '', HABBLAUD_CODEX_DIRS: '', CODEX_HOME: '', ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('planGit', () => {
  it('atrás do remoto e limpo: fast-forward; igual: em dia', () => {
    expect(planGit({ ...BASE, behind: 3 })).toEqual({ action: 'fast-forward', behind: 3 });
    expect(planGit(BASE)).toEqual({ action: 'up-to-date' });
  });

  it('para com alterações locais, sem remoto seguido, HEAD solto ou commits locais', () => {
    expect(planGit({ ...BASE, dirty: true, behind: 1 })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('alterações locais') });
    expect(planGit({ ...BASE, upstream: undefined })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('não segue nenhum remoto') });
    expect(planGit({ ...BASE, branch: 'HEAD' })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('HEAD solto') });
    expect(planGit({ ...BASE, ahead: 2, behind: 5 })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('2 commit(s)') });
  });
});

describe('remoto configurado da branch', () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function repo(): string {
    const cwd = home();
    git(cwd, 'init', '-b', 'main');
    git(cwd, '-c', 'user.name=Teste', '-c', 'user.email=teste@example.invalid', 'commit', '--allow-empty', '-m', 'inicial');
    return cwd;
  }

  it('busca o remoto inteiro quando o nome tem uma barra', () => {
    const source = repo();
    const cwd = repo();
    git(cwd, 'remote', 'add', 'equipe/origem', source);
    git(cwd, 'fetch', 'equipe/origem');
    git(cwd, 'branch', '--set-upstream-to=equipe/origem/main');
    const state = readGitState(cwd);
    expect(state).toMatchObject({ upstream: 'equipe/origem/main', remote: 'equipe/origem' });
    const args = fetchArgs(state);
    expect(args?.at(-1)).toBe('equipe/origem');
    expect(() => git(cwd, ...args!)).not.toThrow();
  });

  it('usa a referência local sem buscar um remoto com o nome da branch seguida', () => {
    const cwd = repo();
    git(cwd, 'switch', '-c', 'trabalho', '--track', 'main');
    git(cwd, 'switch', 'main');
    git(cwd, '-c', 'user.name=Teste', '-c', 'user.email=teste@example.invalid', 'commit', '--allow-empty', '-m', 'novo');
    git(cwd, 'switch', 'trabalho');
    const state = readGitState(cwd);
    expect(state).toMatchObject({ upstream: 'main', remote: '.', behind: 1 });
    expect(fetchArgs(state)).toBeUndefined();
    expect(planGit(state)).toEqual({ action: 'fast-forward', behind: 1 });
  });
});

describe('retomada depois de falha', () => {
  const pending = { tag: 'pre-update-20261201-090000', from: '1.2.0', startedAt: 1 };

  it('planRun: com atualização pendente, retoma mesmo já em dia (não diz "já está na versão mais nova")', () => {
    expect(planRun({ action: 'up-to-date' }, pending, false)).toEqual({ action: 'run', fastForward: false, resume: true });
    expect(planRun({ action: 'fast-forward', behind: 2 }, pending, false)).toEqual({ action: 'run', fastForward: true, resume: true });
  });

  it('planRun: sem pendência, em dia só com --force; bloqueio do git vale também na retomada', () => {
    expect(planRun({ action: 'up-to-date' }, undefined, false)).toEqual({ action: 'up-to-date' });
    expect(planRun({ action: 'up-to-date' }, undefined, true)).toEqual({ action: 'run', fastForward: false, resume: false });
    expect(planRun({ action: 'blocked', reason: 'x' }, pending, true)).toEqual({ action: 'blocked', reason: 'x' });
  });

  it('o marcador fica no .git até a etapa final terminar bem', () => {
    const d = home();
    expect(readPending(d)).toBeUndefined();
    writePending(d, pending);
    expect(readPending(d)).toEqual(pending);
    clearPending(d);
    expect(readPending(d)).toBeUndefined();
    write(join(d, 'habblaud-update.json'), '{ quebrado');
    expect(readPending(d)).toBeUndefined();
  });
});

describe('etapa final num processo novo (lógica nova do mod)', () => {
  it('o mod e os instaladores rodam por `npm run update -- --etapa-final`, depois do build', () => {
    expect(FINAL_STEP_ARGS).toEqual(['run', 'update', '--', '--etapa-final']);
    expect(parseArgs(['--etapa-final']).finalStep).toBe(true);
    expect(parseArgs([]).finalStep).toBe(false);
    // o processo principal não chama o mod: só dispara a etapa final (que carrega o código da versão nova)
    const src = readFileSync(resolve(__dirname, '../../scripts/update.ts'), 'utf8');
    const main = src.slice(src.indexOf('async function main('));
    expect(main).not.toMatch(/updateInstalledMods\(/);
    expect(main).toContain('npm(FINAL_STEP_ARGS)');
  });

  it('parseArgs: opções conhecidas e recusa das desconhecidas', () => {
    expect(parseArgs(['--dry-run', '--force', '--test'])).toEqual({ dryRun: true, force: true, test: true, help: false, finalStep: false });
    expect(() => parseArgs(['--xyz'])).toThrow('--xyz');
  });
});

describe('Codex: só as contas que já têm os hooks, com a porta e a espera configuradas', () => {
  it('codexHasOurHooks: só com um handler do Habblaud', () => {
    expect(codexHasOurHooks({ hooks: { Stop: [{ hooks: [OURS] }] } })).toBe(true);
    expect(codexHasOurHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] } })).toBe(false);
    expect(codexHasOurHooks({})).toBe(false);
  });

  it('duas contas, só uma com hooks: um passo, com --conta dela', () => {
    const h = home();
    const a = codexDir(h, '.codex', true);
    codexDir(h, '.codex-trabalho', false);
    const found = detectInstalled({}, h);
    expect(found.codexHomes).toEqual([a]);
    const steps = reinstallSteps(found);
    expect(steps.map((s) => s.args)).toEqual([['--conta', a]]);
  });

  it('a porta e a espera gravadas viram --port e --espera (5999 e 40 s continuam 5999 e 40 s)', () => {
    const h = home();
    write(join(h, '.habblaud', 'codex-hook.json'), { port: 5999, permissionTimeoutS: 40 });
    write(join(h, '.habblaud', 'antigravity-hook.json'), { port: 6001 });
    const cfg = readSavedConfig(h);
    expect(cfg).toEqual({ codexPort: 5999, codexWaitS: 40, antigravityPort: 6001 });
    const dir = join(h, '.codex');
    const steps = reinstallSteps({ codexHomes: [dir], antigravity: true, antigravityUsage: false }, cfg);
    expect(steps.map((s) => s.args)).toEqual([
      ['--conta', dir, '--port', '5999', '--espera', '40'],
      ['--port', '6001'],
    ]);
  });

  it.each(['HABBLAUD_CODEX_DIRS', 'CODEX_HOME'])('com %s, reinstala só a pasta com hooks entre duas chamadas .codex', (mode) => {
    const h = home();
    const a = codexDir(join(h, 'conta 100%'), '.codex', true);
    const b = codexDir(h, '.codex', false);
    const env = mode === 'HABBLAUD_CODEX_DIRS' ? { HABBLAUD_CODEX_DIRS: `${a},${b}` } : { CODEX_HOME: a };
    write(join(h, '.habblaud', 'codex-hook.json'), { port: 5999, permissionTimeoutS: 40 });
    const [step] = reinstallSteps(detectInstalled(env, h), readSavedConfig(h));
    const r = script('codex-install.ts', ['install', ...step.args], h, env);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(b, 'hooks.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(a, 'hooks.json'), 'utf8')).hooks.PermissionRequest).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(h, '.habblaud', 'codex-hook.json'), 'utf8'))).toMatchObject({ port: 5999, permissionTimeoutS: 40 });
  });

  it('duas .codex com hooks geram um passo por caminho; o nome sozinho é ambíguo', () => {
    const h = home();
    const a = codexDir(join(h, 'a'), '.codex', true);
    const b = codexDir(join(h, 'b'), '.codex', true);
    const env = { HABBLAUD_CODEX_DIRS: `${a},${b}` };
    expect(reinstallSteps(detectInstalled(env, h)).map((s) => s.args)).toEqual([['--conta', a], ['--conta', b]]);
    const r = script('codex-install.ts', ['install', '--conta', '.codex'], h, env);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Use --conta com o caminho absoluto');
    for (const dir of [a, b]) {
      expect(JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8')).hooks).toEqual({ Stop: [{ hooks: [OURS] }] });
    }
  });

  it.each([4, 121, 40.5])('omite a espera inválida %s e mantém a porta configurada', (permissionTimeoutS) => {
    const h = home();
    const dir = codexDir(h, '.codex', true);
    write(join(h, '.habblaud', 'codex-hook.json'), { port: 5999, permissionTimeoutS });
    const [step] = reinstallSteps(detectInstalled({}, h), readSavedConfig(h));
    expect(step.args).toEqual(['--conta', dir, '--port', '5999']);
  });

  it.each([5, 120])('aceita a espera no limite de %s s', (codexWaitS) => {
    const [step] = reinstallSteps({ codexHomes: ['dir'], antigravity: false, antigravityUsage: false }, { codexWaitS });
    expect(step.args).toEqual(['--conta', 'dir', '--espera', String(codexWaitS)]);
  });
});

describe('Antigravity: o statusline de uso é atualizado por conta própria', () => {
  const statusLine = (h: string) => ({ statusLine: { type: 'command', command: `node ${join(h, '.habblaud', 'antigravity-statusline.mjs').replace(/\\/g, '/')}`, stack_with_default: true } });

  it('só o statusline (sem hooks): --somente-uso, nunca o install completo', () => {
    expect(reinstallSteps({ codexHomes: [], antigravity: false, antigravityUsage: true })).toMatchObject([{ installer: 'antigravity', args: ['--somente-uso'] }]);
    expect(reinstallSteps({ codexHomes: [], antigravity: true, antigravityUsage: true }).map((s) => s.args)).toEqual([['--uso']]);
    expect(reinstallSteps({ codexHomes: [], antigravity: false, antigravityUsage: false })).toEqual([]);
  });

  it('de ponta a ponta: antigravity:install --somente-uso atualiza o statusline e não cria hooks.json', () => {
    const h = home();
    write(join(h, '.gemini', 'antigravity-cli', 'settings.json'), statusLine(h));
    const found = detectInstalled({}, h);
    expect(found).toMatchObject({ antigravity: false, antigravityUsage: true });
    const [step] = reinstallSteps(found);
    const r = script('antigravity-install.ts', ['install', ...step.args], h);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(h, '.gemini', 'config', 'hooks.json'))).toBe(false);
    expect(existsSync(join(h, '.habblaud', 'antigravity-hook.json'))).toBe(false);
    expect(existsSync(join(h, '.habblaud', 'antigravity-statusline.mjs'))).toBe(true);
  });

  it('detectInstalled lê os arquivos reais de um HOME', () => {
    const h = home();
    expect(detectInstalled({}, h)).toEqual({ codexHomes: [], antigravity: false, antigravityUsage: false });
    write(join(h, '.gemini', 'config', 'hooks.json'), { habblaud: { SessionStart: [{ type: 'command', command: 'node /x/hook.mjs' }] }, outro: {} });
    write(join(h, '.gemini', 'antigravity-cli', 'settings.json'), statusLine(h));
    expect(detectInstalled({}, h)).toMatchObject({ antigravity: true, antigravityUsage: true });
  });
});
