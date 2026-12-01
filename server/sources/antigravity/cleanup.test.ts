// Ajustes da issue #6: conta do hook achada também por caminhos com `\` (Windows), relógio injetável no parser do
// transcript, rota de eventos em server/antigravity/http.ts e o hook sem PreToolUse.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { ANTIGRAVITY_SPEC } from '../../antigravity/http';
import { parseProviderEvent } from '../../hooks/events';
import { rec, str } from '../../json';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { AntigravitySource, isInsideDir } from './source';
import { createAntigravityState, parseAntigravityLine } from './transcript';

const { OBSERVED } = (await import(pathToFileURL(resolve(__dirname, '../../../mod/habblaud-antigravity/hook.mjs')).href)) as { OBSERVED: Set<string> };

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const CONV_ID = '51f4f754-7eb6-4d38-8f25-2cf103529898';

describe('isInsideDir', () => {
  it('aceita / e \\ dos dois lados e não confunde pastas com o mesmo começo', () => {
    expect(isInsideDir('C:\\Users\\ana\\.gemini\\antigravity-cli\\brain\\x\\t.jsonl', 'C:\\Users\\ana\\.gemini\\antigravity-cli')).toBe(true);
    expect(isInsideDir('C:/Users/ana/.gemini/antigravity-cli/brain/x', 'C:\\Users\\ana\\.gemini\\antigravity-cli\\')).toBe(true);
    expect(isInsideDir('c:\\users\\ana\\.gemini\\antigravity\\brain', 'C:\\Users\\ana\\.gemini\\antigravity')).toBe(true);
    expect(isInsideDir('/home/ana/.gemini/antigravity-cli/brain/x', '/home/ana/.gemini/antigravity')).toBe(false);
    expect(isInsideDir('/home/ana/.gemini/antigravity', '/home/ana/.gemini/antigravity')).toBe(false);
    expect(isInsideDir('/qualquer', '')).toBe(false);
  });
});

describe('AntigravitySource: conta do hook pelo transcriptPath', () => {
  it('com App e CLI e sem `account`, um transcriptPath com \\ (Windows) acha a conta certa', () => {
    const root = mkdtempSync(join(tmpdir(), 'habblaud-agy6-'));
    tmpDirs.push(root);
    const app = join(root, '.gemini', 'antigravity');
    const cli = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(join(app, 'brain'), { recursive: true });
    mkdirSync(join(cli, 'brain'), { recursive: true });
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
    const office = new Office({
      names: new NameStore(join(root, 'names.json')),
      version: '1.0.0',
      startedAt: Date.now(),
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
    });
    const source = new AntigravitySource({ accounts, office, dirs: [app, cli], env: {}, home: root, pollMs: 60_000 });
    source.start();
    // como o hook do Windows manda: separadores \ (aqui, o caminho real convertido)
    const transcriptPath = join(cli, 'brain', CONV_ID, '.system_generated', 'logs', 'transcript.jsonl').replace(/\//g, '\\');
    const ok = source.applyHookEvent(undefined, { hookEventName: 'PreInvocation', conversationId: CONV_ID, cwd: repo, transcriptPath, lastUserInput: 'Oi' });
    expect(ok).toBe(true);
    expect(office.get(`antigravity-cli:${CONV_ID}`)?.provider).toBe('antigravity');
    expect(office.get(`antigravity:${CONV_ID}`)).toBeUndefined();
    source.stop();
  });
});

describe('parseAntigravityLine: relógio injetável', () => {
  it('linha sem created_at (e sem hora anterior) usa o relógio passado, não Date.now()', () => {
    const state = createAntigravityState();
    const at = Date.parse('2026-01-02T03:04:05Z');
    const line = JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nOi\n</USER_REQUEST>' });
    const r = parseAntigravityLine(line, state, () => at);
    expect(r.activities.length).toBeGreaterThan(0);
    expect(r.activities.every((a) => a.at === at)).toBe(true);
  });
});

describe('rota e hook do Antigravity', () => {
  it('ANTIGRAVITY_SPEC lê o corpo que o hook manda ({account, antigravityHome, event})', () => {
    const body = parseProviderEvent({ account: 'antigravity-cli', antigravityHome: '/h/.gemini/antigravity-cli', event: { hookEventName: 'Stop', conversationId: CONV_ID } }, ANTIGRAVITY_SPEC);
    expect(body).toMatchObject({ account: 'antigravity-cli', homeDir: '/h/.gemini/antigravity-cli', event: { hookEventName: 'Stop' } });
  });

  it('o hook só repassa os eventos que o instalador registra (sem PreToolUse)', () => {
    expect([...OBSERVED].sort()).toEqual(['PostInvocation', 'PostToolUse', 'PreInvocation', 'SessionStart', 'Stop']);
  });

  it('rec e str de server/json.ts', () => {
    expect(rec({ a: 1 })).toEqual({ a: 1 });
    expect(rec([1])).toBeUndefined();
    expect(rec(null)).toBeUndefined();
    expect(str('  x  ')).toBe('x');
    expect(str('   ')).toBeUndefined();
    expect(str(3)).toBeUndefined();
  });
});
