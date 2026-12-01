// Conversas sem tela começadas pelo Habblaud (Novo agente do Codex; spawn/codex.ts). Um `codex exec` só segura o
// thread (o lock que a fonte do Codex usa para a presença) enquanto o turno roda: sem isto, o agente sairia do
// escritório no fim do primeiro turno e não daria para mandar a instrução seguinte pela caixa de mensagens.
//
// O host lembra cada conversa que o Habblaud começou ou retomou:
// - `holds`: ela continua no escritório (ociosa) por HOLD_MS depois do último turno; a fonte pergunta isso quando o
//   lock some;
// - `busy`: um turno rodado daqui ainda não terminou (um por vez: dois processos escreveriam no mesmo thread);
// - `track`: registra um turno (o do pedido inicial ou o de uma mensagem) e avisa no fim (`onFinished`), para o
//   escritório contar no agente o que a página não vê (erro do turno, ações negadas).
// Fica só na memória: reiniciar o Habblaud esquece as conversas (elas continuam salvas no Codex e reabrem pelo CLI).
import type { HeadlessOutcome, HeadlessRun } from './headless-run';

/** Quanto a conversa fica no escritório depois do último turno rodado daqui. */
export const HOLD_MS = 2 * 3600_000;
/** Teto de conversas lembradas (as mais antigas saem). */
const MAX_HELD = 50;

export type HeadlessProvider = 'codex';

export interface HeldConversation {
  provider: HeadlessProvider;
  /** Id da conversa (o thread do Codex). */
  id: string;
  /** Pasta do projeto. */
  cwd: string;
  /** Pasta da conta (CODEX_HOME). */
  home: string;
  /** Turno rodado daqui ainda em andamento. */
  running: boolean;
  /** Fica no escritório até esta hora (depois do último turno). */
  until: number;
}

/** Por que o turno rodou: o pedido do Novo agente ou uma mensagem da caixa. */
export type HeadlessTurnKind = 'spawn' | 'message';

export interface HeadlessHostOptions {
  now?: () => number;
  holdMs?: number;
  /** Fim de um turno rodado daqui (depois de liberar a conversa para o próximo). */
  onFinished?: (c: Readonly<HeldConversation>, outcome: HeadlessOutcome, kind: HeadlessTurnKind) => void;
}

const key = (provider: HeadlessProvider, id: string) => `${provider}:${id}`;

export class HeadlessHost {
  private readonly held = new Map<string, HeldConversation>();
  private readonly now: () => number;
  private readonly holdMs: number;

  constructor(private readonly opts: HeadlessHostOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.holdMs = opts.holdMs ?? HOLD_MS;
  }

  /**
   * Registra um turno de uma conversa (já com o id conhecido): ela fica ocupada até o fim e no escritório por HOLD_MS
   * depois disso. Devolve o próprio `run`.
   */
  track(provider: HeadlessProvider, id: string, info: { cwd: string; home: string }, run: HeadlessRun, kind: HeadlessTurnKind): HeadlessRun {
    const k = key(provider, id);
    const c: HeldConversation = this.held.get(k) ?? { provider, id, cwd: info.cwd, home: info.home, running: false, until: 0 };
    c.cwd = info.cwd;
    c.home = info.home;
    c.running = true;
    this.held.delete(k);
    this.held.set(k, c);
    this.prune();
    void run.finished.then(
      (o) => this.finish(k, c, o, kind),
      (err: unknown) => this.finish(k, c, { ok: false, error: String((err as Error)?.message ?? err), denied: [] }, kind),
    );
    return run;
  }

  /** A conversa é do Habblaud e continua no escritório (rodando ou dentro do HOLD_MS). `home` confere a conta. */
  holds(provider: HeadlessProvider, id: string, home?: string): boolean {
    const c = this.held.get(key(provider, id));
    if (!c || (home !== undefined && c.home !== home)) return false;
    if (c.running || this.now() < c.until) return true;
    this.held.delete(key(provider, id));
    return false;
  }

  /** Ids das conversas que o Habblaud segura agora numa conta (`home`). */
  heldIds(provider: HeadlessProvider, home: string): string[] {
    const out: string[] = [];
    for (const c of [...this.held.values()]) if (c.provider === provider && c.home === home && this.holds(provider, c.id)) out.push(c.id);
    return out;
  }

  /** Um turno rodado daqui ainda não terminou. */
  busy(provider: HeadlessProvider, id: string): boolean {
    return !!this.held.get(key(provider, id))?.running;
  }

  /** A conversa, se ela continua com o Habblaud. */
  get(provider: HeadlessProvider, id: string): Readonly<HeldConversation> | undefined {
    return this.holds(provider, id) ? this.held.get(key(provider, id)) : undefined;
  }

  private finish(k: string, c: HeldConversation, o: HeadlessOutcome, kind: HeadlessTurnKind): void {
    c.running = false;
    c.until = this.now() + this.holdMs;
    if (this.held.get(k) !== c) return;
    this.opts.onFinished?.(c, o, kind);
  }

  private prune(): void {
    const now = this.now();
    for (const [k, c] of this.held) if (!c.running && now >= c.until && c.until) this.held.delete(k);
    while (this.held.size > MAX_HELD) {
      const oldest = [...this.held].find(([, c]) => !c.running);
      if (!oldest) break;
      this.held.delete(oldest[0]);
    }
  }
}
