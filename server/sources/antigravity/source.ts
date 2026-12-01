// Fonte de agentes do Antigravity (AgentSource 'antigravity', ver sources/source.ts): acompanha Google Antigravity
// App (`~/.gemini/antigravity`) e Antigravity CLI (`~/.gemini/antigravity-cli`). Alimenta o Office a partir dos
// transcripts em `brain/<conversationId>/.system_generated/logs/transcript.jsonl` e recebe eventos ao vivo dos hooks
// (`~/.gemini/config/hooks.json`, via POST /api/antigravity/events).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { rec, str, type Rec } from '../../json';
import { maskSecrets, truncate } from '../../../shared/activity';
import type { Activity, AgentStatus, SourceInfo } from '../../../shared/types';
import type { AccountsService } from '../../accounts/service';
import { toEpochMs, usageFromAntigravity } from '../../accounts/usage';
import type { Office, TranscriptSummary } from '../../model/office';
import type { HookEventMeta, HookLive } from '../live';
import { pidAlive } from '../registry';
import type { AgentSource } from '../source';
import { FileTail } from '../tail';
import type { TerminalParser } from '../terminal';
import { detectAntigravityAccounts } from './accounts';
import { hasPresenceLockFile, readPresenceLocks } from './presence';
import {
  BRAIN_DIR,
  createAntigravityState,
  createAntigravityTerminalParser,
  describeAntigravityTool,
  isConversationId,
  parseAntigravityLine,
  transcriptFileOf,
  type AntigravityState,
} from './transcript';
import { tr } from '../../../shared/i18n';

/** Sem trava nem PID visível: conversa com escrita recente (ou evento de hook) fica presente por este tempo. */
export const RECENT_SESSION_MS = 30 * 60_000;
/** Mínimo aceito em HABBLAUD_ANTIGRAVITY_TIMEOUT (segundos). */
export const MIN_SESSION_TIMEOUT_S = 60;
/** Folga antes de fechar uma sessão cuja trava ou PID sumiu (mesmo padrão de Claude Code e Codex). */
export const CLOSE_AFTER_MISSING_MS = 1_500;
/** 'working' sem nenhuma escrita no transcript nem evento de hook por este tempo: volta para ocioso. */
export const WORKING_QUIET_MS = 10 * 60_000;
/** Janela inicial lida do fim de transcripts grandes ao abrir uma conversa (1 MB). */
const DEFAULT_TAIL_BYTES = 1024 * 1024;
/** Intervalo de varredura de `brain/` (fallback e novas conversas sem hook). */
const DEFAULT_POLL_MS = 2_500;
/** De quanto em quanto tempo conferir o arquivo das cotas (o número novo aparece em até 10 s). */
export const USAGE_POLL_MS = 5_000;
/** O arquivo das cotas tem ~300 bytes; maior que isto não é dele. */
const USAGE_MAX_BYTES = 16 * 1024;
/** Limite de conversas lembradas como encerradas (evita ressuscitar por mtime recente sem crescer sem fim). */
const MAX_CLOSED_MEMORY = 500;
const MAIN_ROLE = tr('Agente principal (Antigravity)');

const HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'PostInvocation', 'Stop']);

/**
 * HABBLAUD_ANTIGRAVITY_TIMEOUT (segundos): timeout de inatividade no fallback (sem trava de presença nem PID visível,
 * como no Docker ou no Antigravity App). Ausente ou inválido = 30 min; abaixo de 60 s vira 60 s.
 */
export function sessionTimeoutMs(env: NodeJS.ProcessEnv = {}): number {
  const raw = env.HABBLAUD_ANTIGRAVITY_TIMEOUT?.trim();
  if (!raw) return RECENT_SESSION_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return RECENT_SESSION_MS;
  return Math.max(MIN_SESSION_TIMEOUT_S, Math.round(n)) * 1_000;
}

export interface AntigravitySourceOptions {
  accounts: AccountsService;
  office: Office;
  /** Pastas do Antigravity lidas por este processo (no Docker, as montadas), uma por conta. */
  dirs: string[];
  /** Rodando em container: PIDs do host e `/proc/locks` não valem, cai no timeout de inatividade. */
  inDocker?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  pollMs?: number;
  tailBytes?: number;
  /** Sobrescreve a verificação de processo vivo (testes). */
  isAlive?: (pid: number) => boolean;
  /** Sobrescreve a leitura de travas ativas em `presence/` (testes). */
  readLocks?: (dirs: readonly string[]) => Map<string, Map<string, number>> | null;
  /** Timeout de inatividade (ms) no fallback sem trava nem PID; padrão: HABBLAUD_ANTIGRAVITY_TIMEOUT ou 30 min. */
  sessionTimeoutMs?: number;
  /** Arquivo das cotas gravado pelo statusline do agy (mod/habblaud-antigravity/statusline.mjs); sem ele, sem uso. */
  usageFile?: string;
  /** De quanto em quanto tempo conferir o arquivo das cotas (padrão 5 s). */
  usagePollMs?: number;
}

interface AntigravityAccount {
  id: string;
  /** Pasta lida por este processo (ex.: ~/.gemini/antigravity ou /antigravity/antigravity). */
  dir: string;
  /** Pasta no host (para exibir e casar `transcriptPath` vindo de hooks). */
  configDir: string;
  ok: boolean;
  error?: string;
}

interface TrackedConversation {
  agentId: string;
  account: AntigravityAccount;
  conversationId: string;
  cwd?: string;
  transcriptPath: string;
  transcriptMtimeMs?: number;
  tail?: FileTail;
  state: AntigravityState;
  entered: boolean;
  lastSeenAt: number;
  lastHookAt: number;
  lastStatusAt: number;
  lastPrompt?: string;
  hookSeq: number;
  /** PID do `agy` (vindo da trava de presença ou do hook), conferido fora do Docker. */
  pid?: number;
  /** Já foi vista com trava ativa em `presence/<conversationId>.lock`. */
  hadLock: boolean;
  /** Quando a trava ou o processo sumiu (folga CLOSE_AFTER_MISSING_MS antes de fechar). */
  missingSince?: number;
}


/** Separadores unificados em `/`, sem barra no fim; letra de drive (C:/...) sem diferenciar maiúsculas. */
function normPath(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
}

/** `path` está dentro de `dir`? Aceita `/` e `\\` nos dois (o hook do Windows manda caminhos com `\\`). */
export function isInsideDir(path: string, dir: string): boolean {
  const d = normPath(dir);
  return !!d && normPath(path).startsWith(`${d}/`);
}

function cwdFromHook(input: Rec): string | undefined {
  const direct = str(input.cwd);
  if (direct) return direct;
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      const s = str(p);
      if (s) return s;
    }
  }
  return undefined;
}

export class AntigravitySource implements AgentSource, HookLive {
  readonly provider = 'antigravity' as const;
  private readonly accounts: AntigravityAccount[] = [];
  private readonly byId = new Map<string, AntigravityAccount>();
  private readonly tracked = new Map<string, TrackedConversation>();
  /** Último mtime conhecido de conversas encerradas (evita reabrir enquanto não houver escrita nova). */
  private readonly closedAtMtime = new Map<string, number>();
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly tailBytes: number;
  private readonly inDocker: boolean;
  private readonly isAlive: (pid: number) => boolean;
  private readonly readLocks: (dirs: readonly string[]) => Map<string, Map<string, number>> | null;
  private readonly timeoutMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private usageTimer: ReturnType<typeof setInterval> | null = null;
  private usageMtime = 0;
  /** Contas que já receberam números (para limpá-los se o arquivo ficar inválido). */
  private usageAccountIds: string[] = [];

  constructor(private readonly opts: AntigravitySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.tailBytes = opts.tailBytes ?? DEFAULT_TAIL_BYTES;
    this.inDocker = opts.inDocker === true;
    this.isAlive = opts.isAlive ?? pidAlive;
    this.readLocks = opts.readLocks ?? ((dirs) => readPresenceLocks(dirs));
    this.timeoutMs = opts.sessionTimeoutMs ?? sessionTimeoutMs(opts.env);
    const existing = opts.accounts.allEntries();
    const detected = detectAntigravityAccounts(opts.dirs, {
      home: opts.home,
      env: opts.env,
      taken: { shorts: existing.map((a) => a.detected.short), colors: existing.map((a) => a.detected.color) },
    });
    const registered = opts.accounts.setProviderAccounts(
      'antigravity',
      opts.dirs.map((dir, i) => ({ dir, detected: detected[i] })),
    );
    for (const entry of registered) {
      const acc: AntigravityAccount = {
        id: entry.id,
        dir: resolve(entry.dir),
        configDir: resolve(entry.detected.configDir),
        ok: true,
      };
      this.accounts.push(acc);
      this.byId.set(acc.id, acc);
    }
  }

  start(): void {
    this.opts.office.beginBoot();
    try {
      this.poll(true);
    } finally {
      this.opts.office.endBoot();
    }
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
    if (this.opts.usageFile) {
      this.readUsage();
      this.usageTimer = setInterval(() => this.readUsage(), this.opts.usagePollMs ?? USAGE_POLL_MS);
      this.usageTimer.unref?.();
    }
  }

  /**
   * Contas que recebem as cotas. A cota é da conta Google (o mesmo login no App e no agy), então, havendo a pasta do
   * Antigravity CLI, o número do /usage do agy vale para todos os cartões (App incluído). Com uma conta só, ela; sem
   * o CLI e com várias contas, nenhuma (não dá para saber de quem é a cota).
   */
  private usageAccounts(): AntigravityAccount[] {
    const hasCli = this.accounts.some((a) => basename(a.configDir).toLowerCase() === 'antigravity-cli');
    return hasCli || this.accounts.length === 1 ? this.accounts : [];
  }

  /**
   * Lê as cotas que o statusline do agy (ou o poller) gravou ({fetchedAt, quota}) e as leva às contas. Só relê se o
   * arquivo mudou. Nunca lança: arquivo ausente, grande demais ou sem cota válida não muda nada (se havia números, saem).
   */
  readUsage(): void {
    const file = this.opts.usageFile;
    const accs = this.usageAccounts();
    if (!file || !accs.length) return;
    try {
      const st = statSync(file);
      if (st.mtimeMs === this.usageMtime || st.size > USAGE_MAX_BYTES) return;
      this.usageMtime = st.mtimeMs;
      const j = JSON.parse(readFileSync(file, 'utf8')) as { fetchedAt?: unknown; quota?: unknown; groupNames?: unknown };
      const fetchedAt = Math.min(this.now(), toEpochMs(j.fetchedAt) ?? Math.round(st.mtimeMs));
      const usage = usageFromAntigravity(j.quota, fetchedAt, j.groupNames);
      if (!usage) {
        for (const id of this.usageAccountIds) this.opts.accounts.clearUsage(id, 'antigravity');
        this.usageAccountIds = [];
        return;
      }
      for (const acc of accs) this.opts.accounts.setUsage(acc.id, usage);
      this.usageAccountIds = accs.map((a) => a.id);
    } catch {
      // ausente ou ilegível: sem uso
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
    this.tracked.clear();
    this.closedAtMtime.clear();
  }

  sources(): SourceInfo[] {
    return this.accounts.map((acc) => ({
      label: acc.id,
      provider: 'antigravity',
      path: acc.configDir,
      sessions: [...this.tracked.values()].filter((t) => t.account === acc && t.entered).length,
      ok: acc.ok,
      ...(acc.error ? { error: acc.error } : {}),
    }));
  }

  transcriptPathOf(agentId: string): string | undefined {
    const t = this.tracked.get(agentId);
    if (!t) return undefined;
    try {
      return statSync(t.transcriptPath).isFile() ? t.transcriptPath : undefined;
    } catch {
      return undefined;
    }
  }

  terminalParser(agentId: string): TerminalParser | undefined {
    return this.tracked.has(agentId) ? createAntigravityTerminalParser() : undefined;
  }

  // ------------------------------------------------------------------ eventos ao vivo dos hooks

  applyHookEvent(account: string | undefined, input: Record<string, unknown>, meta?: HookEventMeta): boolean {
    const eventName = str(input.hookEventName);
    if (!eventName || !HOOK_EVENTS.has(eventName)) return false;
    const conversationId = str(input.conversationId);
    if (!conversationId || !isConversationId(conversationId)) return false;

    const acc = this.resolveAccount(account, str(input.transcriptPath));
    if (!acc) return false;

    const now = this.now();
    this.closedAtMtime.delete(`${acc.id}:${conversationId}`);
    const t = this.ensureTracked(acc, conversationId, now);
    t.lastSeenAt = now;
    t.lastHookAt = now;
    t.missingSince = undefined;
    const pid = !this.inDocker && meta?.pid !== undefined && Number.isInteger(meta.pid) && meta.pid > 1 ? meta.pid : undefined;
    if (pid !== undefined) {
      // Sem trava de presença (ex.: macOS), o mesmo `agy` pode trocar de conversa (`/new`, `/resume`):
      // SessionStart encerra a anterior na hora; outros eventos devolvem-na ao timeout de inatividade.
      for (const other of [...this.tracked.values()]) {
        if (other.account !== acc || other.conversationId === conversationId || other.pid !== pid || other.hadLock) continue;
        if (eventName === 'SessionStart') this.closeTracked(other);
        else other.pid = undefined;
      }
      t.pid = pid;
    }

    const cwd = cwdFromHook(input);
    if (cwd && !t.cwd) t.cwd = cwd;
    const model = str(input.modelName);
    if (model && model !== 'auto') t.state.model = model;
    if (t.state.firstAt === undefined) t.state.firstAt = now;
    t.state.lastAt = now;

    const prompt = str(input.lastUserInput);
    if (prompt && !t.state.title) t.state.title = truncate(maskSecrets(prompt), 80);

    // Lê eventuais linhas novas do transcript antes de aplicar o status do hook.
    this.readTail(t);

    let status: AgentStatus = 'working';
    const acts: Activity[] = [];
    const seq = ++t.hookSeq;

    if (eventName === 'SessionStart') {
      status = 'idle';
    } else if (eventName === 'PreInvocation') {
      status = 'working';
      if (prompt && prompt !== t.lastPrompt) {
        t.lastPrompt = prompt;
        acts.push({ id: `h:${seq}:u`, kind: 'prompt', icon: '💬', text: truncate(maskSecrets(prompt), 46), at: now });
      }
    } else if (eventName === 'PreToolUse' || eventName === 'PostToolUse') {
      status = 'working';
      const call = rec(input.toolCall);
      const toolName = str(call?.name);
      if (toolName) {
        const desc = describeAntigravityTool(toolName, call?.args);
        const err = eventName === 'PostToolUse' ? str(input.error) : undefined;
        acts.push({
          id: `h:${seq}:t`,
          kind: err ? 'error' : desc.kind,
          icon: err ? '⚠️' : desc.icon,
          text: desc.text,
          detail: err ?? desc.detail,
          tool: desc.tool,
          at: now,
          ...(err ? { error: true } : {}),
        });
      }
    } else if (eventName === 'PostInvocation') {
      status = 'working';
    } else if (eventName === 'Stop') {
      status = input.fullyIdle === false ? 'shell' : 'idle';
    }

    this.ensureEntered(t, status);
    if (t.entered) {
      t.lastStatusAt = now;
      t.state.status = status;
      this.opts.office.setStatus(t.agentId, status);
      for (const act of acts) this.opts.office.addActivity(t.agentId, act, true);
      this.syncSummary(t);
    }
    return true;
  }

  // ------------------------------------------------------------------ varredura e leitura de transcripts

  poll(boot = false): void {
    const now = this.now();
    const activeFiles = new Set<string>();
    const allLocks = this.inDocker ? null : this.readLocks(this.accounts.map((a) => a.dir));

    for (const acc of this.accounts) {
      const accLocks = allLocks?.get(acc.dir);
      const brainDir = join(acc.dir, BRAIN_DIR);
      let entries;
      try {
        entries = readdirSync(brainDir, { withFileTypes: true });
        acc.ok = true;
        acc.error = undefined;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          acc.ok = true;
          acc.error = undefined;
        } else {
          acc.ok = false;
          acc.error = tr('brain/ ilegível ({0})', [code ?? tr('erro')]);
        }
        continue;
      }

      for (const ent of entries) {
        if (!ent.isDirectory() || !isConversationId(ent.name)) continue;
        const file = transcriptFileOf(acc.dir, ent.name);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const agentId = `${acc.id}:${ent.name}`;
        const existing = this.tracked.get(agentId);
        const lockPid = accLocks?.get(ent.name);
        const locked = lockPid !== undefined;
        const recent = now - st.mtimeMs <= this.timeoutMs;
        if (!locked && !recent && !existing) continue;

        if (locked) {
          this.closedAtMtime.delete(agentId);
        } else if (!existing) {
          // Conversa com arquivo de trava em presence/ mas sem trava ativa: já foi encerrada.
          if (accLocks !== undefined && hasPresenceLockFile(acc.dir, ent.name)) continue;
          const closedMtime = this.closedAtMtime.get(agentId);
          if (closedMtime !== undefined) {
            if (st.mtimeMs <= closedMtime) continue;
            this.closedAtMtime.delete(agentId);
          }
        }

        // Só escrita recente segura a conversa no fallback: um transcript antigo não a mantém no escritório.
        if (recent) activeFiles.add(agentId);
        const t = existing ?? this.ensureTracked(acc, ent.name, now);
        t.transcriptMtimeMs = Math.max(t.transcriptMtimeMs ?? 0, st.mtimeMs);
        if (st.mtimeMs > t.lastSeenAt) t.lastSeenAt = st.mtimeMs;
        if (locked) {
          t.hadLock = true;
          t.pid = lockPid;
          t.missingSince = undefined;
        }
        this.readTail(t);
      }
    }

    // Atualiza ou encerra conversas: primeiro pela trava de presença (Linux), depois pelo PID do hook, por fim timeout.
    for (const [id, t] of [...this.tracked]) {
      const accLocks = allLocks?.get(t.account.dir);
      const lockPid = accLocks?.get(t.conversationId);
      const lastActivity = Math.max(t.lastSeenAt, t.lastHookAt);

      if (lockPid !== undefined) {
        t.hadLock = true;
        t.pid = lockPid;
        t.missingSince = undefined;
      } else if (accLocks !== undefined && (t.hadLock || hasPresenceLockFile(t.account.dir, t.conversationId))) {
        if (t.missingSince === undefined) t.missingSince = now;
        if (boot || now - t.missingSince >= CLOSE_AFTER_MISSING_MS) {
          this.closeTracked(t);
          continue;
        }
      } else if (!this.inDocker && t.pid !== undefined) {
        if (this.isAlive(t.pid)) {
          t.missingSince = undefined;
        } else {
          if (t.missingSince === undefined) t.missingSince = now;
          if (boot || now - t.missingSince >= CLOSE_AFTER_MISSING_MS) {
            this.closeTracked(t);
            continue;
          }
        }
      } else if (now - lastActivity > this.timeoutMs && !activeFiles.has(id)) {
        this.closeTracked(t);
        continue;
      }

      if (t.entered && t.state.status === 'working' && now - lastActivity > WORKING_QUIET_MS) {
        t.state.status = 'idle';
        t.lastStatusAt = now;
        this.opts.office.setStatus(id, 'idle');
      }
    }
  }

  private closeTracked(t: TrackedConversation): void {
    let mtime = t.transcriptMtimeMs ?? t.lastSeenAt;
    try {
      const st = statSync(t.transcriptPath);
      if (st.isFile() && st.mtimeMs > mtime) mtime = st.mtimeMs;
    } catch {
      // sem transcript no disco
    }
    this.closedAtMtime.set(t.agentId, mtime);
    if (this.closedAtMtime.size > MAX_CLOSED_MEMORY) {
      const oldest = this.closedAtMtime.keys().next().value;
      if (oldest !== undefined) this.closedAtMtime.delete(oldest);
    }
    if (t.entered) this.opts.office.closeMain(t.agentId);
    this.tracked.delete(t.agentId);
  }

  private resolveAccount(account: string | undefined, transcriptPath: string | undefined): AntigravityAccount | undefined {
    if (account && this.byId.has(account)) return this.byId.get(account);
    if (transcriptPath) {
      const candidates = [transcriptPath, resolve(transcriptPath)];
      for (const acc of this.accounts) {
        if (candidates.some((p) => isInsideDir(p, acc.configDir) || isInsideDir(p, acc.dir))) return acc;
      }
    }
    return this.accounts.length === 1 ? this.accounts[0] : undefined;
  }

  private ensureTracked(account: AntigravityAccount, conversationId: string, now: number): TrackedConversation {
    const agentId = `${account.id}:${conversationId}`;
    let t = this.tracked.get(agentId);
    if (t) return t;
    const transcriptPath = transcriptFileOf(account.dir, conversationId);
    t = {
      agentId,
      account,
      conversationId,
      transcriptPath,
      state: createAntigravityState(),
      entered: false,
      lastSeenAt: now,
      lastHookAt: 0,
      lastStatusAt: 0,
      hookSeq: 0,
      hadLock: false,
    };
    this.tracked.set(agentId, t);
    return t;
  }

  private readTail(t: TrackedConversation): void {
    let st;
    try {
      st = statSync(t.transcriptPath);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    t.transcriptMtimeMs = Math.max(t.transcriptMtimeMs ?? 0, st.mtimeMs);
    if (st.mtimeMs > t.lastSeenAt) t.lastSeenAt = st.mtimeMs;
    if (!t.tail) {
      t.tail = new FileTail(t.transcriptPath);
      t.tail.seekTail(this.tailBytes);
    }
    const { lines } = t.tail.read();
    if (!lines.length) return;

    const activities: Activity[] = [];
    let latestStatus: AgentStatus | undefined;
    let latestStatusAt = 0;

    for (const line of lines) {
      const r = parseAntigravityLine(line, t.state, this.now);
      if (r.activities.length) activities.push(...r.activities);
      if (r.status) {
        latestStatus = r.status;
        latestStatusAt = r.statusAt ?? r.at ?? this.now();
      }
    }

    if (!t.cwd && t.state.inferredCwd) t.cwd = t.state.inferredCwd;
    const initialStatus = latestStatus ?? t.state.status ?? 'idle';
    this.ensureEntered(t, initialStatus);
    if (!t.entered) return;

    for (let i = 0; i < activities.length; i++) {
      this.opts.office.addActivity(t.agentId, activities[i], i === activities.length - 1);
    }
    if (latestStatus && latestStatusAt >= t.lastStatusAt) {
      t.lastStatusAt = latestStatusAt;
      t.state.status = latestStatus;
      this.opts.office.setStatus(t.agentId, latestStatus);
    }
    this.syncSummary(t);
  }

  private ensureEntered(t: TrackedConversation, status: AgentStatus): void {
    if (t.entered) return;
    const cwd = t.cwd ?? t.state.inferredCwd;
    if (!cwd) return;
    t.cwd = cwd;
    t.entered = true;
    this.opts.office.addMain({
      id: t.agentId,
      provider: 'antigravity',
      account: t.account.id,
      sessionId: t.conversationId,
      cwd,
      role: MAIN_ROLE,
      startedAt: t.state.firstAt ?? t.lastSeenAt,
      status,
    });
  }

  private syncSummary(t: TrackedConversation): void {
    if (!t.entered) return;
    const summary: TranscriptSummary = {
      title: t.state.title,
      tasks: t.state.tasks,
      stats: { ...t.state.stats },
      model: t.state.model,
      firstAt: t.state.firstAt,
      lastAt: t.state.lastAt,
    };
    this.opts.office.applyTranscript(t.agentId, summary);
  }
}
