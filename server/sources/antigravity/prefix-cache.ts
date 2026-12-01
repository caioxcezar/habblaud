// Cache do começo dos transcripts grandes do Antigravity (o trecho antes da janela lida do fim). Sem ele, cada início do
// servidor relia, do byte 0, cada sessão longa acompanhada. Com ele, ao reabrir só se lê o que ficou entre o cache e a
// janela atual.
//
// Um JSON pequeno por transcript em <dataDir>/antigravity-prefix/<sha1 do caminho>.json, com só números e metadados
// (totais, título, modelo, pasta, tarefas, início e os ids de passos já somados) — nada do conteúdo da conversa. Vale
// só para o mesmo arquivo: mesmo inode, mesma data de criação, o mesmo começo (sha1 dos primeiros bytes) e tamanho
// que ainda cobre o trecho guardado. Qualquer diferença descarta o cache e o começo é lido de novo.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import type { TaskItem } from '../../../shared/types';
import { createAntigravityState, type AntigravityState } from './transcript';

const VERSION = 1;
/** Bytes do começo do arquivo que identificam o transcript (um arquivo reescrito no lugar muda aqui). */
const HEAD_BYTES = 4096;
/** Teto de ids de passos guardados (um transcript enorme não vira um cache enorme). */
const MAX_STEPS = 200_000;
/** Entradas sem uso há mais que isso saem na limpeza do início. */
export const PREFIX_CACHE_MAX_AGE_MS = 30 * 24 * 3_600_000;

interface CacheEntry {
  v: number;
  path: string;
  ino: number;
  birthtimeMs: number;
  head: string;
  /** O trecho [0, end) já somado. */
  end: number;
  state: {
    model?: string;
    title?: string;
    inferredCwd?: string;
    firstAt?: number;
    tasks: TaskItem[];
    stats: AntigravityState['stats'];
    seenSteps: number[];
  };
}

/** O começo guardado de um transcript: o trecho [0, end) e o que se somou dele. */
export interface PrefixCacheHit {
  end: number;
  state: AntigravityState;
}

function fileOf(dir: string, path: string): string {
  return join(dir, `${createHash('sha1').update(path).digest('hex')}.json`);
}

/** sha1 dos primeiros `len` bytes (até HEAD_BYTES). Só dentro do trecho guardado: não muda quando o arquivo cresce. */
function headOf(path: string, len: number): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(Math.min(len, HEAD_BYTES));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return createHash('sha1').update(buf.subarray(0, n)).digest('hex');
  } finally {
    closeSync(fd);
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Estado a partir do que veio do disco (campo a campo; valores estranhos viram o padrão). */
function stateFrom(raw: CacheEntry['state']): AntigravityState {
  const s = createAntigravityState();
  s.model = optStr(raw.model);
  s.title = optStr(raw.title);
  s.inferredCwd = optStr(raw.inferredCwd);
  s.firstAt = optNum(raw.firstAt);
  s.tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && typeof t.title === 'string') : [];
  s.stats = {
    toolCalls: num(raw.stats?.toolCalls),
    tokensIn: num(raw.stats?.tokensIn),
    tokensOut: num(raw.stats?.tokensOut),
    subagents: num(raw.stats?.subagents),
  };
  if (Array.isArray(raw.seenSteps)) for (const step of raw.seenSteps) if (Number.isInteger(step)) s.seenSteps.add(step);
  return s;
}

/**
 * O começo guardado de `path`, se ainda vale para o arquivo de agora (`st`): mesmo inode, data de criação e começo, e
 * o arquivo ainda cobre o trecho guardado. Nunca lança: cache ausente, corrompido ou de outro arquivo = undefined.
 */
export function loadPrefixCache(dir: string, path: string, st: Pick<Stats, 'ino' | 'birthtimeMs' | 'size'>): PrefixCacheHit | undefined {
  try {
    const e = JSON.parse(readFileSync(fileOf(dir, path), 'utf8')) as Partial<CacheEntry>;
    if (e.v !== VERSION || e.path !== path || !e.state) return undefined;
    if (e.ino !== st.ino || e.birthtimeMs !== st.birthtimeMs) return undefined;
    if (typeof e.end !== 'number' || e.end <= 0 || e.end > st.size) return undefined;
    if (e.head !== headOf(path, e.end)) return undefined;
    try {
      const t = new Date();
      utimesSync(fileOf(dir, path), t, t); // usado agora: fica de fora da limpeza
    } catch {
      // só a limpeza perde a referência
    }
    return { end: e.end, state: stateFrom(e.state) };
  } catch {
    return undefined;
  }
}

/** Guarda o que se somou do trecho [0, end) de `path` (o arquivo de agora, `st`). Lança se não conseguir gravar. */
export function savePrefixCache(dir: string, path: string, st: Pick<Stats, 'ino' | 'birthtimeMs' | 'size'>, end: number, state: AntigravityState): void {
  const steps = [...state.seenSteps];
  const entry: CacheEntry = {
    v: VERSION,
    path,
    ino: st.ino,
    birthtimeMs: st.birthtimeMs,
    head: headOf(path, end),
    end,
    state: {
      model: state.model,
      title: state.title,
      inferredCwd: state.inferredCwd,
      firstAt: state.firstAt,
      tasks: state.tasks,
      stats: { ...state.stats },
      seenSteps: steps.length > MAX_STEPS ? steps.slice(-MAX_STEPS) : steps,
    },
  };
  const file = fileOf(dir, path);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Cópia independente (o cache e a conversa não dividem listas nem conjuntos). */
export function cloneAntigravityPrefix(s: AntigravityState): AntigravityState {
  const c = createAntigravityState();
  c.model = s.model;
  c.title = s.title;
  c.inferredCwd = s.inferredCwd;
  c.firstAt = s.firstAt;
  c.tasks = s.tasks.map((t) => ({ ...t }));
  c.stats = { ...s.stats };
  for (const step of s.seenSteps) c.seenSteps.add(step);
  return c;
}

/** Apaga entradas sem uso há mais de `maxAgeMs` (transcripts que sumiram ou não voltaram a abrir). Nunca lança. */
export function prunePrefixCache(dir: string, now: number, maxAgeMs = PREFIX_CACHE_MAX_AGE_MS): number {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
      const file = join(dir, name);
      try {
        if (now - statSync(file).mtimeMs > maxAgeMs) {
          rmSync(file, { force: true });
          removed++;
        }
      } catch {
        // sumiu no meio: nada a fazer
      }
    }
  } catch {
    // pasta ainda não existe
  }
  return removed;
}
