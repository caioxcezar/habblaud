import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { detectAntigravityAccounts, discoverAntigravityDirs, isAntigravityDir } from './accounts';
import { AntigravityHistory } from './history';
import { AntigravitySource, WORKING_QUIET_MS } from './source';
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

function makeOffice(root: string, startedAt = Date.now()): { accounts: AccountsService; office: Office } {
  const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
  const office = new Office({
    names: new NameStore(join(root, 'names.json')),
    version: '1.0.0',
    startedAt,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
  });
  return { accounts, office };
}

function writeTranscript(agyDir: string, id: string, steps: object[]): string {
  const transcript = transcriptFileOf(agyDir, id);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${steps.map((step) => JSON.stringify(step)).join('\n')}\n`);
  return transcript;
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

  it('descarta resultados que chegam antes de qualquer chamada vista', () => {
    const parser = createAntigravityTerminalParser();
    const orphan = JSON.stringify({ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-30T10:00:00Z', content: 'nada ainda' });
    expect(parser.push(orphan)).toEqual([]);
  });

  it('limpa a fila entre planejamentos e não associa resultado antigo à nova chamada', () => {
    const parser = createAntigravityTerminalParser();
    // Resposta A: duas chamadas.
    const respA = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-30T10:00:02Z',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: JSON.stringify('echo a') } },
        { name: 'read_file', args: { Path: '/repo/app.ts' } },
      ],
    });
    // Só chega o resultado da primeira chamada de A; o segundo fica órfão.
    const resA1 = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-30T10:00:03Z', content: 'r1' });

    // Resposta B: uma chamada nova.
    const respB = JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-30T10:00:05Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('echo b') } }],
    });
    const resB1 = JSON.stringify({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-30T10:00:06Z', content: 'r2' });

    const entries = [
      ...parser.push(respA),
      ...parser.push(resA1),
      ...parser.push(respB),
      ...parser.push(resB1),
    ];
    // O órfão da resposta A não vira entrada e não é consumido pelo resultado de B.
    expect(entries.map((e) => e.kind)).toEqual(['tool', 'tool', 'result', 'tool', 'result']);
    expect(entries[2]).toMatchObject({ kind: 'result', text: 'r1', toolUseId: entries[0].id });
    expect(entries[4]).toMatchObject({ kind: 'result', text: 'r2', toolUseId: entries[3].id });
  });

  it('mantém a associação correta em muitas respostas mesmo com resultados faltando', () => {
    const parser = createAntigravityTerminalParser();
    const lines: string[] = [];
    for (let i = 0; i < 12; i++) {
      // Duas chamadas por resposta.
      lines.push(JSON.stringify({
        step_index: i * 2 + 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: `2026-11-30T10:00:${String(i).padStart(2, '0')}Z`,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: JSON.stringify(`echo ${i}a`) } },
          { name: 'read_file', args: { Path: `/repo/f${i}.ts` } },
        ],
      }));
      // Só chega o resultado da primeira chamada; a segunda fica órfã.
      lines.push(JSON.stringify({ step_index: i * 2 + 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: `2026-11-30T10:00:${String(i).padStart(2, '0')}Z`, content: `r${i}` }));
    }
    const entries = lines.flatMap((l) => parser.push(l));
    // Por resposta: tool, tool, result. Nunca há "result" órfão nem entrada extra.
    expect(entries.map((e) => e.kind)).toEqual(Array.from({ length: 12 }, () => ['tool', 'tool', 'result']).flat());
    // Cada resultado volta para a primeira chamada da sua resposta (s<i*2+1>:tc0).
    const results = entries.filter((e) => e.kind === 'result');
    for (let i = 0; i < 12; i++) {
      expect(results[i]).toMatchObject({ text: `r${i}`, toolUseId: `s${i * 2 + 1}:tc0` });
    }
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

    const { accounts, office } = makeOffice(root);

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

  it('mantém a espera pelo segundo plano após o limite de inatividade se não chegar outro Stop', () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity');
    const repo = join(root, 'repo');
    mkdirSync(join(agyDir, 'brain'), { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });
    let now = Date.now();
    const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
    const office = new Office({
      names: new NameStore(join(root, 'names.json')),
      version: '1.0.0',
      startedAt: now,
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
      now: () => now,
    });
    const source = new AntigravitySource({ accounts, office, dirs: [agyDir], env: {}, home: root, pollMs: 60_000, now: () => now });
    const agentId = `antigravity:${CONV_ID}`;
    source.applyHookEvent('antigravity', { hookEventName: 'PreInvocation', conversationId: CONV_ID, cwd: repo });
    expect(office.get(agentId)?.status).toBe('working');
    office.commit();

    now += 60_000;
    const stoppedAt = now;
    source.applyHookEvent('antigravity', { hookEventName: 'Stop', conversationId: CONV_ID, cwd: repo, fullyIdle: false });
    expect(office.get(agentId)).toMatchObject({ status: 'shell', statusSince: stoppedAt });

    now += WORKING_QUIET_MS + 60_000;
    source.poll();
    expect(office.get(agentId)).toMatchObject({ status: 'shell', statusSince: stoppedAt });
    expect(office.commit().notices.map((notice) => notice.level)).toEqual(['info']);
    source.stop();
  });

  it('tira do escritório a conversa sem escrita nem hook há mais de 30 min, mesmo com o transcript no disco', () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeTranscript(agyDir, CONV_ID, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nOi\n</USER_REQUEST>' },
    ]);

    let now = Date.now();
    const { accounts, office } = makeOffice(root, now);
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

  it('tira do escritório ~5 min após o boot a conversa descoberta pelo disco com transcript de 25 min atrás (não 30 min depois)', () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const repoFile = join(repo, 'src', 'index.ts');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(repoFile, 'console.log("oi");\n');

    // O transcript foi escrito 25 min antes do boot; por isso a conversa já estava fechada.
    const boot = Date.now();
    const lastWrite = new Date(boot - 25 * 60_000);
    // O pedido e a chamada de ferramenta permitem descobrir a conversa e o workspace pelo disco.
    const transcript = writeTranscript(agyDir, CONV_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(lastWrite.getTime() - 60_000).toISOString(),
        content: '<USER_REQUEST>\nOi\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: lastWrite.toISOString(),
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(repoFile) } }],
      },
    ]);

    utimesSync(transcript, lastWrite, lastWrite);

    let now = boot;
    const { accounts, office } = makeOffice(root, now);
    const source = new AntigravitySource({ accounts, office, dirs: [agyDir], env: {}, home: root, pollMs: 60_000, now: () => now });

    // Boot: a conversa é descoberta pelo disco. Com a correção, lastSeenAt = mtime (25 min atrás), não o boot.
    source.poll(true);
    expect(source.sources()[0].sessions).toBe(1);

    // 4 min após o boot: ainda no escritório (25 + 4 = 29 min < 30 min).
    now += 4 * 60_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);

    // 6 min após o boot: expirou (25 + 6 = 31 min > 30 min).
    now += 2 * 60_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);
    expect(office.get(`antigravity:${CONV_ID}`)?.status).toBe('offline');
    source.stop();
  });

  it('soma tokens e chamadas do transcript inteiro em sessões maiores que tailBytes sem gerar atividades do prefixo', async () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const repoFile = join(repo, 'src', 'index.ts');

    const now = Date.now();
    const t0 = new Date(now - 120_000).toISOString();
    const t1 = new Date(now - 110_000).toISOString();
    const t2 = new Date(now - 100_000).toISOString();
    const t3 = new Date(now - 5_000).toISOString();

    const initialSteps = [
      // Prefixo (fora da janela tailBytes)
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: t0,
        content: '<USER_REQUEST>\nSessão longa de teste\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t1,
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
        thinking: 'Pensamento antigo no prefixo',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(repoFile) } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Researcher', Prompt: 'Check' } },
          {
            name: 'update_steps',
            args: { steps: JSON.stringify([{ title: 'Passo inicial', status: 'done' }]) },
          },
        ],
      },
      // Resultado GENERIC grande para empurrar os passos 0 e 1 para fora da janela tailBytes
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: t2,
        content: 'x'.repeat(2_000),
      },
      // Janela final (dentro de tailBytes)
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t3,
        model: 'gemini-4-neon-high',
        input_tokens: 300,
        cache_read_tokens: 700,
        output_tokens: 150,
        content: 'Resposta final',
      },
    ];
    const transcript = writeTranscript(agyDir, CONV_ID, initialSteps);

    const { accounts, office } = makeOffice(root, now);

    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      env: {},
      home: root,
      pollMs: 60_000,
      tailBytes: 512,
      now: () => now,
    });
    source.start();

    const agentId = `antigravity:${CONV_ID}`;
    // Antes do prefixo, o cwd só existia no passo 1 (no prefixo); após idle(), entra com os totais completos.
    await source.idle();

    const agent = office.get(agentId);
    expect(agent).toBeDefined();
    expect(agent?.title).toBe('Sessão longa de teste');
    expect(agent?.model).toBe('gemini-4-neon-high');
    expect(agent?.tasks).toHaveLength(1);
    expect(agent?.tasks[0].title).toBe('Passo inicial');
    expect(agent?.stats).toEqual({
      tokensIn: 1000 + 500 + 300 + 700,
      tokensOut: 200 + 150,
      toolCalls: 3,
      subagents: 1,
    });
    // O prefixo não gera atividades no escritório.
    const detail = office.detail(agentId);
    expect(detail?.history.some((a) => a.detail?.includes('Pensamento antigo'))).toBe(false);

    // Linhas novas depois da carga somam normalmente sem duplicar.
    appendFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        input_tokens: 50,
        cache_read_tokens: 50,
        output_tokens: 25,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"' } }],
      })}\n`,
    );
    source.poll();
    expect(office.get(agentId)?.stats).toEqual({
      tokensIn: 2600,
      tokensOut: 375,
      toolCalls: 4,
      subagents: 1,
    });
    expect(office.get(agentId)?.status).toBe('working');

    // finishTurn lê o fim do transcript e tira de 'working' imediatamente (sem esperar WORKING_QUIET_MS).
    source.finishTurn(CONV_ID);
    expect(office.get(agentId)?.status).toBe('idle');

    source.stop();
  });

  it('closedConversation aceita conversa segurada pelo Habblaud mesmo sem travas legíveis (/proc/locks ausente)', () => {
    const root = makeTmp();
    const agyDir = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const now = 1_776_850_000_000;
    const transcript = transcriptFileOf(agyDir, CONV_ID);
    mkdirSync(join(agyDir, 'brain', CONV_ID, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: 'Oi',
      })}\n`,
    );

    const { accounts, office } = makeOffice(root, now);

    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      env: {},
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => null,
      held: () => [{ id: CONV_ID, cwd: repo }],
    });
    source.start();

    const agentId = `antigravity-cli:${CONV_ID}`;
    expect(source.closedConversation(agentId, () => false)).toEqual({ conversationId: CONV_ID, cwd: repo });

    source.stop();
  });
});
