// Leitor dos transcripts JSONL do Antigravity (`<dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`),
// compartilhado entre a fonte ao vivo (source.ts), o histórico (history.ts) e o terminal somente leitura.
//
// Cada linha do transcript é um passo JSON:
// - type "USER_INPUT" (source "USER_EXPLICIT"): prompt do usuário, geralmente dentro de <USER_REQUEST>...</USER_REQUEST>;
// - type "PLANNER_RESPONSE" (source "MODEL"): resposta do modelo com model, input_tokens, cache_read_tokens,
//   output_tokens, thinking?, content? e tool_calls?: [{name, args}];
// - type "GENERIC": resultado de ferramenta, sem id da chamada. Volta para os tool_calls do PLANNER_RESPONSE anterior
//   na ordem em que foram feitos. A fila é descartada a cada novo PLANNER_RESPONSE, e um resultado sem chamada
//   pendente é ignorado.
//
// Reaproveita describeTool/maskSecrets/truncate (shared/activity.ts) e toolView/prepare (sources/terminal.ts) mapeando
// as ferramentas do Antigravity para os nomes canônicos do Habblaud (DRY).
import { createReadStream, existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { rec, str, type Rec } from '../../json';
import type { Activity, AgentStats, AgentStatus, TaskItem, TaskStatus, TerminalEntry } from '../../../shared/types';
import { describeTool, maskSecrets, truncate } from '../../../shared/activity';
import { LineBuffer, warnOversizedLine } from '../tail';
import { prepare, RESULT_MAX, RESULT_MAX_LINES, TEXT_MAX, THINKING_MAX, toolView, type TerminalParser } from '../terminal';
import { tr } from '../../../shared/i18n';


export const BRAIN_DIR = 'brain';
export const TRANSCRIPT_REL = join('.system_generated', 'logs', 'transcript.jsonl');

/** Id de conversa do Antigravity (UUID v4). */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConversationId(v: string): boolean {
  return CONVERSATION_ID.test(v);
}

export function transcriptFileOf(accountDir: string, conversationId: string): string {
  return join(accountDir, BRAIN_DIR, conversationId, TRANSCRIPT_REL);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function toMs(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Desembrulha um argumento do `transcript.jsonl` do Antigravity: lá, strings vêm serializadas como JSON
 * (`"\"/caminho/arquivo\""`, `"5000"`, `"[...]"`). Argumentos vindos de hooks já chegam desembrulhados.
 */
export function unwrapArg(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s) return v;
  const first = s[0];
  if (first === '"' || first === '{' || first === '[' || s === 'true' || s === 'false' || s === 'null' || /^-?\d+(?:\.\d+)?$/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

export function unwrapArgs(raw: unknown): Rec {
  const r = rec(raw);
  if (!r) return {};
  const out: Rec = {};
  for (const [k, v] of Object.entries(r)) out[k] = unwrapArg(v);
  return out;
}

/** Extrai o texto real do pedido em USER_INPUT (tira tags internas como <USER_REQUEST> e <ADDITIONAL_METADATA>). */
export function extractUserRequest(raw: string): string {
  const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (req) return req[1].trim();
  return raw
    .replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)[^>]*>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>/gi, '')
    .trim();
}

/** Mapeia ferramenta do Antigravity para o nome/input canônico do Habblaud (reaproveita describeTool e toolView). */
export function mapAntigravityTool(name: string, rawArgs: unknown): { tool: string; input: Rec } {
  const a = unwrapArgs(rawArgs);
  const low = name.toLowerCase();
  switch (low) {
    case 'run_command':
      return {
        tool: 'Bash',
        input: {
          command: str(a.CommandLine) ?? str(a.command) ?? '',
          ...(str(a.toolSummary) ? { description: str(a.toolSummary) } : {}),
        },
      };
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
      return { tool: 'Read', input: { file_path: str(a.Path) ?? str(a.AbsolutePath) ?? str(a.File) ?? '' } };
    case 'write_file':
    case 'write_to_file':
      return {
        tool: 'Write',
        input: {
          file_path: str(a.Path) ?? str(a.TargetFile) ?? '',
          content: typeof (a.Content ?? a.CodeContent) === 'string' ? (a.Content ?? a.CodeContent) : '',
        },
      };
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return {
        tool: 'Edit',
        input: {
          file_path: str(a.Path) ?? str(a.TargetFile) ?? '',
          old_string: typeof (a.Target ?? a.TargetContent) === 'string' ? (a.Target ?? a.TargetContent) : '',
          new_string: typeof (a.Replacement ?? a.ReplacementContent) === 'string' ? (a.Replacement ?? a.ReplacementContent) : '',
        },
      };
    case 'grep_search':
      return { tool: 'Grep', input: { pattern: str(a.Query) ?? '', path: str(a.SearchPath) ?? '' } };
    case 'find_by_name':
    case 'list_dir':
      return {
        tool: 'Glob',
        input: { pattern: str(a.Pattern) ?? '*', path: str(a.SearchDirectory) ?? str(a.DirectoryPath) ?? '' },
      };
    case 'search_web':
      return { tool: 'WebSearch', input: { query: str(a.query) ?? '' } };
    case 'read_url_content':
      return { tool: 'WebFetch', input: { url: str(a.Url) ?? '' } };
    case 'invoke_subagent':
      return {
        tool: 'Agent',
        input: {
          description: str(a.Role) ?? str(a.TypeName) ?? '',
          prompt: str(a.Prompt) ?? '',
          subagent_type: str(a.TypeName) ?? '',
        },
      };
    case 'ask_question':
      return { tool: 'AskUserQuestion', input: a };
    case 'update_steps':
      return { tool: 'TodoWrite', input: a };
    default:
      if (low.startsWith('browser_')) return { tool: 'mcp__playwright__browser', input: a };
      return { tool: name, input: a };
  }
}

/** Converte `update_steps({steps: [{title, status}]})` para TaskItem[]. */
export function parseAntigravitySteps(rawArgs: unknown): TaskItem[] | undefined {
  const a = unwrapArgs(rawArgs);
  if (!Array.isArray(a.steps)) return undefined;
  const tasks: TaskItem[] = [];
  a.steps.forEach((item, idx) => {
    const r = rec(item);
    const title = str(r?.title);
    if (!title) return;
    const rawStatus = str(r?.status)?.toLowerCase();
    const status: TaskStatus =
      rawStatus === 'done' || rawStatus === 'completed'
        ? 'completed'
        : rawStatus === 'in_progress'
          ? 'in_progress'
          : 'pending';
    tasks.push({ id: String(idx + 1), title: truncate(maskSecrets(title), 120), status });
  });
  return tasks.length ? tasks : undefined;
}

/** Descreve uma ferramenta do Antigravity (usado tanto no transcript quanto nos eventos de hook). */
export function describeAntigravityTool(name: string, rawArgs: unknown): { kind: Activity['kind']; icon: string; text: string; detail?: string; tool: string } {
  const mapped = mapAntigravityTool(name, rawArgs);
  const d = describeTool(mapped.tool, mapped.input);
  return { ...d, tool: name };
}

/** Caminho de workspace útil (ignora pastas internas do Antigravity e arquivos virtuais do sistema). */
function isWorkspaceCandidate(p: string): boolean {
  if (!isAbsolute(p)) return false;
  if (/(?:^|[\\/])\.gemini(?:[\\/]|$)/.test(p)) return false;
  if (/^\/(?:proc|sys|dev|etc|usr)(?:\/|$)/.test(p)) return false;
  return true;
}

/** Sobe até a raiz do repositório (`.git`) se acessível no disco; senão fica com a pasta do arquivo. */
function projectRootOf(p: string): string {
  let cur = resolve(p);
  // Se parece arquivo (tem extensão ou nome de arquivo conhecido), começa no diretório pai.
  const base = cur.split(/[\\/]/).pop() ?? '';
  if (base.includes('.') && !base.startsWith('.')) cur = dirname(cur);
  let probe = cur;
  for (let i = 0; i < 8; i++) {
    try {
      if (existsSync(join(probe, '.git'))) return probe;
    } catch {
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return cur;
}

function candidatePathsFromArgs(args: Rec): string[] {
  const out: string[] = [];
  for (const key of ['Cwd', 'Path', 'AbsolutePath', 'TargetFile', 'SearchPath', 'SearchDirectory', 'DirectoryPath']) {
    const v = str(args[key]);
    if (v && isWorkspaceCandidate(v)) out.push(v);
  }
  return out;
}

// ------------------------------------------------------------------ parser da fonte (estado acumulado)

export interface AntigravityState {
  model?: string;
  title?: string;
  inferredCwd?: string;
  firstAt?: number;
  lastAt?: number;
  status?: AgentStatus;
  tasks: TaskItem[];
  stats: AgentStats;
  /** Ids de passos já contabilizados (evita contar de novo se o arquivo for relido). */
  seenSteps: Set<number>;
}

export function createAntigravityState(): AntigravityState {
  return {
    tasks: [],
    stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
    seenSteps: new Set(),
  };
}

export interface AntigravityLineResult {
  activities: Activity[];
  status?: AgentStatus;
  statusAt?: number;
  at?: number;
}

export interface ParseAntigravityOptions {
  /** Se falso, não cria atividades (usado ao somar o prefixo de transcripts grandes). */
  activities?: boolean;
  /** Passos já contabilizados na janela final (evita contagem duplicada). */
  skipSteps?: ReadonlySet<number>;
}

/** Processa uma linha do `transcript.jsonl` e atualiza o estado acumulado da conversa. */
export function parseAntigravityLine(
  raw: string,
  state: AntigravityState,
  now: () => number = Date.now,
  opts?: ParseAntigravityOptions,
): AntigravityLineResult {
  const empty: AntigravityLineResult = { activities: [] };
  if (raw.length < 2) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  const j = rec(parsed);
  if (!j) return empty;
  const stepIdx = typeof j.step_index === 'number' ? j.step_index : undefined;
  if (stepIdx !== undefined && (state.seenSteps.has(stepIdx) || opts?.skipSteps?.has(stepIdx))) return empty;
  if (stepIdx !== undefined) state.seenSteps.add(stepIdx);

  const at = toMs(j.created_at) ?? state.lastAt ?? now();
  if (state.firstAt === undefined || at < state.firstAt) state.firstAt = at;
  if (state.lastAt === undefined || at > state.lastAt) state.lastAt = at;

  const emitActivities = opts?.activities !== false;
  const type = str(j.type);
  const idBase = stepIdx !== undefined ? `s${stepIdx}` : `t${at}`;
  const activities: Activity[] = [];

  if (type === 'USER_INPUT' && str(j.source) === 'USER_EXPLICIT') {
    if (!state.title || emitActivities) {
      const text = extractUserRequest(typeof j.content === 'string' ? j.content : '');
      if (text) {
        const clean = truncate(maskSecrets(text.replace(/\s+/g, ' ').trim()), 80);
        if (!state.title) state.title = clean;
        if (emitActivities) {
          activities.push({
            id: `${idBase}:u`,
            kind: 'prompt',
            icon: '💬',
            text: truncate(clean, 46),
            detail: truncate(maskSecrets(text), 300),
            at,
          });
        }
      }
    }
    state.status = 'working';
    return { activities, status: 'working', statusAt: at, at };
  }

  if (type === 'PLANNER_RESPONSE') {
    const model = str(j.model);
    if (model) state.model = model;
    state.stats.tokensIn += num(j.input_tokens) + num(j.cache_read_tokens);
    state.stats.tokensOut += num(j.output_tokens);

    if (emitActivities && typeof j.thinking === 'string' && j.thinking.trim()) {
      activities.push({
        id: `${idBase}:th`,
        kind: 'think',
        icon: '💭',
        text: tr('Pensando'),
        detail: truncate(maskSecrets(j.thinking.trim()), 300),
        at,
      });
    }

    const calls = Array.isArray(j.tool_calls) ? j.tool_calls : [];
    calls.forEach((rawCall, idx) => {
      const call = rec(rawCall);
      const name = str(call?.name);
      if (!name) return;
      state.stats.toolCalls++;
      const low = name.toLowerCase();
      if (low === 'invoke_subagent') state.stats.subagents++;
      const needArgs = emitActivities || !state.inferredCwd || low === 'update_steps';
      const args = needArgs ? unwrapArgs(call?.args) : undefined;
      if (!state.inferredCwd && args) {
        const p = candidatePathsFromArgs(args)[0];
        if (p) state.inferredCwd = projectRootOf(p);
      }
      if (low === 'update_steps' && args) {
        const tasks = parseAntigravitySteps(args);
        if (tasks) state.tasks = tasks;
      }
      if (emitActivities) {
        const desc = describeAntigravityTool(name, args);
        activities.push({
          id: `${idBase}:tc${idx}`,
          kind: desc.kind,
          icon: desc.icon,
          text: desc.text,
          detail: desc.detail,
          tool: desc.tool,
          at,
        });
      }
    });

    const content = typeof j.content === 'string' ? j.content.trim() : '';
    if (content && calls.length === 0) {
      if (emitActivities) {
        activities.push({
          id: `${idBase}:r`,
          kind: 'respond',
          icon: '💬',
          text: tr('Respondendo'),
          detail: truncate(maskSecrets(content), 300),
          at,
        });
      }
      state.status = 'idle';
      return { activities, status: 'idle', statusAt: at, at };
    }
    state.status = 'working';
    return { activities, status: 'working', statusAt: at, at };
  }

  return { activities, at };
}

/**
 * Lê em stream (sem travar o event loop) os bytes [start, end) de um transcript grande só para somar
 * tokens/chamadas e recuperar metadados (título, modelo, pasta, tarefas, início) sem gerar atividades.
 */
export async function scanAntigravityPrefix(
  path: string,
  end: number,
  skipSteps?: ReadonlySet<number>,
  /** Início do trecho (o fim do que já está no cache); sempre no começo de uma linha. */
  start = 0,
): Promise<AntigravityState> {
  const state = createAntigravityState();
  if (end <= start) return state;
  const opts: ParseAntigravityOptions = { activities: false, skipSteps };
  const take = (line: string) => {
    if (!line.includes('PLANNER_RESPONSE') && !line.includes('USER_INPUT')) return;
    parseAntigravityLine(line, state, Date.now, opts);
  };
  const pending = new LineBuffer();
  let discarded = 0;
  const stream = createReadStream(path, { start, end: end - 1, highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const fed = pending.push(chunk);
    discarded += fed.discarded;
    for (const buf of fed.lines) {
      const line = buf.toString('utf8');
      if (line) take(line);
    }
  }
  const rest = pending.flush();
  if (rest?.length) {
    const line = rest.toString('utf8');
    if (line) take(line);
  }
  if (discarded) warnOversizedLine(path);
  return state;
}

/** Mescla o que veio do prefixo do transcript no estado montado a partir da janela final. */
export function mergeAntigravityPrefix(state: AntigravityState, prefix: AntigravityState): void {
  state.title ??= prefix.title;
  state.model ??= prefix.model;
  state.inferredCwd ??= prefix.inferredCwd;
  if (!state.tasks.length && prefix.tasks.length) state.tasks = prefix.tasks;
  if (prefix.firstAt !== undefined && (state.firstAt === undefined || prefix.firstAt < state.firstAt)) {
    state.firstAt = prefix.firstAt;
  }
  state.stats.toolCalls += prefix.stats.toolCalls;
  state.stats.tokensIn += prefix.stats.tokensIn;
  state.stats.tokensOut += prefix.stats.tokensOut;
  state.stats.subagents += prefix.stats.subagents;
  for (const step of prefix.seenSteps) state.seenSteps.add(step);
}

// ------------------------------------------------------------------ parser do terminal somente leitura

const SEEN_MAX = 20_000;

class AntigravityTerminalParser implements TerminalParser {
  private out: TerminalEntry[] = [];
  private readonly seen = new Set<string>();
  /** Chamadas do último PLANNER_RESPONSE ainda sem resultado, na ordem em que foram feitas. */
  private readonly pendingCalls: string[] = [];
  private lastAt?: number;
  private seq = 0;

  push(line: string): TerminalEntry[] {
    this.out = [];
    try {
      this.parse(line);
    } catch {
      // Linha malformada: ignora e continua.
    }
    return this.out;
  }

  private emit(e: TerminalEntry): void {
    if (this.seen.has(e.id)) return;
    this.seen.add(e.id);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string);
    this.out.push(e);
  }

  private parse(raw: string): void {
    if (raw.length < 2) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const j = rec(parsed);
    if (!j) return;
    const ts = toMs(j.created_at);
    if (ts !== undefined) this.lastAt = ts;
    const at = ts ?? this.lastAt ?? Date.now();
    const key = typeof j.step_index === 'number' ? `s${j.step_index}` : `l${++this.seq}`;
    const type = str(j.type);

    if (type === 'USER_INPUT' && str(j.source) === 'USER_EXPLICIT') {
      const req = extractUserRequest(typeof j.content === 'string' ? j.content : '');
      const text = prepare(req, TEXT_MAX).text.trim();
      if (text) this.emit({ kind: 'user', id: `${key}:u`, at, text });
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof j.thinking === 'string' && j.thinking.trim()) {
        const text = prepare(j.thinking, THINKING_MAX).text.trim();
        this.emit({ kind: 'thinking', id: `${key}:th`, at, ...(text ? { text } : {}) });
      }
      // A cada novo planejamento, limpa as chamadas pendentes da resposta anterior; resultados órfãos são descartados.
      this.pendingCalls.length = 0;
      const calls = Array.isArray(j.tool_calls) ? j.tool_calls : [];
      calls.forEach((rawCall, idx) => {
        const call = rec(rawCall);
        const name = str(call?.name);
        if (!name) return;
        const mapped = mapAntigravityTool(name, call?.args);
        const view = toolView(mapped.tool, mapped.input);
        const toolId = `${key}:tc${idx}`;
        this.pendingCalls.push(toolId);
        this.emit({
          kind: 'tool',
          id: toolId,
          at,
          tool: name,
          title: view.title,
          ...(view.input !== undefined ? { input: view.input, inputKind: view.inputKind } : {}),
        });
      });
      if (typeof j.content === 'string' && j.content.trim()) {
        const text = prepare(j.content, TEXT_MAX).text.trim();
        if (text) this.emit({ kind: 'assistant', id: `${key}:a`, at, text });
      }
      return;
    }

    if (type === 'GENERIC' && typeof j.content === 'string') {
      const toolUseId = this.pendingCalls.shift();
      if (!toolUseId) return;
      const body = j.content.replace(/^(?:Created At:.*\n|Completed At:.*\n)+/gm, '').trim();
      const { text, truncated } = prepare(body, RESULT_MAX, RESULT_MAX_LINES);
      const error = /Command exited with code [1-9]\d*/.test(body) || /^Error:/m.test(body);
      this.emit({
        kind: 'result',
        id: `${key}:res`,
        at,
        toolUseId,
        text,
        ...(error ? { error: true } : {}),
        ...(truncated || Array.isArray(j.truncated_fields) ? { truncated: true } : {}),
      });
    }
  }
}

export function createAntigravityTerminalParser(): TerminalParser {
  return new AntigravityTerminalParser();
}
