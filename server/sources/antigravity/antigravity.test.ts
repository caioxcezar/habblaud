import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { detectAntigravityAccounts, discoverAntigravityDirs, isAntigravityDir } from './accounts';
import { AntigravityHistory } from './history';
import { AntigravitySource } from './source';
import {
  createAntigravityState,
  createAntigravityTerminalParser,
  extractUserRequest,
  parseAntigravityLine,
  transcriptFileOf,
} from './transcript';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'habblaud-agy-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const CONV_ID = '51f4f754-7eb6-4d38-8f25-2cf103529898';

describe('antigravity accounts', () => {
  it('descobre ~/.gemini/antigravity e ~/.gemini/antigravity-cli na ordem estável', () => {
    const home = makeTmp();
    const appDir = join(home, '.gemini', 'antigravity');
    const cliDir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(join(appDir, 'brain'), { recursive: true });
    mkdirSync(join(cliDir, 'brain'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'other'), { recursive: true });

    expect(isAntigravityDir(appDir)).toBe(true);
    expect(isAntigravityDir(join(home, '.gemini', 'other'))).toBe(false);

    const dirs = discoverAntigravityDirs({}, home);
    expect(dirs).toEqual([appDir, cliDir]);

    const accounts = detectAntigravityAccounts(dirs, { home, env: {}, taken: { shorts: ['C'], colors: ['#f08a3c'] } });
    expect(accounts.map((a) => ({ id: a.id, name: a.name, provider: a.provider, short: a.short }))).toEqual([
      { id: 'antigravity', name: 'Antigravity App', provider: 'antigravity', short: 'A' },
      { id: 'antigravity-cli', name: 'Antigravity CLI', provider: 'antigravity', short: 'G' },
    ]);
    expect(accounts[0].color).not.toBe('#f08a3c');
    expect(accounts[1].color).not.toBe(accounts[0].color);
  });

  it('respeita HABBLAUD_ANTIGRAVITY_DIRS', () => {
    const root = makeTmp();
    const custom = join(root, 'custom-agy');
    mkdirSync(custom, { recursive: true });
    expect(discoverAntigravityDirs({ HABBLAUD_ANTIGRAVITY_DIRS: `${custom},/nonexistent/path` }, root)).toEqual([custom]);
  });
});

describe('antigravity transcript & terminal parser', () => {
  it('extrai <USER_REQUEST>, desembrulha args JSON, soma tokens e converte update_steps em tarefas', () => {
    const repo = makeTmp();
    mkdirSync(join(repo, '.git'), { recursive: true });
    const file = join(repo, 'src', 'app.ts');

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-30T10:00:00Z',
        content: '<USER_REQUEST>\nAdd Antigravity support\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-30T10:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
        thinking: 'Checking the repository layout',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(file) } },
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Inspect codebase', status: 'done' },
                { title: 'Implement source', status: 'in_progress' },
                { title: 'Run tests', status: 'pending' },
              ]),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-30T10:00:03Z',
        content: 'Created At: 2026-11-30\nexport const ok = true;\n',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-30T10:00:03Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-30T10:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 200,
        cache_read_tokens: 1200,
        output_tokens: 150,
        content: 'All done!',
      }),
    ];

    expect(extractUserRequest('<USER_REQUEST>\nHello\n</USER_REQUEST>')).toBe('Hello');

    const state = createAntigravityState();
    let lastStatus: string | undefined;
    for (const l of lines) {
      const r = parseAntigravityLine(l, state);
      if (r.status) lastStatus = r.status;
    }
    expect(state.title).toBe('Add Antigravity support');
    expect(state.model).toBe('gemini-4-neon-high');
    expect(state.inferredCwd).toBe(repo);
    expect(state.stats.tokensIn).toBe(2900);
    expect(state.stats.tokensOut).toBe(350);
    expect(state.stats.toolCalls).toBe(2);
    expect(state.tasks.map((t) => [t.title, t.status])).toEqual([
      ['Inspect codebase', 'completed'],
      ['Implement source', 'in_progress'],
      ['Run tests', 'pending'],
    ]);
    expect(lastStatus).toBe('idle');

    // Terminal parser
    const parser = createAntigravityTerminalParser();
    const entries = lines.flatMap((l) => parser.push(l));
    expect(entries.map((e) => e.kind)).toEqual(['user', 'thinking', 'tool', 'tool', 'result', 'result', 'assistant']);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'Add Antigravity support' });
    expect(entries[2]).toMatchObject({ kind: 'tool', tool: 'read_file' });
    expect(entries[4]).toMatchObject({ kind: 'result', toolUseId: entries[2].id });
    expect(entries[6]).toMatchObject({ kind: 'assistant', text: 'All done!' });
  });
});

describe('AntigravitySource & AntigravityHistory', () => {
  it('acompanha conversas por transcript e eventos de hook ao vivo (working/shell/idle) e lista no histórico', async () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });

    const transcript = transcriptFileOf(agyDir, CONV_ID);
    mkdirSync(join(agyDir, 'brain', CONV_ID, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: '<USER_REQUEST>\nFix bug\n</USER_REQUEST>',
      })}\n`,
    );

    const names = new NameStore(join(root, 'names.json'));
    const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
    const office = new Office({
      names,
      version: '1.0.0',
      startedAt: Date.now(),
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
    });

    const source = new AntigravitySource({ accounts, office, dirs: [agyDir], env: {}, home: root, pollMs: 60_000 });
    source.start();

    // Hook PreInvocation traz cwd e coloca agente trabalhando na hora
    const ok1 = source.applyHookEvent('antigravity-cli', {
      hookEventName: 'PreInvocation',
      conversationId: CONV_ID,
      cwd: repo,
      transcriptPath: transcript,
      modelName: 'gemini-4-neon-high',
      lastUserInput: 'Fix bug',
    });
    expect(ok1).toBe(true);

    const agentId = `antigravity-cli:${CONV_ID}`;
    expect(office.get(agentId)?.provider).toBe('antigravity');
    expect(office.get(agentId)?.status).toBe('working');
    expect(source.transcriptPathOf(agentId)).toBe(transcript);

    // Stop com fullyIdle: false -> 'shell'; depois fullyIdle: true -> 'idle'
    expect(source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV_ID, cwd: repo, fullyIdle: false })).toBe(true);
    expect(office.get(agentId)?.status).toBe('shell');
    expect(source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV_ID, cwd: repo, fullyIdle: true })).toBe(true);
    expect(office.get(agentId)?.status).toBe('idle');

    // Histórico
    const history = new AntigravityHistory({
      accounts: () => accounts.entriesOf('antigravity'),
      openAgentOf: (acc, sid) => (acc === 'antigravity-cli' && sid === CONV_ID ? agentId : undefined),
    });
    const list = await history.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ account: 'antigravity-cli', provider: 'antigravity', sessionId: CONV_ID, open: true, agentId });

    const resolved = history.resolve('antigravity-cli', CONV_ID);
    expect('path' in resolved && resolved.path).toBe(transcript);
    expect(history.resolve('antigravity-cli', '../etc/passwd')).toMatchObject({ status: 400 });

    // Sem transcript, tanto o título quanto a atividade vêm exclusivamente do hook.
    const hookConversation = 'ab903190-6425-495f-8e70-0b8f70fc77be';
    source.applyHookEvent('antigravity-cli', {
      hookEventName: 'PreInvocation',
      conversationId: hookConversation,
      cwd: repo,
      lastUserInput: `Teste com Bearer ${'a'.repeat(100)} agora`,
    });
    expect(office.get(`antigravity-cli:${hookConversation}`)).toMatchObject({
      title: 'Teste com Bearer *** agora',
      activity: { kind: 'prompt', text: 'Teste com Bearer *** agora' },
    });

    source.stop();
  });

  it('tira do escritório a conversa sem escrita nem hook há mais de 30 min, mesmo com o transcript no disco', () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(agyDir, 'brain', CONV_ID, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      transcriptFileOf(agyDir, CONV_ID),
      `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nOi\n</USER_REQUEST>' })}\n`,
    );

    let now = Date.now();
    const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
    const office = new Office({
      names: new NameStore(join(root, 'names.json')),
      version: '1.0.0',
      startedAt: now,
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
    });
    const source = new AntigravitySource({ accounts, office, dirs: [agyDir], env: {}, home: root, pollMs: 60_000, now: () => now });
    source.applyHookEvent('antigravity', { hookEventName: 'PreInvocation', conversationId: CONV_ID, cwd: repo });
    const agentId = `antigravity:${CONV_ID}`;
    expect(office.get(agentId)?.status).toBe('working');

    now += 20 * 60_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);

    now += 20 * 60_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);
    expect(['offline', 'done', undefined]).toContain(office.get(agentId)?.status);
    source.stop();
  });
});
