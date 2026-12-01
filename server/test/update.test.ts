// npm run update (scripts/update.ts): quando atualiza, quando para, e o que reinstala.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexHasOurHooks, detectInstalled, parseArgs, planGit, reinstallSteps, type GitState } from '../../scripts/update';
import { tempDir } from './fixtures';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const BASE: GitState = { branch: 'main', upstream: 'origin/main', dirty: false, ahead: 0, behind: 0 };

describe('planGit', () => {
  it('atrás do remoto e limpo: fast-forward', () => {
    expect(planGit({ ...BASE, behind: 3 })).toEqual({ action: 'fast-forward', behind: 3 });
  });

  it('igual ao remoto: já está na versão mais nova', () => {
    expect(planGit(BASE)).toEqual({ action: 'up-to-date' });
  });

  it('para com alterações locais, sem remoto seguido, HEAD solto ou commits locais', () => {
    expect(planGit({ ...BASE, dirty: true, behind: 1 })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('alterações locais') });
    expect(planGit({ ...BASE, upstream: undefined })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('não segue nenhum remoto') });
    expect(planGit({ ...BASE, branch: 'HEAD' })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('HEAD solto') });
    expect(planGit({ ...BASE, ahead: 2, behind: 5 })).toMatchObject({ action: 'blocked', reason: expect.stringContaining('2 commit(s)') });
  });
});

describe('parseArgs', () => {
  it('lê as opções e recusa as desconhecidas', () => {
    expect(parseArgs(['--dry-run', '--force', '--test'])).toEqual({ dryRun: true, force: true, test: true, help: false });
    expect(parseArgs([])).toEqual({ dryRun: false, force: false, test: false, help: false });
    expect(() => parseArgs(['--xyz'])).toThrow('--xyz');
  });
});

describe('o que reinstalar', () => {
  const ours = { type: 'command', command: 'node C:/x/habblaud/mod/habblaud-codex/hook.mjs', async: true, timeout: 5 };

  it('codexHasOurHooks: só com um handler do Habblaud', () => {
    expect(codexHasOurHooks({ hooks: { Stop: [{ hooks: [ours] }] } })).toBe(true);
    expect(codexHasOurHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] } })).toBe(false);
    expect(codexHasOurHooks({})).toBe(false);
  });

  it('reinstallSteps: nada instalado, nada a fazer; com o uso do Antigravity, passa --uso', () => {
    expect(reinstallSteps({ codexHomes: [], antigravity: false, antigravityUsage: false })).toEqual([]);
    expect(reinstallSteps({ codexHomes: ['/h/.codex'], antigravity: true, antigravityUsage: false }).map((s) => s.args)).toEqual([
      ['run', 'codex:install'],
      ['run', 'antigravity:install'],
    ]);
    expect(reinstallSteps({ codexHomes: [], antigravity: true, antigravityUsage: true }).map((s) => s.args)).toEqual([['run', 'antigravity:install', '--', '--uso']]);
  });

  it('detectInstalled lê os arquivos reais de um HOME', () => {
    const t = tempDir('habblaud-update-');
    cleanups.push(t.cleanup);
    const home = t.dir;
    expect(detectInstalled({}, home)).toEqual({ codexHomes: [], antigravity: false, antigravityUsage: false });

    const codex = join(home, '.codex');
    mkdirSync(join(codex, 'sessions'), { recursive: true });
    writeFileSync(join(codex, 'config.toml'), '');
    writeFileSync(join(codex, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [ours] }] } }));
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'config', 'hooks.json'), JSON.stringify({ habblaud: { SessionStart: [{ type: 'command', command: 'node /x/hook.mjs' }] }, outro: {} }));
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'node /h/.habblaud/antigravity-statusline.mjs' } }));

    const found = detectInstalled({}, home);
    expect(found.antigravity).toBe(true);
    expect(found.antigravityUsage).toBe(true);
    expect(found.codexHomes).toEqual([codex]);
  });
});
