// Mensagens pelo escritório para as conversas do Antigravity CLI (`agy`): usa `agy acp` (`session/resume` +
// `session/prompt`, spawn/antigravity-acp.ts) para retomar a conversa fechada e rodar um turno com pedidos de
// aprovação encaminhados ao escritório (issue #111). Os passos novos vão para o mesmo
// `brain/<id>/.system_generated/logs/transcript.jsonl` que a AntigravitySource já lê.
//
// Só com a conversa FECHADA (nenhum `agy` a mantém aberta: AntigravitySource.closedConversation). Com ela aberta num
// `agy` interativo, o histórico bifurcaria (issue #18). Por isso, um turno por vez por conversa.
// Nunca usa `--dangerously-skip-permissions`, `--settings`, `--mode` nem `--model`.
import type { AgyAcpMode } from '../../shared/permission-options';
import { tr } from '../../shared/i18n';
import { AGY_ACP_START_TIMEOUT_MS, AGY_ACP_TURN_TIMEOUT_MS, runAgyAcp, type AgyAcpPermissionHandler } from '../spawn/antigravity-acp';

/** Limite do turno no agy e prazo do processo (1 h + 1 min de folga). */
export const PRINT_TIMEOUT_S = 60 * 60;
export const RUN_TIMEOUT_MS = AGY_ACP_TURN_TIMEOUT_MS;
/** PIDs dos `agy acp` que já terminaram continuam reconhecidos como do Habblaud por este tempo (hooks atrasados). */
export const OWN_PID_MEMORY_MS = 10 * 60_000;

export interface AgyPromptJob {
  /** Id da conversa (AgentInfo.sessionId do agente do Antigravity). */
  conversation: string;
  /** Pasta da conversa (AgentInfo.cwd): o turno roda nela, como quem retoma a conversa no terminal. */
  cwd: string;
  /** O texto como foi digitado. */
  text: string;
  mode?: AgyAcpMode;
}

export type AgyPromptResult = { ok: true } | { ok: false; error: string };

/** Como o turno terminou: `denied` = ações negadas sem decisão do usuário (ex.: sem tela aberta ou permissões desligadas). */
export interface AgyPromptOutcome {
  ok: boolean;
  error?: string;
  denied: string[];
}

export interface AgyPromptRun {
  /** O turno começou (`session/resume` ok) ou o agy recusou logo de cara (ex.: conversa não encontrada). Nunca rejeita. */
  started: Promise<AgyPromptResult>;
  /** Fim do turno. Nunca rejeita. */
  finished: Promise<AgyPromptOutcome>;
  /** PID do processo `agy acp`, quando disponível. */
  pid?: number;
}

export interface AgyPromptRunner {
  (job: AgyPromptJob): AgyPromptRun;
  /** O PID é de um `agy acp` do Habblaud (rodando ou terminado há até OWN_PID_MEMORY_MS)? */
  isOwn(pid: number): boolean;
}

export interface AgyPromptRunnerOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  timeoutMs?: number;
  now?: () => number;
  requestPermission?: AgyAcpPermissionHandler;
}

/** Roda um turno em uma conversa fechada do Antigravity via `agy acp` (`session/resume`). */
export function createAgyPromptRunner(bin: string, opts: AgyPromptRunnerOptions = {}): AgyPromptRunner {
  const startTimeoutMs = opts.startTimeoutMs ?? AGY_ACP_START_TIMEOUT_MS;
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const running = new Set<number>();
  const ended = new Map<number, number>();

  const run = ((job: AgyPromptJob): AgyPromptRun => {
    const h = runAgyAcp(
      bin,
      { conversation: job.conversation, cwd: job.cwd, prompt: job.text, mode: job.mode },
      { env: opts.env, startTimeoutMs, timeoutMs, requestPermission: opts.requestPermission },
    );
    const pid = h.pid;
    if (pid !== undefined) {
      running.add(pid);
      void h.finished.finally(() => {
        running.delete(pid);
        ended.set(pid, now());
      });
    }
    const started: Promise<AgyPromptResult> = h.started.then((s) => (s.ok ? { ok: true } : { ok: false, error: s.error ?? tr('o agy falhou') }));
    return { started, finished: h.finished, ...(pid !== undefined ? { pid } : {}) };
  }) as AgyPromptRunner;

  run.isOwn = (pid) => {
    if (running.has(pid)) return true;
    const at = ended.get(pid);
    if (at === undefined) return false;
    if (now() - at < OWN_PID_MEMORY_MS) return true;
    ended.delete(pid);
    return false;
  };
  return run;
}
