// Histórico do terminal do Antigravity (HistoryProvider 'antigravity', ver sources/source.ts): lista conversas
// recentes em `<dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` modificadas nos últimos 7 dias,
// com cache por (mtimeMs, size), e resolve sessões para GET /api/sessions/:conta/:sessionId/terminal.
import { statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RecentSession } from '../../../shared/types';
import { HISTORY_LIMIT, HISTORY_MAX_AGE_MS, isTestSession } from '../history';
import type { HistoryProvider, HistoryResolveResult } from '../source';
import { encodeCwd } from '../watcher';
import {
  BRAIN_DIR,
  createAntigravityState,
  createAntigravityTerminalParser,
  isConversationId,
  parseAntigravityLine,
  transcriptFileOf,
} from './transcript';
import { tr } from '../../../shared/i18n';

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 32 * 1024;

export interface AntigravityHistoryAccount {
  id: string;
  dir: string;
}

export interface AntigravityHistoryOptions {
  accounts: () => readonly AntigravityHistoryAccount[];
  openAgentOf: (account: string, sessionId: string) => string | undefined;
  now?: () => number;
  maxAgeMs?: number;
  limit?: number;
}

interface Summary {
  project?: string;
  title?: string;
  firstAt?: number;
  lastAt?: number;
}

async function readSlice(path: string, start: number, len: number): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function summarizeTranscript(path: string, size: number): Promise<Summary> {
  const state = createAntigravityState();
  const head = await readSlice(path, 0, Math.min(size, HEAD_BYTES));
  const headLines = head.split('\n');
  if (size > HEAD_BYTES) headLines.pop();
  for (const line of headLines) parseAntigravityLine(line, state);

  if (size > HEAD_BYTES) {
    const tailStart = Math.max(HEAD_BYTES, size - TAIL_BYTES);
    const tail = await readSlice(path, tailStart, size - tailStart);
    const tailLines = tail.split('\n');
    tailLines.shift();
    for (const line of tailLines) parseAntigravityLine(line, state);
  }
  return {
    project: state.inferredCwd,
    title: state.title,
    firstAt: state.firstAt,
    lastAt: state.lastAt,
  };
}

export class AntigravityHistory implements HistoryProvider {
  readonly provider = 'antigravity' as const;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly limit: number;
  private readonly cache = new Map<string, { mtimeMs: number; size: number; summary: Summary }>();

  constructor(private readonly opts: AntigravityHistoryOptions) {
    this.now = opts.now ?? Date.now;
    this.maxAgeMs = opts.maxAgeMs ?? HISTORY_MAX_AGE_MS;
    this.limit = opts.limit ?? HISTORY_LIMIT;
  }

  hasAccount(account: string): boolean {
    return this.opts.accounts().some((a) => a.id === account);
  }

  async list(): Promise<RecentSession[]> {
    const cutoff = this.now() - this.maxAgeMs;
    const candidates: Array<{ account: string; sessionId: string; path: string; mtimeMs: number; size: number }> = [];

    for (const acc of this.opts.accounts()) {
      const brainDir = join(acc.dir, BRAIN_DIR);
      let entries;
      try {
        entries = await readdir(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || !isConversationId(ent.name)) continue;
        const file = transcriptFileOf(acc.dir, ent.name);
        try {
          const st = await stat(file);
          if (!st.isFile() || st.mtimeMs < cutoff) continue;
          candidates.push({ account: acc.id, sessionId: ent.name, path: file, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          continue;
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = new Set<string>();
    const sessions: RecentSession[] = [];

    for (const c of candidates) {
      if (sessions.length >= this.limit) break;
      keep.add(c.path);
      let cached = this.cache.get(c.path);
      if (!cached || cached.mtimeMs !== c.mtimeMs || cached.size !== c.size) {
        try {
          const summary = await summarizeTranscript(c.path, c.size);
          cached = { mtimeMs: c.mtimeMs, size: c.size, summary };
          this.cache.set(c.path, cached);
        } catch {
          continue;
        }
      }
      const s = cached.summary;
      const agentId = this.opts.openAgentOf(c.account, c.sessionId);
      const entry: RecentSession = {
        account: c.account,
        provider: 'antigravity',
        sessionId: c.sessionId,
        project: s.project,
        projectDir: s.project ? encodeCwd(s.project) : c.sessionId,
        title: s.title,
        firstAt: s.firstAt,
        lastAt: s.lastAt ?? c.mtimeMs,
        size: c.size,
        open: agentId !== undefined,
        ...(agentId ? { agentId } : {}),
      };
      if (isTestSession(entry)) continue;
      sessions.push(entry);
    }
    for (const path of this.cache.keys()) if (!keep.has(path)) this.cache.delete(path);

    return sessions.sort((a, b) => b.lastAt - a.lastAt).slice(0, this.limit);
  }

  resolve(account: string, sessionId: string): HistoryResolveResult {
    if (!isConversationId(sessionId)) return { status: 400, error: tr('id de sessão inválido') };
    const acc = this.opts.accounts().find((a) => a.id === account);
    if (!acc) return { status: 404, error: tr('conta desconhecida') };
    const path = transcriptFileOf(acc.dir, sessionId);
    try {
      if (!statSync(path).isFile()) return { status: 404, error: tr('sessão não encontrada') };
    } catch {
      return { status: 404, error: tr('sessão não encontrada') };
    }
    return { path, createParser: createAntigravityTerminalParser };
  }
}
