// Fonte de agentes do Antigravity (AgentSource 'antigravity', ver sources/source.ts): acompanha Google Antigravity
// App (`~/.gemini/antigravity`) e Antigravity CLI (`~/.gemini/antigravity-cli`). Alimenta o Office a partir dos
// transcripts em `brain/<conversationId>/.system_generated/logs/transcript.jsonl` e recebe eventos ao vivo dos hooks
// (`~/.gemini/config/hooks.json`, via POST /api/antigravity/events). As conversas começadas pelo Novo agente
// (`agy -p`; spawn/antigravity.ts) ficam presentes enquanto o Habblaud as segura (opção `held`), com a pasta escolhida.
import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { rec, str, type Rec } from '../../json';
import { maskSecrets, truncate } from '../../../shared/activity';
import type { Activity, AgentStatus, SourceInfo } from '../../../shared/types';
import type { AccountsService } from '../../accounts/service';
import { toEpochMs, usageFromAntigravity } from '../../accounts/usage';
import { errMsg, log } from '../../log';
import type { Office, TranscriptSummary } from '../../model/office';
import type { HookEventMeta, HookLive } from '../live';
import { pidAlive } from '../registry';
import type { AgentSource } from '../source';
import { FileTail } from '../tail';
import type { TerminalParser } from '../terminal';
import { detectAntigravityAccounts } from './accounts';
import { ensurePrivateDirectory } from '../../private-files';
import { cloneAntigravityPrefix, loadPrefixCache, prunePrefixCache, savePrefixCache } from './prefix-cache';
import { hasPresenceLockFile, readPresenceLocks } from './presence';
import {
  BRAIN_DIR,
  createAntigravityState,
  createAntigravityTerminalParser,
  describeAntigravityTool,
  isConversationId,
  mergeAntigravityPrefix,
  parseAntigravityLine,
  scanAntigravityPrefix,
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
/** Evento de hook de um `agy` que não é do Habblaud há menos que isto: a conversa pode estar aberta. */
export const HOOK_QUIET_MS = 2 * 60_000;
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
  /**
   * Pasta do cache do começo dos transcripts grandes (ex.: <dataDir>/antigravity-prefix). Sem ela, cada abertura relê
   * o começo inteiro.
   */
  prefixCacheDir?: string;
  /** Teto de bytes do começo lidos de uma vez (padrão 256 MB); acima disso, os totais ficam só com o fim. */
  maxPrefixBytes?: number;
  /** Sobrescreve a leitura do começo (testes contam as leituras). */
  scanPrefix?: typeof scanAntigravityPrefix;
  /**
   * Conversas sem tela começadas pelo Habblaud (Novo agente; spawn/headless.ts) numa conta (`configDir`), com a pasta
   * do projeto: ficam no escritório mesmo sem a trava de presença, que o `agy -p` só segura durante o turno.
   */
  held?: (configDir: string) => ReadonlyArray<{ id: string; cwd: string }>;
  expiredTurnAt?: (configDir: string, conversationId: string) => number | undefined;
}

/** Teto padrão do começo de um transcript lido de uma vez. */
export const MAX_PREFIX_BYTES = 256 * 1_048_576;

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
  /** Quem segura a trava de presença na última varredura (undefined = ninguém ou sem como ler). */
  lockPid?: number;
  /** A última varredura conseguiu ler as travas de presença desta conta (Linux, fora do Docker, com `presence/`). */
  locksKnown?: boolean;
  /** PID mandado pelo último evento de hook (undefined = o hook não mandou). */
  lastHookPid?: number;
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
  /** Conta que já recebeu números (para limpá-los se o arquivo ficar inválido). */
  private usageAccountId?: string;
  private prefixChain: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly maxPrefixBytes: number;
  /** A pasta do cache do começo já foi criada e protegida (uma vez por processo). */
  private prefixDirReady = false;

  constructor(private readonly opts: AntigravitySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.tailBytes = opts.tailBytes ?? DEFAULT_TAIL_BYTES;
    this.maxPrefixBytes = opts.maxPrefixBytes ?? MAX_PREFIX_BYTES;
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
    // Começos guardados de transcripts que não abriram mais há 30 dias saem antes de tudo.
    if (this.opts.prefixCacheDir) prunePrefixCache(this.opts.prefixCacheDir, this.now());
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
   * Conta que recebe as cotas: a do Antigravity CLI (o statusline é do agy); com uma conta só, ela; senão nenhuma
   * (a cota é do login do agy e não dá para atribuí-la ao App).
   */
  private usageAccount(): AntigravityAccount | undefined {
    return this.accounts.find((a) => basename(a.configDir).toLowerCase() === 'antigravity-cli') ?? (this.accounts.length === 1 ? this.accounts[0] : undefined);
  }

  /**
   * Lê as cotas que o statusline do agy gravou ({fetchedAt, quota}) e as leva à conta. Só relê se o arquivo mudou.
   * Nunca lança: arquivo ausente, grande demais ou sem cota válida não muda nada (se havia números, saem).
   */
  readUsage(): void {
    const file = this.opts.usageFile;
    const acc = this.usageAccount();
    if (!file || !acc) return;
    try {
      const st = statSync(file);
      if (st.mtimeMs === this.usageMtime || st.size > USAGE_MAX_BYTES) return;
      this.usageMtime = st.mtimeMs;
      const j = JSON.parse(readFileSync(file, 'utf8')) as { fetchedAt?: unknown; quota?: unknown; groupNames?: unknown };
      const fetchedAt = Math.min(this.now(), toEpochMs(j.fetchedAt) ?? Math.round(st.mtimeMs));
      const usage = usageFromAntigravity(j.quota, fetchedAt, j.groupNames);
      if (!usage) {
        if (this.usageAccountId) this.opts.accounts.clearUsage(this.usageAccountId, 'antigravity');
        this.usageAccountId = undefined;
        return;
      }
      this.opts.accounts.setUsage(acc.id, usage);
      this.usageAccountId = acc.id;
    } catch {
      // ausente ou ilegível: sem uso
    }
  }

  stop(): void {
    this.stopped = true;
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

  /** Espera as leituras do começo dos transcripts pendentes (testes). */
  idle(): Promise<void> {
    return this.prefixChain;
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

  // As fontes continuam indexadas pelo ID do provedor. O escritório mantém o ID do personagem.
  private readonly replacements = new Map<string, string>();
  private readonly retired = new Map<string, string>();

  replaceConversation(account: string, agentId: string, previous: string, next: string, cwd: string): void {
    const oldKey = `${account}:${previous}`;
    this.tracked.delete(oldKey);
    this.replacements.set(oldKey, `${oldKey}:resumed:${next}`);
    this.retired.set(oldKey, cwd);
    this.replacements.set(`${account}:${next}`, agentId);
    const acc = this.accounts.find((a) => a.id === account);
    if (acc) {
      const t = this.ensureTracked(acc, next, this.now());
      t.cwd = cwd;
      t.entered = true;
    }
  }

  private officeId(key: string): string {
    return this.replacements.get(key) ?? key;
  }

  private trackerKey(agentId: string): string {
    for (const [key, id] of this.replacements) if (id === agentId) return key;
    return agentId;
  }

  transcriptPathOf(agentId: string): string | undefined {
    const t = this.tracked.get(this.trackerKey(agentId));
    if (!t) return undefined;
    try {
      return statSync(t.transcriptPath).isFile() ? t.transcriptPath : undefined;
    } catch {
      return undefined;
    }
  }

  terminalParser(agentId: string): TerminalParser | undefined {
    return this.tracked.has(this.trackerKey(agentId)) ? createAntigravityTerminalParser() : undefined;
  }

  // ------------------------------------------------------------------ eventos ao vivo dos hooks

  applyHookEvent(account: string | undefined, input: Record<string, unknown>, meta?: HookEventMeta): boolean {
    const eventName = str(input.hookEventName);
    if (!eventName || !HOOK_EVENTS.has(eventName)) return false;
    const conversationId = str(input.conversationId);
    if (!conversationId || !isConversationId(conversationId)) return false;

    const acc = this.resolveAccount(account, str(input.transcriptPath));
    if (!acc) return false;
    const key = `${acc.id}:${conversationId}`;
    const retiredCwd = this.retired.get(key);
    if (retiredCwd !== undefined) {
      if (eventName === 'Stop') return false;
      this.retired.delete(key);
    }

    const now = this.now();
    this.closedAtMtime.delete(`${acc.id}:${conversationId}`);
    const t = this.ensureTracked(acc, conversationId, now);
    t.lastSeenAt = now;
    t.lastHookAt = now;
    t.missingSince = undefined;
    const pid = !this.inDocker && meta?.pid !== undefined && Number.isInteger(meta.pid) && meta.pid > 1 ? meta.pid : undefined;
    t.lastHookPid = pid;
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

    const cwd = cwdFromHook(input) ?? retiredCwd;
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
      // O Stop encerra o turno. Quando fullyIdle é false, ainda há comandos ou tarefas assíncronas em
      // segundo plano. No Habblaud, 'shell' representa essa espera após o fim do turno. (#5)
      status = input.fullyIdle === false ? 'shell' : 'idle';
    }

    this.ensureEntered(t, status);
    if (t.entered) {
      t.lastStatusAt = now;
      t.state.status = status;
      this.opts.office.setStatus(this.officeId(t.agentId), status);
      for (const act of acts) this.opts.office.addActivity(this.officeId(t.agentId), act, true);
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
      const held = this.heldOf(acc);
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
        const retiredCwd = this.retired.get(agentId);
        if (retiredCwd !== undefined && !locked) continue;
        const recent = now - st.mtimeMs <= this.timeoutMs;
        const heldCwd = held.get(ent.name);
        if (!locked && !recent && !existing && heldCwd === undefined) continue;

        if (locked || heldCwd !== undefined) {
          this.closedAtMtime.delete(agentId);
        } else if (!existing) {
          const expiredAt = this.opts.expiredTurnAt?.(acc.configDir, ent.name);
          if (expiredAt !== undefined && st.mtimeMs <= expiredAt) continue;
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
        const t = existing ?? this.ensureTracked(acc, ent.name, st.mtimeMs);
        if (retiredCwd !== undefined) {
          t.cwd ??= retiredCwd;
          this.retired.delete(agentId);
        }
        // A pasta em que o Habblaud começou a conversa vale mais que a adivinhada pelo primeiro arquivo.
        if (heldCwd !== undefined && !t.entered) t.cwd = heldCwd;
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
      const expiredAt = this.opts.expiredTurnAt?.(t.account.configDir, t.conversationId);
      t.lockPid = lockPid;
      t.locksKnown = accLocks !== undefined;

      if (lockPid !== undefined) {
        t.hadLock = true;
        t.pid = lockPid;
        t.missingSince = undefined;
      } else if (this.heldOf(t.account).has(t.conversationId)) {
        // Conversa sem tela do Habblaud entre um turno e outro: continua no escritório.
        t.missingSince = undefined;
      } else if (expiredAt !== undefined && lastActivity <= expiredAt &&
                 (this.inDocker || t.pid === undefined || !this.isAlive(t.pid))) {
        this.closeTracked(t);
        continue;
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
        this.opts.office.setStatus(this.officeId(id), 'idle');
      }
    }
  }

  /** Pasta da conta do Antigravity CLI (`~/.gemini/antigravity-cli`), onde o `agy` grava as conversas. */
  cliConfigDir(): string | undefined {
    return this.accounts.find((a) => basename(a.configDir).toLowerCase() === 'antigravity-cli')?.configDir;
  }

  /**
   * Chamado quando um turno rodado pelo Habblaud (`agy acp`) termina: lê as últimas linhas do transcript e tira o
   * agente de `working` na hora (sem esperar WORKING_QUIET_MS se o turno acabou sem resposta final de texto).
   */
  finishTurn(conversationId: string): void {
    const now = this.now();
    for (const [id, t] of this.tracked) {
      if (t.conversationId !== conversationId) continue;
      this.readTail(t);
      if (t.entered && t.state.status === 'working') {
        t.state.status = 'idle';
        t.lastStatusAt = now;
        this.opts.office.setStatus(this.officeId(id), 'idle');
      }
    }
  }

  /** Conversas que o Habblaud segura nesta conta (id → pasta). */
  private heldOf(acc: AntigravityAccount): Map<string, string> {
    const out = new Map<string, string>();
    for (const c of this.opts.held?.(acc.configDir) ?? []) if (isConversationId(c.id)) out.set(c.id, c.cwd);
    return out;
  }

  /**
   * Conversa do Antigravity CLI que comprovadamente nenhum `agy` mantém aberta agora, fora os `agy -p` do próprio
   * Habblaud (`isOwn`): só nela dá para mandar mensagem por `agy --conversation <id> -p` sem bifurcar o histórico
   * (messages/antigravity.ts). Na dúvida, não: no Docker, no App, com a trava ou o PID de outro `agy`, com um evento
   * de hook recente que não é do Habblaud, ou sem trava legível nem PID conhecido. Devolve o id e a pasta da conversa.
   */
  closedConversation(agentId: string, isOwn: (pid: number) => boolean): { conversationId: string; cwd: string } | undefined {
    const t = this.tracked.get(this.trackerKey(agentId));
    if (!t || !t.entered || !t.cwd || this.inDocker) return undefined;
    // O `agy` só retoma conversas da pasta dele (~/.gemini/antigravity-cli); as do App ficam de fora.
    if (basename(t.account.configDir).toLowerCase() !== 'antigravity-cli') return undefined;
    const foreign = (pid: number | undefined): boolean => pid !== undefined && !isOwn(pid);
    if (foreign(t.lockPid)) return undefined;
    if (foreign(t.pid) && this.isAlive(t.pid!)) return undefined;
    if (t.lastHookAt && this.now() - t.lastHookAt < HOOK_QUIET_MS && (t.lastHookPid === undefined || !isOwn(t.lastHookPid))) return undefined;
    // Sem trava legível, só um PID conhecido (já morto ou do Habblaud) ou uma conversa segurada pelo Habblaud prova que fechou.
    if (!t.locksKnown && t.pid === undefined && !this.heldOf(t.account).has(t.conversationId)) return undefined;
    return { conversationId: t.conversationId, cwd: t.cwd };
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
    if (t.entered) this.opts.office.closeMain(this.officeId(t.agentId));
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

  private ensureTracked(account: AntigravityAccount, conversationId: string, lastSeenAt: number): TrackedConversation {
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
      lastSeenAt,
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
    let prefixEnd = 0;
    const isInitial = !t.tail;
    if (!t.tail) {
      t.tail = new FileTail(t.transcriptPath);
      prefixEnd = t.tail.seekTail(this.tailBytes);
    }
    const lines: string[] = [];
    const maxReads = isInitial ? 64 : 4;
    for (let i = 0; i < maxReads; i++) {
      const r = t.tail.read();
      if (r.reset) {
        t.state = createAntigravityState();
        lines.length = 0;
        prefixEnd = 0;
      }
      if (r.lines.length) lines.push(...r.lines);
      if (!r.more) break;
    }

    if (lines.length) {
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
      if (t.entered) {
        for (let i = 0; i < activities.length; i++) {
          this.opts.office.addActivity(this.officeId(t.agentId), activities[i], i === activities.length - 1);
        }
        if (latestStatus && latestStatusAt >= t.lastStatusAt) {
          t.lastStatusAt = latestStatusAt;
          t.state.status = latestStatus;
          this.opts.office.setStatus(this.officeId(t.agentId), latestStatus);
        }
        this.syncSummary(t);
      }
    }

    if (prefixEnd > 0) this.queuePrefix(t, t.transcriptPath, prefixEnd, st);
  }

  /**
   * Começo de um transcript grande (antes da janela lida): soma tokens, chamadas de ferramenta
   * e recupera metadados sem gerar atividades.
   */
  private queuePrefix(t: TrackedConversation, path: string, end: number, st: Stats): void {
    const state = t.state;
    const cacheDir = this.opts.prefixCacheDir;
    // Começo guardado de uma abertura anterior: entra na hora (sem totais que "saltam") e só falta ler o que veio
    // depois dele. Um cache que passa do início da janela de agora somaria passos duas vezes: fica de fora.
    const hit = cacheDir ? loadPrefixCache(cacheDir, path, st) : undefined;
    const base = hit && hit.end <= end ? hit : undefined;
    if (base) this.applyPrefix(t, cloneAntigravityPrefix(base.state));
    const start = base?.end ?? 0;
    if (start >= end) return;
    if (end - start > this.maxPrefixBytes) {
      log.warnOnce(
        `antigravity-prefix-cap:${path}`,
        tr('Antigravity: o começo de um transcript tem {0} MB a ler (acima de {1} MB); os totais desta conversa ficam só com o fim do arquivo.', [
          Math.round((end - start) / 1_048_576),
          Math.round(this.maxPrefixBytes / 1_048_576),
        ]),
      );
      return;
    }
    const skipSteps = new Set(state.seenSteps);
    const scan = this.opts.scanPrefix ?? scanAntigravityPrefix;
    this.prefixChain = this.prefixChain
      .then(async () => {
        if (this.stopped) return;
        const delta = await scan(path, end, skipSteps, start);
        if (this.stopped || this.tracked.get(t.agentId) !== t || t.state !== state) return;
        if (cacheDir) this.savePrefix(cacheDir, path, st, end, base?.state, delta);
        this.applyPrefix(t, delta);
      })
      .catch((err) => log.warnOnce(`antigravity-prefix:${path}`, tr('Não foi possível ler o início de um transcript ({0}).', [errMsg(err)])));
  }

  /** Soma um trecho do começo do transcript à conversa e atualiza o escritório. */
  private applyPrefix(t: TrackedConversation, prefix: AntigravityState): void {
    mergeAntigravityPrefix(t.state, prefix);
    if (!t.cwd && t.state.inferredCwd) t.cwd = t.state.inferredCwd;
    if (!t.entered) this.ensureEntered(t, t.state.status ?? 'idle');
    this.syncSummary(t);
  }

  /** Guarda o começo [0, end) já somado (o que estava no cache mais o trecho novo). Falhar só custa reler depois. */
  private savePrefix(dir: string, path: string, st: Stats, end: number, cached: AntigravityState | undefined, delta: AntigravityState): void {
    try {
      if (!this.prefixDirReady) {
        ensurePrivateDirectory(dir);
        this.prefixDirReady = true;
      }
      const whole = cached ? cloneAntigravityPrefix(cached) : createAntigravityState();
      mergeAntigravityPrefix(whole, delta);
      savePrefixCache(dir, path, st, end, whole);
    } catch (err) {
      log.warnOnce('antigravity-prefix-cache', tr('Antigravity: não foi possível guardar o começo de um transcript ({0}); ele será lido de novo na próxima abertura.', [errMsg(err)]));
    }
  }

  private ensureEntered(t: TrackedConversation, status: AgentStatus): void {
    if (t.entered) return;
    const cwd = t.cwd ?? t.state.inferredCwd;
    if (!cwd) return;
    t.cwd = cwd;
    t.entered = true;
    this.opts.office.addMain({
      id: this.officeId(t.agentId),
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
    this.opts.office.applyTranscript(this.officeId(t.agentId), summary);
  }
}
