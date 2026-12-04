// Conversas sem tela começadas pelo Habblaud (Novo agente do Codex e do Antigravity; spawn/codex.ts e
// spawn/antigravity.ts). Um turno pelo app-server ou `agy -p` só segura a conversa (o lock do Codex, a trava de presença do agy,
// que as fontes usam para a presença) enquanto o turno roda: sem isto, o agente sairia do escritório no fim do primeiro
// turno e não daria para mandar a instrução seguinte pela caixa de mensagens.
//
// O host lembra cada conversa que o Habblaud começou ou retomou:
// - `holds`: ela continua no escritório (ociosa) por HOLD_MS depois do último turno; a fonte pergunta isso quando o
//   lock some;
// - `busy`: um turno rodado daqui ainda não terminou (um por vez: dois processos escreveriam na mesma conversa);
// - `isOwnPid`: o PID é de um turno do Habblaud (a trava dele não conta como conversa aberta num `agy` de fora);
// - `track`: registra um turno (o do pedido inicial ou o de uma mensagem) e avisa no fim (`onFinished`), para o
//   escritório contar no agente o que a página não vê (erro do turno, ações negadas).
// Fica só na memória: reiniciar o Habblaud esquece as conversas (elas continuam salvas no Codex e reabrem pelo CLI).
import type { CodexApprovalPolicy } from '../../shared/permission-options';
import type { HeadlessOutcome, HeadlessRun } from './headless-run';

/** Quanto a conversa fica no escritório depois do último turno rodado daqui. */
export const HOLD_MS = 2 * 3600_000;
/** Teto de conversas lembradas (as mais antigas saem). */
const MAX_HELD = 50;

export type HeadlessProvider = 'codex' | 'antigravity';

/** O que o host precisa de um turno: o fim e, se houver, o PID do processo. */
export type TrackedTurn = Pick<HeadlessRun, 'pid'> & { finished: Promise<HeadlessOutcome> };

/** PIDs dos turnos que já terminaram continuam reconhecidos como do Habblaud por este tempo (hooks atrasados). */
export const OWN_PID_MEMORY_MS = 10 * 60_000;

export interface ManagedApproval {
  desired: CodexApprovalPolicy | null;
  applied: CodexApprovalPolicy | null;
  effective?: { policy: string; turnRequestedAt: number };
}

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
  approval?: ManagedApproval;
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
  /** PID → até quando conta como do Habblaud (Infinity = rodando). */
  private readonly pids = new Map<number, number>();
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
  track<R extends TrackedTurn>(provider: HeadlessProvider, id: string, info: { cwd: string; home: string; approval?: ManagedApproval }, run: R, kind: HeadlessTurnKind): R {
    if (run.pid !== undefined) {
      const pid = run.pid;
      this.pids.set(pid, Infinity);
      void run.finished.finally(() => this.pids.set(pid, this.now() + OWN_PID_MEMORY_MS));
    }
    const k = key(provider, id);
    const c: HeldConversation = this.held.get(k) ?? { provider, id, cwd: info.cwd, home: info.home, running: false, until: 0 };
    c.cwd = info.cwd;
    c.home = info.home;
    c.running = true;
    if (info.approval) c.approval = info.approval;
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
    return this.heldList(provider, home).map((c) => c.id);
  }

  /** As conversas que o Habblaud segura agora numa conta (`home`), com a pasta de cada uma. */
  heldList(provider: HeadlessProvider, home: string): Array<{ id: string; cwd: string }> {
    const out: Array<{ id: string; cwd: string }> = [];
    for (const c of [...this.held.values()]) if (c.provider === provider && c.home === home && this.holds(provider, c.id)) out.push({ id: c.id, cwd: c.cwd });
    return out;
  }

  /** O PID é de um turno rodado pelo Habblaud (rodando ou terminado há até OWN_PID_MEMORY_MS)? */
  isOwnPid(pid: number): boolean {
    const until = this.pids.get(pid);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.pids.delete(pid);
    return false;
  }

  release(provider: HeadlessProvider, id: string): void {
    this.held.delete(key(provider, id));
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
