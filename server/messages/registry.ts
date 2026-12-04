// Mensagens pelo escritório: a fila do que a página manda aos agentes.
//
// A página manda em POST /api/messages; o plugin habblaud-mensagens (mod/habblaud-mensagens, uma rodada a cada 2 s
// em cada sessão aberta) busca as da própria sessão em POST /api/mod/inbox, entrega cada uma como se o usuário a
// tivesse digitado e confirma em POST /api/mod/inbox/ack. O registro:
// - marca a PRESENÇA de cada sessão que pergunta pela caixa de entrada (AgentInfo.canMessage, via Office);
// - guarda as mensagens de cada agente na ordem e acompanha a situação delas (queued → sent → delivered/failed);
// - falha as que ninguém buscou, as que a sessão não confirmou, as do agente que saiu e as de uma conversa que já
//   trocou (/clear, /resume): cada mensagem vale só para a sessão em que foi mandada;
// - põe a atividade "Mensagem pelo Habblaud" no agente quando a sessão confirma a entrega;
// - simula a entrega para os agentes do demo (nada vai a uma sessão de verdade).
// O texto vai à sessão exatamente como foi digitado (é do próprio usuário) e nunca sai nas respostas da página nem
// no log; só a atividade do feed leva o começo dele, mascarado e cortado.
//
// Agentes do Codex não têm plugin: as mensagens deles vão pelo entregador do Codex (`codex queue`, messages/codex.ts),
// nunca pela caixa de entrada. No modo Node o próprio servidor roda o comando (opção `codex.run`); no Docker, o
// auxiliar do host (npm run codex:bridge) busca em POST /api/codex/bridge/poll e confirma em
// POST /api/codex/bridge/ack. Mesmos estados, prazos e limites; canMessage = há entregador (o binário no modo Node ou
// o auxiliar visto há até PRESENCE_MS). `delivered` = entrou na fila da sessão (entra quando ela ficar ociosa).
// Para threads do Novo agente (spawn/codex.ts), o lançador tenta abrir um turno no mesmo thread (opção `codex.exec`).
// Se o Codex confirmar que outro processo carrega o thread, a mensagem entra na fila. Enquanto o turno anterior
// rodado daqui não termina, o agente não recebe outra. Erro do fim do turno vira atividade no agente.
//
// Agentes do Antigravity também não têm plugin: as mensagens vão pelo entregador do agy (`agy --conversation <id> -p`,
// messages/antigravity.ts), só no modo Node e só com a conversa fechada (AntigravitySource.closedConversation): com
// ela aberta num `agy`, o histórico bifurcaria. Um turno por vez por conversa: enquanto o turno mandado daqui não
// termina, o agente não recebe outra. `delivered` = o turno começou; ferramentas negadas e erros do fim do turno
// viram atividades no agente.
import { randomBytes } from 'node:crypto';
import { truncate } from '../../shared/activity';
import { describeMessage, MESSAGE_MAX } from '../../shared/messages';
import type { Activity, AgentInfo, InboxMessage, OutboxMessage } from '../../shared/types';
import { errMsg, log } from '../log';
import type { AgyPromptOutcome, AgyPromptResult, AgyPromptRunner } from './antigravity';
import type { CodexQueueResult, CodexQueueRunner } from './codex';
import type { CodexExecJob } from '../spawn/codex';
import type { HeadlessOutcome, HeadlessRun, HeadlessStart } from '../spawn/headless-run';
import { tr } from '../../shared/i18n';

/** Sessão que perguntou pela caixa de entrada há até este tempo: recebe mensagens (canMessage). */
export const PRESENCE_MS = 10_000;
/** Mensagem na fila que a sessão não buscou neste tempo: falha. */
export const QUEUED_TIMEOUT_MS = 60_000;
/** Mensagem buscada que a sessão não confirmou neste tempo: falha. */
export const SENT_TIMEOUT_MS = 30_000;
/** Mensagem resolvida (entregue ou não) fica este tempo para GET /api/messages/:id e depois some. */
export const KEEP_MS = 10 * 60_000;
/** Entrega fictícia de uma mensagem a um agente do demo. */
export const DEMO_DELIVERY_MS = 1_000;
export const MAX_TEXT = MESSAGE_MAX;
/** Mensagens ainda não resolvidas por agente (a próxima recebe 429). */
export const MAX_OPEN = 5;
/** Mensagens entregues ao plugin por rodada. */
export const INBOX_BATCH = 5;

export const ERR_NOT_FETCHED = tr('a sessão não buscou a mensagem: o plugin habblaud-mensagens está instalado e a sessão aberta?');
export const ERR_NOT_CONFIRMED = tr('a sessão não confirmou a entrega');
export const ERR_GONE = tr('o agente saiu do escritório');
export const ERR_REFUSED = tr('a sessão não aceitou a mensagem');
export const ERR_SESSION_CHANGED = tr('a conversa do agente mudou (/clear ou /resume) antes da entrega');
export const ERR_CODEX_UNAVAILABLE =
  tr('não há como entregar ao Codex agora: rode o Habblaud fora do Docker com o `codex` no PATH (ou HABBLAUD_CODEX_BIN) ou, no Docker, deixe o npm run codex:bridge rodando no Mac');
export const ERR_CODEX_NOT_FETCHED = tr('o auxiliar do Codex não buscou a mensagem: o npm run codex:bridge está rodando no Mac?');
export const ERR_CODEX_SLOW = tr('o Codex demorou demais com as mensagens anteriores a este agente');
export const ERR_CODEX_NOT_CONFIRMED = tr('o auxiliar do Codex não confirmou a entrega');
export const ERR_CODEX_HOME = tr('a pasta da conta do Codex deste agente é desconhecida');
export const ERR_CODEX_REFUSED = tr('o codex queue não aceitou a mensagem');
export const ERR_CODEX_BUSY = tr('o agente ainda está trabalhando no turno anterior começado pelo Habblaud');
export const ERR_AGY_OPEN = tr('a conversa está aberta num agy (ou não dá para confirmar que está fechada): responda no Antigravity');
export const ERR_AGY_BUSY = tr('o agente ainda está respondendo à mensagem anterior mandada pelo Habblaud');
export const ERR_AGY_UNAVAILABLE = tr('não há como entregar ao Antigravity agora: rode o Habblaud fora do Docker com o agy instalado (ou HABBLAUD_AGY_BIN)');
export const ERR_AGY_REFUSED = tr('o agy não aceitou a mensagem');

const ERROR_MAX = 300;
const ID_MAX = 300;
const ACK_MAX = 50;

/** O que o registro usa do Office (interface mínima: facilita os testes). */
export interface OfficeLike {
  get(id: string): AgentInfo | undefined;
  list(): AgentInfo[];
  markDirty(): void;
  addActivity(id: string, activity: Activity, current: boolean): void;
}

/** Entregador do Codex (`codex queue`). */
export interface CodexDeliveryOptions {
  /** Modo Node: roda `codex queue` daqui (ausente no Docker ou sem o binário: só o auxiliar do host entrega). */
  run?: CodexQueueRunner;
  /** Pasta CODEX_HOME (caminho do host: AccountInfo.configDir) de uma conta do Codex. */
  homeOf: (account: string) => string | undefined;
  /** Threads sem tela do Habblaud (Novo agente): retomados pelo app-server do Codex em vez do `codex queue`. */
  exec?: CodexExecDelivery;
}

/** Entrega pelo app-server do Codex aos threads sem tela do Habblaud (spawn/headless.ts). */
export interface CodexExecDelivery {
  /**
   * Thread do agente que o Habblaud segura e ninguém carrega agora: o alvo da retomada. 'busy' = um turno
   * rodado daqui ainda não terminou; 'unavailable' = o auxiliar sumiu; undefined = vai pelo `codex queue`.
   */
  target: (agentId: string) => { thread: string; cwd: string; codexHome: string } | 'busy' | 'unavailable' | undefined;
  /** Roda o turno (e o registra no host). */
  run: (job: CodexExecJob) => HeadlessRun;
}

/** Entregador do Antigravity (`agy --conversation <id> -p`). */
export interface AntigravityDeliveryOptions {
  run: AgyPromptRunner;
  /** Conversa fechada do agente (AntigravitySource.closedConversation); undefined = não dá para mandar agora. */
  target: (agentId: string) => { conversationId: string; cwd: string } | undefined;
  /** Um turno rodado pelo Habblaud fora daqui (o pedido do Novo agente) ainda não terminou. */
  busy?: (agentId: string) => boolean;
}

export interface MessageRegistryOptions {
  office: OfficeLike;
  /** Agente do demo (Office.demoAgent): esses só existem no snapshot. */
  demoAgent?: (id: string) => AgentInfo | undefined;
  /** Entrega fictícia a um agente do demo (Office.deliverDemoMessage); false = ele já saiu. */
  demoDeliver?: (agentId: string, text: string) => boolean;
  /** Mensagens aos agentes do Codex; ausente = eles não recebem. */
  codex?: CodexDeliveryOptions;
  /** Mensagens aos agentes do Antigravity; ausente = eles não recebem. */
  antigravity?: AntigravityDeliveryOptions;
  fresh?: {
    available: (agent: AgentInfo) => boolean;
    busy: (agent: AgentInfo) => boolean;
    run: (agent: AgentInfo, text: string) => HeadlessRun;
    commit: (agent: AgentInfo, run: HeadlessRun, next: string) => void;
  };
  now?: () => number;
  /** Intervalo do relógio interno (start). */
  tickMs?: number;
  presenceMs?: number;
  queuedTimeoutMs?: number;
  sentTimeoutMs?: number;
  keepMs?: number;
  demoDeliveryMs?: number;
}

export type SendResult = { message: OutboxMessage } | { error: 'not-found' | 'too-many' } | { error: 'unavailable'; reason: string };

/** Mensagem entregue ao auxiliar do Codex no host (POST /api/codex/bridge/poll): ele roda `codex queue` com ela. */
export interface CodexBridgeMessage {
  id: string;
  account: string;
  /** CODEX_HOME da conta, no host. */
  codexHome: string;
  thread: string;
  /** O texto como foi digitado. */
  text: string;
}

/** Erro de validação do corpo (vira 400). */
export class InvalidRequest extends Error {}

interface Entry {
  msg: OutboxMessage;
  /** O texto como foi digitado; esvazia quando a mensagem se resolve. */
  text: string;
  /** Atividade do feed quando a entrega se confirma (o começo do texto, mascarado e cortado). */
  activity: ReturnType<typeof describeMessage>;
  /** Sessão do agente quando a mensagem foi mandada: só ela recebe (troca de conversa = falha). */
  target: string;
  /** Sessão que buscou a mensagem (sent): só ela confirma a entrega. */
  session?: string;
  sentAt?: number;
  /** Mensagem a um agente do demo: nunca sai pela caixa de entrada. */
  demo?: boolean;
  /** Mensagem a um agente do Codex: sai pelo entregador do Codex ('node' = o servidor rodou; 'bridge' = o auxiliar). */
  codex?: true;
  via?: 'node' | 'bridge' | 'exec' | 'fresh';
  /** Mensagem a um agente do Antigravity: sai pelo entregador do agy. */
  agy?: true;
  /** Falhou por falta de confirmação: uma confirmação atrasada ainda corrige a situação. */
  late?: boolean;
}

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function shortStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
}

/** Agente que ainda está no escritório (não saiu nem concluiu). */
function present(a: AgentInfo | undefined): a is AgentInfo {
  return !!a && a.status !== 'offline' && a.status !== 'done';
}

const isFinal = (e: Entry) => e.msg.status === 'delivered' || e.msg.status === 'failed';

/**
 * Por que o agente não recebe mensagens agora (undefined = recebe). `reachable`: a sessão tem o plugin conectado (ou,
 * no Codex, há entregador).
 */
function unavailableReason(a: AgentInfo, reachable: boolean): string | undefined {
  if (a.kind !== 'main') return tr('subagentes não recebem mensagens: mande para o agente principal');
  if (!present(a)) return tr('o agente já saiu do escritório');
  if (!reachable) {
    if (a.provider === 'codex') return ERR_CODEX_UNAVAILABLE;
    if (a.provider === 'antigravity') return ERR_AGY_OPEN;
    return tr('a sessão não está com o plugin habblaud-mensagens conectado (npm run mod:install)');
  }
  return undefined;
}

/** Corpo de POST /api/messages: `{agentId, text}`. O texto não é alterado (nem aparado). */
export function parseSend(raw: unknown): { agentId: string; text: string } {
  const r = rec(raw);
  const agentId = shortStr(r?.agentId, ID_MAX);
  if (!r || !agentId || typeof r.text !== 'string') throw new InvalidRequest('esperado {agentId, text}');
  if (!r.text.trim()) throw new InvalidRequest(tr('a mensagem está vazia'));
  if (r.text.length > MAX_TEXT) throw new InvalidRequest(tr('a mensagem passa de 20.000 caracteres'));
  return { agentId, text: r.text };
}

/** Resultados de uma confirmação ({results: [{id, ok, error?}]}): os válidos, até ACK_MAX. */
function ackResults(raw: unknown): Array<{ id: string; ok: boolean; error?: string }> {
  const r = rec(raw);
  if (!r || !Array.isArray(r.results)) return [];
  const out: Array<{ id: string; ok: boolean; error?: string }> = [];
  for (const item of r.results.slice(0, ACK_MAX)) {
    const x = rec(item);
    const id = shortStr(x?.id, ID_MAX);
    if (!x || !id || typeof x.ok !== 'boolean') continue;
    out.push({ id, ok: x.ok, ...(typeof x.error === 'string' && x.error.trim() ? { error: truncate(x.error, ERROR_MAX) } : {}) });
  }
  return out;
}

export class MessageRegistry {
  private messages = new Map<string, Entry>();
  /** Última vez que a sessão de cada agente principal perguntou pela caixa de entrada. */
  private seen = new Map<string, number>();
  /** Última vez que o auxiliar do Codex no host buscou mensagens. */
  private bridgeAt?: number;
  /** Agentes do Antigravity com um turno mandado daqui ainda rodando (um por vez por conversa). */
  private agyRunning = new Set<string>();
  private freshQueued = new Map<string, string>();
  // Após uma falha, só o próximo envio explícito pode iniciar a nova conversa.
  private freshRetry = new Map<string, Entry | null>();
  private freshRunning = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private readonly now: () => number;
  private readonly presenceMs: number;
  private readonly queuedTimeoutMs: number;
  private readonly sentTimeoutMs: number;
  private readonly keepMs: number;
  private readonly demoDeliveryMs: number;

  constructor(private readonly opts: MessageRegistryOptions) {
    this.now = opts.now ?? Date.now;
    this.presenceMs = opts.presenceMs ?? PRESENCE_MS;
    this.queuedTimeoutMs = opts.queuedTimeoutMs ?? QUEUED_TIMEOUT_MS;
    this.sentTimeoutMs = opts.sentTimeoutMs ?? SENT_TIMEOUT_MS;
    this.keepMs = opts.keepMs ?? KEEP_MS;
    this.demoDeliveryMs = opts.demoDeliveryMs ?? DEMO_DELIVERY_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        log.warnOnce(`messages-tick:${errMsg(err)}`, tr('Mensagens: falha no relógio ({0}).', [errMsg(err)]));
      }
    }, this.opts.tickMs ?? 500);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Mensagens guardadas (inclusive as já resolvidas, até sumirem). */
  get size(): number {
    return this.messages.size;
  }

  /**
   * Agentes principais presentes que recebem mensagens agora: os do Claude Code cuja sessão perguntou pela caixa de
   * entrada há pouco e os do Codex, se há entregador. É o que o Office põe no snapshot.
   */
  reachable(): Set<string> {
    const out = new Set<string>();
    for (const id of this.seen.keys()) if (this.canMessage(id)) out.add(id);
    if (this.codexAvailable() || this.opts.fresh) for (const a of this.opts.office.list()) if (a.provider === 'codex' && this.canMessage(a.id)) out.add(a.id);
    if (this.opts.antigravity) for (const a of this.opts.office.list()) if (a.provider === 'antigravity' && this.canMessage(a.id)) out.add(a.id);
    return out;
  }

  freshState(a: AgentInfo): { canStartFresh?: boolean; freshQueued?: boolean } {
    if (a.kind !== 'main' || !present(a)) return {};
    const queued = this.freshQueued.get(a.id) === a.sessionId;
    if (queued) return { canStartFresh: true, freshQueued: true };
    return this.opts.fresh?.available(a) ? { canStartFresh: true } : {};
  }

  startFresh(raw: unknown): boolean {
    const input = rec(raw);
    const agentId = shortStr(input?.agentId, ID_MAX);
    const sessionId = shortStr(input?.sessionId, ID_MAX);
    if (!agentId || !sessionId) throw new InvalidRequest(tr('id inválido'));
    const a = this.opts.office.get(agentId);
    if (!a || a.sessionId !== sessionId || !this.freshState(a).canStartFresh) return false;
    this.freshQueued.set(agentId, a.sessionId);
    for (const e of this.messages.values()) {
      if (e.msg.agentId === agentId && e.target === a.sessionId && e.msg.status === 'queued') e.msg.fresh = true;
    }
    this.opts.office.markDirty();
    this.pumpCodex();
    this.pumpAgy();
    return true;
  }

  canMessage(agentId: string): boolean {
    const a = this.opts.office.get(agentId);
    if (present(a) && this.freshQueued.get(a.id) === a.sessionId) return true;
    if (a?.provider === 'codex') {
      const target = this.opts.codex?.exec?.target(agentId);
      return this.codexAvailable() && present(a) && a.kind === 'main' && target !== 'busy' && target !== 'unavailable';
    }
    if (a?.provider === 'antigravity') {
      const g = this.opts.antigravity;
      return !!g && present(a) && a.kind === 'main' && !this.agyBusy(agentId) && !!g.target(agentId);
    }
    const at = this.seen.get(agentId);
    if (at === undefined || this.now() - at >= this.presenceMs) return false;
    return present(a) && a.kind === 'main';
  }

  /** Há como entregar ao Codex: o binário no modo Node ou o auxiliar do host visto há pouco. */
  codexAvailable(): boolean {
    const c = this.opts.codex;
    return !!c && (!!c.run || this.bridgeRecent());
  }

  /**
   * Mensagem vinda da página. `{error}`: agente desconhecido (not-found), que não recebe mensagens (unavailable, com
   * o motivo: subagente, saiu/concluiu, sessão sem o plugin ou Codex sem entregador) ou com mensagens demais esperando
   * (too-many). Corpo inválido: lança InvalidRequest.
   */
  send(raw: unknown): SendResult {
    const { agentId, text } = parseSend(raw);
    const real = this.opts.office.get(agentId);
    const demo = real ? undefined : this.opts.demoAgent?.(agentId);
    const agent = real ?? demo;
    if (!agent) return { error: 'not-found' };
    const fresh = real && this.freshQueued.get(agentId) === real.sessionId;
    if (!fresh && real?.provider === 'antigravity' && real.kind === 'main' && present(real)) {
      if (!this.opts.antigravity) return { error: 'unavailable', reason: ERR_AGY_UNAVAILABLE };
      if (this.agyBusy(agentId)) return { error: 'unavailable', reason: ERR_AGY_BUSY };
    }
    if (!fresh && real?.provider === 'codex' && real.kind === 'main' && present(real) && this.opts.codex?.exec?.target(agentId) === 'busy') {
      return { error: 'unavailable', reason: ERR_CODEX_BUSY };
    }
    const reason = unavailableReason(agent, real ? this.canMessage(agentId) : demo!.canMessage === true);
    if (reason) return { error: 'unavailable', reason };
    let open = 0;
    for (const e of this.messages.values()) if (e.msg.agentId === agentId && !isFinal(e)) open++;
    if (open >= MAX_OPEN) return { error: 'too-many' };

    const now = this.now();
    const id = `m-${now.toString(36)}-${++this.seq}-${randomBytes(9).toString('base64url')}`;
    const entry: Entry = { msg: { id, agentId, status: 'queued', createdAt: now, updatedAt: now }, text, activity: describeMessage(text), target: agent.sessionId };
    if (fresh) entry.msg.fresh = true;
    if (demo) entry.demo = true;
    else if (real?.provider === 'codex') entry.codex = true;
    else if (real?.provider === 'antigravity') entry.agy = true;
    this.messages.set(id, entry);
    if (fresh && this.freshRetry.get(agentId) === null) this.freshRetry.set(agentId, entry);
    const out = { ...entry.msg };
    if (entry.codex) this.pumpCodex();
    if (entry.agy) this.pumpAgy();
    return { message: out };
  }

  /** Situação de uma mensagem (sem o texto), ou undefined. */
  get(id: string): OutboxMessage | undefined {
    const e = this.messages.get(id);
    return e ? { ...e.msg } : undefined;
  }

  /**
   * Rodada do plugin: marca a presença da sessão e entrega as próximas mensagens do agente dela (marcando-as
   * `sent`). Sessão sem agente principal conhecido: nenhuma mensagem. Corpo inválido: lança InvalidRequest.
   */
  inbox(raw: unknown): InboxMessage[] {
    const r = rec(raw);
    const session = shortStr(r?.session, ID_MAX);
    if (!r || !session) throw new InvalidRequest('esperado {session, account?}');
    const account = shortStr(r.account, ID_MAX);
    // O plugin é do Claude Code: agentes do Codex e do Antigravity nunca recebem por aqui.
    const agent = this.opts.office
      .list()
      .find((a) => a.kind === 'main' && a.provider !== 'codex' && a.provider !== 'antigravity' && a.sessionId === session && (!account || a.account === account) && present(a));
    if (!agent) return [];

    const now = this.now();
    const was = this.canMessage(agent.id);
    this.seen.set(agent.id, now);
    // Só a mudança de presença mexe no snapshot (a rodada se repete a cada 2 s).
    if (!was) this.opts.office.markDirty();

    const out: InboxMessage[] = [];
    for (const e of this.messages.values()) {
      if (out.length >= INBOX_BATCH) break;
      if (e.demo || e.codex || e.agy || e.msg.agentId !== agent.id || e.msg.status !== 'queued' || e.target !== session) continue;
      this.setStatus(e, 'sent', now);
      e.session = session;
      e.sentAt = now;
      out.push({ id: e.msg.id, text: e.text });
    }
    return out;
  }

  /**
   * Confirmação do plugin: `sent` → `delivered` (ok) ou `failed` (com o motivo). Só vale da sessão que buscou a
   * mensagem; ids desconhecidos ou em outra situação são ignorados. Uma confirmação atrasada (a mensagem já tinha
   * falhado por falta dela) ainda corrige a situação: o plugin é quem sabe se o texto entrou.
   */
  ack(raw: unknown): void {
    const r = rec(raw);
    const session = shortStr(r?.session, ID_MAX);
    if (!r || !session || !Array.isArray(r.results)) throw new InvalidRequest('esperado {session, results: [{id, ok, error?}]}');
    const now = this.now();
    for (const x of ackResults(r)) {
      const e = this.messages.get(x.id);
      if (!e || e.demo || e.codex || e.agy || e.session !== session) continue;
      if (e.msg.status !== 'sent' && !(e.msg.status === 'failed' && e.late)) continue;
      if (x.ok) this.finish(e, 'delivered', now);
      else this.fail(e, now, x.error ?? ERR_REFUSED);
    }
  }

  /**
   * Rodada do auxiliar do Codex no host: marca a presença dele e entrega as próximas mensagens aos agentes do Codex
   * (marcando-as `sent`), na ordem de cada agente (nenhuma de um agente que ainda tem outra em entrega). No modo Node
   * quem entrega é o servidor: nada sai por aqui (sem entrega dobrada).
   */
  codexPoll(raw: unknown): CodexBridgeMessage[] {
    if (!rec(raw)) throw new InvalidRequest(tr('esperado um objeto JSON ({})'));
    const c = this.opts.codex;
    if (!c) return [];
    const now = this.now();
    const was = this.codexAvailable();
    this.bridgeAt = now;
    if (!was) this.opts.office.markDirty();
    if (c.run) return [];

    const busy = new Set<string>();
    for (const e of this.messages.values()) if (e.codex && e.msg.status === 'sent') busy.add(e.msg.agentId);
    const out: CodexBridgeMessage[] = [];
    for (const e of this.messages.values()) {
      if (out.length >= INBOX_BATCH) break;
      if (!e.codex || e.msg.status !== 'queued' || busy.has(e.msg.agentId)) continue;
      if (this.freshQueued.get(e.msg.agentId) === e.target || this.freshRunning.has(e.msg.agentId) || c.exec?.target(e.msg.agentId)) continue;
      busy.add(e.msg.agentId);
      const target = this.codexTarget(e, now);
      if (!target) continue;
      this.setStatus(e, 'sent', now);
      e.sentAt = now;
      e.via = 'bridge';
      out.push({ id: e.msg.id, account: target.account, codexHome: target.codexHome, thread: target.thread, text: e.text });
    }
    return out;
  }

  /**
   * Confirmação do auxiliar do Codex: `sent` → `delivered` (o `codex queue` aceitou) ou `failed` (com o motivo). Só
   * vale para as mensagens que ele buscou; a atrasada ainda corrige a situação, como no plugin. Corpo inválido: lança.
   */
  codexAck(raw: unknown): void {
    const r = rec(raw);
    if (!r || !Array.isArray(r.results)) throw new InvalidRequest('esperado {results: [{id, ok, error?}]}');
    const now = this.now();
    this.bridgeAt = now;
    for (const x of ackResults(r)) {
      const e = this.messages.get(x.id);
      if (!e || !e.codex || e.via !== 'bridge') continue;
      if (e.msg.status !== 'sent' && !(e.msg.status === 'failed' && e.late)) continue;
      if (x.ok) this.finish(e, 'delivered', now);
      else this.fail(e, now, x.error ?? ERR_CODEX_REFUSED);
    }
  }

  /** Relógio: prazos, agente que saiu, entrega fictícia do demo, presença que venceu e limpeza das resolvidas. */
  tick(): void {
    const now = this.now();
    for (const [id, session] of this.freshQueued) {
      const a = this.opts.office.get(id);
      if (!this.freshRunning.has(id) && (!present(a) || a.sessionId !== session)) {
        this.freshQueued.delete(id);
        this.freshRetry.delete(id);
      }
    }
    for (const [id, e] of this.messages) {
      if (isFinal(e)) {
        if (now - e.msg.updatedAt >= this.keepMs) this.messages.delete(id);
        continue;
      }
      if (e.demo) {
        if (!present(this.opts.demoAgent?.(e.msg.agentId))) this.fail(e, now, ERR_GONE);
        else if (now - e.msg.createdAt >= this.demoDeliveryMs) {
          if (this.opts.demoDeliver?.(e.msg.agentId, e.text)) this.finish(e, 'delivered', now);
          else this.fail(e, now, ERR_GONE);
        }
        continue;
      }
      if (e.msg.status === 'sent' && e.via === 'fresh') continue;
      const a = this.opts.office.get(e.msg.agentId);
      if (!present(a)) this.fail(e, now, ERR_GONE);
      else if (e.msg.status === 'queued' && a.sessionId !== e.target) this.fail(e, now, ERR_SESSION_CHANGED);
      else if (e.msg.status === 'queued' && now - e.msg.createdAt >= this.queuedTimeoutMs && this.freshQueued.get(a.id) !== e.target && !this.freshRunning.has(a.id)) {
        this.fail(e, now, e.agy ? ERR_AGY_BUSY : !e.codex ? ERR_NOT_FETCHED : this.opts.codex?.run ? ERR_CODEX_SLOW : ERR_CODEX_NOT_FETCHED);
      } else if (e.msg.status === 'sent' && e.via !== 'exec' && now - (e.sentAt ?? now) >= this.sentTimeoutMs) {
        this.fail(e, now, e.codex ? ERR_CODEX_NOT_CONFIRMED : e.agy ? ERR_AGY_REFUSED : ERR_NOT_CONFIRMED);
        e.late = true;
      }
    }
    // Presença que venceu (ou de quem saiu): o snapshot volta a dizer que não dá para mandar mensagem.
    for (const [agentId, at] of this.seen) {
      if (now - at < this.presenceMs && present(this.opts.office.get(agentId))) continue;
      this.seen.delete(agentId);
      this.opts.office.markDirty();
    }
    if (this.bridgeAt !== undefined && now - this.bridgeAt >= this.presenceMs) {
      this.bridgeAt = undefined;
      // Sem o binário no modo Node, os agentes do Codex deixam de receber.
      if (!this.opts.codex?.run) this.opts.office.markDirty();
    }
    this.pumpCodex();
    this.pumpAgy();
  }

  // ---------------------------------------------------------------- internos

  /** Turno do agy em andamento: mandado daqui ou o pedido do Novo agente. */
  private agyBusy(agentId: string): boolean {
    return this.agyRunning.has(agentId) || !!this.opts.antigravity?.busy?.(agentId);
  }

  private bridgeRecent(): boolean {
    return this.bridgeAt !== undefined && this.now() - this.bridgeAt < this.presenceMs;
  }

  /** Thread e pasta da conta de uma mensagem ao Codex; sem elas, a mensagem falha (e devolve undefined). */
  private codexTarget(e: Entry, now: number): { account: string; codexHome: string; thread: string } | undefined {
    const a = this.opts.office.get(e.msg.agentId);
    if (!present(a)) return void this.fail(e, now, ERR_GONE);
    if (a.sessionId !== e.target) return void this.fail(e, now, ERR_SESSION_CHANGED);
    const codexHome = this.opts.codex?.homeOf(a.account);
    if (!codexHome) return void this.fail(e, now, ERR_CODEX_HOME);
    return { account: a.account, codexHome, thread: a.sessionId };
  }

  /**
   * Retoma os threads sem tela (no Node ou pelo auxiliar). No modo Node também roda `codex queue`
   * para as outras sessões. Uma mensagem por vez por agente, na ordem.
   */
  private pumpCodex(): void {
    const { run, exec } = this.opts.codex ?? {};
    if (!run && !exec) return;
    const busy = new Set<string>();
    for (const e of this.messages.values()) if (e.codex && e.msg.status === 'sent') busy.add(e.msg.agentId);
    const now = this.now();
    for (const e of this.messages.values()) {
      if (!e.codex || e.msg.status !== 'queued' || busy.has(e.msg.agentId)) continue;
      busy.add(e.msg.agentId);
      if (this.pumpFresh(e, now)) continue;
      const headless = exec?.target(e.msg.agentId);
      // Turno anterior rodado daqui ainda em andamento: espera (o prazo da fila vale do mesmo jeito).
      if (headless === 'busy' || headless === 'unavailable' || (!run && !headless)) continue;
      const target = this.codexTarget(e, now);
      if (!target) continue;
      this.setStatus(e, 'sent', now);
      e.sentAt = now;
      e.via = headless ? 'exec' : 'node';
      if (exec && headless) {
        const agentId = e.msg.agentId;
        this.opts.office.markDirty();
        const r = exec.run({ codexHome: headless.codexHome, cwd: headless.cwd, thread: headless.thread, text: e.text });
        r.started.then(
          (s) => this.codexExecStarted(e, s),
          (err: unknown) => this.codexExecStarted(e, { ok: false, error: errMsg(err) }),
        );
        r.finished.then(
          (o) => this.codexExecFinished(agentId, e.msg.id, o),
          (err: unknown) => this.codexExecFinished(agentId, e.msg.id, { ok: false, error: errMsg(err), denied: [] }),
        );
        continue;
      }
      run?.({ codexHome: target.codexHome, thread: target.thread, text: e.text }).then(
        (r) => this.codexDone(e, r),
        (err: unknown) => this.codexDone(e, { ok: false, error: errMsg(err) }),
      );
    }
  }

  private pumpFresh(e: Entry, now: number): boolean {
    const fresh = this.opts.fresh;
    const id = e.msg.agentId;
    if (this.freshRunning.has(id)) return true;
    if (!fresh || this.freshQueued.get(id) !== e.target) return false;
    const a = this.opts.office.get(id);
    if (!present(a) || a.sessionId !== e.target) return true;
    const retry = this.freshRetry.get(id);
    if (retry === null) return true;
    e = retry ?? e;
    if (fresh.busy(a)) return true;
    if (!fresh.available(a)) {
      this.freshRetry.set(id, null);
      this.fail(e, now, tr('Não foi possível iniciar uma nova conversa. Tente enviar a mensagem novamente.'));
      return true;
    }
    this.freshRunning.add(id);
    this.setStatus(e, 'sent', now);
    e.via = 'fresh';
    void this.runFresh(e, { ...a }, fresh);
    return true;
  }

  private async runFresh(e: Entry, a: AgentInfo, fresh: NonNullable<MessageRegistryOptions['fresh']>): Promise<void> {
    try {
      const run = fresh.run(a, e.text);
      const started = await run.started;
      if (!started.ok) throw new Error(started.error);
      fresh.commit(a, run, started.id);
      this.freshQueued.delete(a.id);
      this.freshRetry.delete(a.id);
      for (const queued of this.messages.values()) {
        if (queued.msg.agentId !== a.id || queued.msg.status !== 'queued' || queued.target !== a.sessionId) continue;
        queued.target = started.id;
        if (queued !== e) delete queued.msg.fresh;
      }
      this.finish(e, 'delivered', this.now());
      const outcome = await run.finished;
      this.turnTrouble(a.id, e.msg.id, outcome, a.provider === 'codex' ? tr('Precisou de permissão: continue no Codex') : tr('Precisou de permissão: continue no Antigravity'));
    } catch (err) {
      const error = truncate(errMsg(err), ERROR_MAX);
      if (e.msg.status === 'delivered') this.turnTrouble(a.id, e.msg.id, { ok: false, error, denied: [] }, '');
      else {
        this.freshRetry.set(a.id, null);
        this.fail(e, this.now(), tr('Não foi possível iniciar uma nova conversa: {0}. Tente enviar a mensagem novamente.', [error]));
      }
    } finally {
      this.freshRunning.delete(a.id);
      this.opts.office.markDirty();
      this.pumpCodex();
      this.pumpAgy();
    }
  }

  /** Fim de um `codex queue` rodado daqui. */
  private codexDone(e: Entry, r: CodexQueueResult): void {
    if (this.messages.get(e.msg.id) !== e) return;
    if (e.msg.status !== 'sent' && !(e.msg.status === 'failed' && e.late)) return;
    const now = this.now();
    if (r.ok) this.finish(e, 'delivered', now);
    else this.fail(e, now, truncate(r.error, ERROR_MAX) || ERR_CODEX_REFUSED);
    this.pumpCodex();
  }

  /**
   * Roda `agy -p` para a próxima mensagem de cada agente do Antigravity sem turno rodando, se a conversa continua
   * fechada (senão a mensagem falha: mandá-la bifurcaria o histórico).
   */
  private pumpAgy(): void {
    const g = this.opts.antigravity;
    if (!g) return;
    const now = this.now();
    for (const e of this.messages.values()) {
      if (!e.agy || e.msg.status !== 'queued' || this.agyBusy(e.msg.agentId)) continue;
      const a = this.opts.office.get(e.msg.agentId);
      if (!present(a)) {
        this.fail(e, now, ERR_GONE);
        continue;
      }
      if (a.sessionId !== e.target) {
        this.fail(e, now, ERR_SESSION_CHANGED);
        continue;
      }
      if (this.pumpFresh(e, now)) continue;
      const target = g.target(a.id);
      if (!target || target.conversationId !== e.target) {
        this.fail(e, now, ERR_AGY_OPEN);
        continue;
      }
      const agentId = a.id;
      this.agyRunning.add(agentId);
      this.opts.office.markDirty();
      this.setStatus(e, 'sent', now);
      e.sentAt = now;
      const run = g.run({ conversation: target.conversationId, cwd: target.cwd, text: e.text });
      run.started.then(
        (r) => this.agyStarted(e, r),
        (err: unknown) => this.agyStarted(e, { ok: false, error: errMsg(err) }),
      );
      run.finished.then(
        (o) => this.agyFinished(agentId, e.msg.id, o),
        (err: unknown) => this.agyFinished(agentId, e.msg.id, { ok: false, error: errMsg(err), denied: [] }),
      );
    }
  }

  /** A retomada começou o turno (entregue) ou foi recusada logo de cara. */
  private codexExecStarted(e: Entry, r: HeadlessStart): void {
    if (this.messages.get(e.msg.id) !== e || e.msg.status !== 'sent') return;
    const now = this.now();
    if (r.ok) this.finish(e, 'delivered', now);
    else this.fail(e, now, truncate(r.error, ERROR_MAX) || ERR_CODEX_REFUSED);
  }

  /** Fim do turno retomado: libera o agente e conta no agente o erro que a página não vê. */
  private codexExecFinished(agentId: string, msgId: string, o: HeadlessOutcome): void {
    this.opts.office.markDirty();
    const delivered = this.messages.get(msgId)?.msg.status === 'delivered';
    if (delivered) this.turnTrouble(agentId, msgId, o, tr('Precisou de permissão: continue no Codex'));
    this.pumpCodex();
  }

  /** Ações negadas e erro do fim de um turno sem tela rodado daqui, como atividades no agente. */
  private turnTrouble(agentId: string, msgId: string, o: { ok: boolean; error?: string; denied: string[] }, deniedText: string): void {
    if (!this.opts.office.get(agentId)) return;
    const now = this.now();
    if (o.denied.length) {
      this.opts.office.addActivity(agentId, { id: `${agentId}#msg:${msgId}:denied`, kind: 'error', icon: '⛔', text: deniedText, detail: o.denied.join(', '), at: now, error: true }, false);
    }
    if (!o.ok) {
      const detail = o.error ? truncate(o.error, ERROR_MAX) : undefined;
      this.opts.office.addActivity(
        agentId,
        { id: `${agentId}#msg:${msgId}:error`, kind: 'error', icon: '⚠️', text: tr('O turno pelo Habblaud falhou'), ...(detail ? { detail } : {}), at: now, error: true },
        false,
      );
    }
  }

  /** O turno do agy começou (entregue) ou foi recusado logo de cara. */
  private agyStarted(e: Entry, r: AgyPromptResult): void {
    if (this.messages.get(e.msg.id) !== e || e.msg.status !== 'sent') return;
    const now = this.now();
    if (r.ok) this.finish(e, 'delivered', now);
    else this.fail(e, now, truncate(r.error, ERROR_MAX) || ERR_AGY_REFUSED);
  }

  /**
   * Fim do turno do agy: libera o agente para a próxima mensagem e conta no agente o que a página não vê (ferramentas
   * que o agy negou sozinho e erro depois da entrega).
   */
  private agyFinished(agentId: string, msgId: string, o: AgyPromptOutcome): void {
    this.agyRunning.delete(agentId);
    this.opts.office.markDirty();
    const e = this.messages.get(msgId);
    const delivered = e?.msg.status === 'delivered';
    const now = this.now();
    if (o.denied.length && this.opts.office.get(agentId)) {
      this.opts.office.addActivity(
        agentId,
        { id: `${agentId}#msg:${msgId}:denied`, kind: 'error', icon: '⛔', text: tr('Precisou de permissão: continue no Antigravity'), detail: o.denied.join(', '), at: now, error: true },
        false,
      );
    }
    if (delivered && !o.ok && this.opts.office.get(agentId)) {
      const detail = o.error ? truncate(o.error, ERROR_MAX) : undefined;
      this.opts.office.addActivity(
        agentId,
        { id: `${agentId}#msg:${msgId}:error`, kind: 'error', icon: '⚠️', text: tr('O turno pelo Habblaud falhou'), ...(detail ? { detail } : {}), at: now, error: true },
        false,
      );
    }
    this.pumpAgy();
  }

  private setStatus(e: Entry, status: OutboxMessage['status'], now: number): void {
    e.msg.status = status;
    e.msg.updatedAt = now;
  }

  /** Resolve a mensagem: o texto não é mais necessário. */
  private finish(e: Entry, status: 'delivered' | 'failed', now: number): void {
    this.setStatus(e, status, now);
    delete e.late;
    if (status === 'delivered') {
      delete e.msg.error;
      // A do demo vai para o agente fictício (Office.deliverDemoMessage).
      if (!e.demo) this.opts.office.addActivity(e.msg.agentId, { id: `${e.msg.agentId}#msg:${e.msg.id}`, at: now, ...e.activity }, false);
    }
    e.text = '';
  }

  private fail(e: Entry, now: number, error: string): void {
    e.msg.error = error;
    this.finish(e, 'failed', now);
  }
}
