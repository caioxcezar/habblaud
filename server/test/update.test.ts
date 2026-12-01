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
  FINAL_STEP_ARGS,
  parseArgs,
  planGit,
  planRun,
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
function script(name: string, args: string[], h: string): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, ['--import', 'tsx', resolve(__dirname, '../../scripts', name), ...args], {
      env: { ...process.env, HOME: h, USERPROFILE: h, HABBLAUD_LANG: 'pt-BR', HABBLAUD_PORT: '' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

/** Os argumentos depois do `--` de um passo do npm run. */
const tail = (args: string[]) => args.slice(args.indexOf('--') + 1);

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
    codexDir(h, '.codex', true);
    codexDir(h, '.codex-trabalho', false);
    const found = detectInstalled({}, h);
    expect(found.codexHomes.map((c) => c.id)).toEqual(['.codex']);
    const steps = reinstallSteps(found);
    expect(steps.map((s) => tail(s.args))).toEqual([['--conta', '.codex']]);
  });

  it('a porta e a espera gravadas viram --port e --espera (5999 e 40 s continuam 5999 e 40 s)', () => {
    const h = home();
    write(join(h, '.habblaud', 'codex-hook.json'), { port: 5999, permissionTimeoutS: 40 });
    write(join(h, '.habblaud', 'antigravity-hook.json'), { port: 6001 });
    const cfg = readSavedConfig(h);
    expect(cfg).toEqual({ codexPort: 5999, codexWaitS: 40, antigravityPort: 6001 });
    const steps = reinstallSteps({ codexHomes: [{ dir: join(h, '.codex'), id: '.codex' }], antigravity: true, antigravityUsage: false }, cfg);
    expect(steps.map((s) => tail(s.args))).toEqual([
      ['--conta', '.codex', '--port', '5999', '--espera', '40'],
      ['--port', '6001'],
    ]);
  });

  it('de ponta a ponta: codex:install com os argumentos do atualizador mexe só na conta certa e mantém 5999/40', () => {
    const h = home();
    const a = codexDir(h, '.codex', true);
    const b = codexDir(h, '.codex-trabalho', false);
    write(join(h, '.habblaud', 'codex-hook.json'), { port: 5999, permissionTimeoutS: 40 });
    const [step] = reinstallSteps(detectInstalled({}, h), readSavedConfig(h));
    const r = script('codex-install.ts', ['install', ...tail(step.args)], h);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(b, 'hooks.json'))).toBe(false);
    expect(codexHasOurHooks(JSON.parse(readFileSync(join(a, 'hooks.json'), 'utf8')))).toBe(true);
    expect(JSON.parse(readFileSync(join(h, '.habblaud', 'codex-hook.json'), 'utf8'))).toMatchObject({ port: 5999, permissionTimeoutS: 40 });
  });
});

describe('Antigravity: o statusline de uso é atualizado por conta própria', () => {
  const statusLine = (h: string) => ({ statusLine: { type: 'command', command: `node ${join(h, '.habblaud', 'antigravity-statusline.mjs').replace(/\\/g, '/')}`, stack_with_default: true } });

  it('só o statusline (sem hooks): --somente-uso, nunca o install completo', () => {
    expect(reinstallSteps({ codexHomes: [], antigravity: false, antigravityUsage: true }).map((s) => s.args)).toEqual([['run', 'antigravity:install', '--', '--somente-uso']]);
    expect(reinstallSteps({ codexHomes: [], antigravity: true, antigravityUsage: true }).map((s) => tail(s.args))).toEqual([['--uso']]);
    expect(reinstallSteps({ codexHomes: [], antigravity: false, antigravityUsage: false })).toEqual([]);
  });

  it('de ponta a ponta: antigravity:install --somente-uso atualiza o statusline e não cria hooks.json', () => {
    const h = home();
    write(join(h, '.gemini', 'antigravity-cli', 'settings.json'), statusLine(h));
    const found = detectInstalled({}, h);
    expect(found).toMatchObject({ antigravity: false, antigravityUsage: true });
    const [step] = reinstallSteps(found);
    const r = script('antigravity-install.ts', ['install', ...tail(step.args)], h);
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
