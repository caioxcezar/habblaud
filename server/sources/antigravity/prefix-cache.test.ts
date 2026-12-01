// Cache do começo dos transcripts grandes do Antigravity: um segundo start() não relê o arquivo, um arquivo que cresceu
// só tem o trecho novo lido, um arquivo trocado é lido de novo do zero e o teto de bytes é respeitado.
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { loadPrefixCache, prunePrefixCache } from './prefix-cache';
import { AntigravitySource } from './source';
import { createAntigravityState, scanAntigravityPrefix, transcriptFileOf } from './transcript';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'habblaud-agyprefix-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const CONV_ID = '51f4f754-7eb6-4d38-8f25-2cf103529898';
const AGENT = `antigravity:${CONV_ID}`;

function planner(step: number, at: number, tokensIn: number, tokensOut: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(at).toISOString(), model: 'gemini-4-neon-high', input_tokens: tokensIn, output_tokens: tokensOut, ...extra });
}
function filler(step: number, at: number): string {
  return JSON.stringify({ step_index: step, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date(at).toISOString(), content: 'x'.repeat(2_000) });
}

/** Pasta do Antigravity com um transcript cujo começo (passos 0–2) fica fora da janela de 512 bytes. */
function setup() {
  const root = makeTmp();
  const agyDir = join(root, '.gemini', 'antigravity');
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const transcript = transcriptFileOf(agyDir, CONV_ID);
  mkdirSync(join(agyDir, 'brain', CONV_ID, '.system_generated', 'logs'), { recursive: true });
  const now = Date.now();
  const write = (title: string) =>
    writeFileSync(
      transcript,
      `${[
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(now - 120_000).toISOString(), content: `<USER_REQUEST>\n${title}\n</USER_REQUEST>` }),
        planner(1, now - 110_000, 1000, 200, { tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(repo, 'src', 'a.ts')) } }] }),
        filler(2, now - 100_000),
        planner(3, now - 5_000, 300, 150, { tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(repo, 'src', 'b.ts')) } }] }),
      ].join('\n')}\n`,
    );
  write('Sessão longa');
  return { root, agyDir, transcript, now, write, cacheDir: join(root, 'data', 'antigravity-prefix') };
}

/** Um servidor que sobe, lê e para; devolve os totais e os trechos do começo que leu. */
async function boot(s: ReturnType<typeof setup>, extra: { maxPrefixBytes?: number } = {}) {
  const scans: Array<[number, number]> = [];
  const accounts = new AccountsService({ dirs: [], home: s.root, env: {}, onChange: () => {} });
  const office = new Office({
    names: new NameStore(join(s.root, 'names.json')),
    version: '1.0.0',
    startedAt: s.now,
    accounts: (st) => accounts.list(st),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
  });
  const source = new AntigravitySource({
    accounts,
    office,
    dirs: [s.agyDir],
    env: {},
    home: s.root,
    pollMs: 60_000,
    tailBytes: 512,
    now: () => s.now,
    prefixCacheDir: s.cacheDir,
    scanPrefix: (path, end, skip, start = 0) => {
      scans.push([start, end]);
      return scanAntigravityPrefix(path, end, skip, start);
    },
    ...extra,
  });
  source.start();
  await source.idle();
  const agent = office.get(AGENT);
  source.stop();
  return { scans, agent };
}

describe('Antigravity: cache do começo dos transcripts grandes', () => {
  it('o segundo start() não relê o começo: os totais, o título e o modelo vêm do cache', async () => {
    const s = setup();
    const first = await boot(s);
    expect(first.scans).toHaveLength(1);
    expect(first.scans[0]![0]).toBe(0);
    expect(first.agent?.stats).toEqual({ tokensIn: 1300, tokensOut: 350, toolCalls: 2, subagents: 0 });

    const second = await boot(s);
    expect(second.scans).toEqual([]);
    expect(second.agent?.stats).toEqual({ tokensIn: 1300, tokensOut: 350, toolCalls: 2, subagents: 0 });
    expect(second.agent?.title).toBe('Sessão longa');
    expect(second.agent?.model).toBe('gemini-4-neon-high');
  });

  it('arquivo que cresceu: lê só o trecho entre o cache e a janela nova, sem contar nada duas vezes', async () => {
    const s = setup();
    const first = await boot(s);
    const cachedEnd = first.scans[0]![1];
    appendFileSync(s.transcript, `${filler(4, s.now - 4_000)}\n${planner(5, s.now - 1_000, 50, 25)}\n`);

    const second = await boot(s);
    expect(second.scans).toHaveLength(1);
    expect(second.scans[0]![0]).toBe(cachedEnd);
    expect(second.agent?.stats).toEqual({ tokensIn: 1350, tokensOut: 375, toolCalls: 2, subagents: 0 });
  });

  it('arquivo trocado (outro começo): o cache não vale e o começo é lido de novo do zero', async () => {
    const s = setup();
    await boot(s);
    s.write('Outra conversa no mesmo caminho');

    const second = await boot(s);
    expect(second.scans).toHaveLength(1);
    expect(second.scans[0]![0]).toBe(0);
    expect(second.agent?.title).toBe('Outra conversa no mesmo caminho');
    expect(second.agent?.stats).toEqual({ tokensIn: 1300, tokensOut: 350, toolCalls: 2, subagents: 0 });
  });

  it('cache corrompido: ignora, lê do zero e grava de novo', async () => {
    const s = setup();
    await boot(s);
    for (const f of readdirSync(s.cacheDir)) writeFileSync(join(s.cacheDir, f), '{oops');

    const second = await boot(s);
    expect(second.scans).toEqual([[0, second.scans[0]![1]]]);
    const third = await boot(s);
    expect(third.scans).toEqual([]);
  });

  it('teto: um começo maior que maxPrefixBytes não é lido, e os totais ficam só com o fim do arquivo', async () => {
    const s = setup();
    const r = await boot(s, { maxPrefixBytes: 100 });
    expect(r.scans).toEqual([]);
    expect(r.agent?.stats).toEqual({ tokensIn: 300, tokensOut: 150, toolCalls: 1, subagents: 0 });
  });

  it('sem pasta de cache: lê o começo a cada abertura, como antes', async () => {
    const s = setup();
    const noCache = { ...s, cacheDir: undefined as unknown as string };
    const a = await boot(noCache);
    const b = await boot(noCache);
    expect(a.scans).toHaveLength(1);
    expect(b.scans).toHaveLength(1);
  });

  it('loadPrefixCache recusa um cache que passa do tamanho do arquivo; a limpeza tira entradas velhas', async () => {
    const s = setup();
    await boot(s);
    expect(loadPrefixCache(s.cacheDir, s.transcript, { ino: 0, birthtimeMs: 0, size: 1 })).toBeUndefined();
    expect(prunePrefixCache(s.cacheDir, Date.now() + 31 * 24 * 3_600_000)).toBe(1);
    expect(readdirSync(s.cacheDir)).toEqual([]);
    expect(createAntigravityState().stats.tokensIn).toBe(0);
  });
});
