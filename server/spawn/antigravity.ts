// Agentes do Antigravity começados pelo escritório (Novo agente, issue #37 / ACP, issue #111): uma conversa nova do
// `agy acp` (stdio JSON-RPC) na pasta escolhida. As instruções seguintes vão pela caixa de mensagens, também por
// `agy acp` (`session/resume`, messages/antigravity.ts).
//
// - `session/new` devolve o `sessionId` na hora (antes do turno terminar) e grava o transcript em
//   `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, que a AntigravitySource já lê;
// - quando o agy pede aprovação de ferramenta (`session/request_permission`), o protocolo encaminha ao
//   PermissionRegistry do Habblaud e aguarda a decisão do usuário no escritório;
// - o host (spawn/headless.ts) mantém a conversa no escritório entre os turnos e garante um turno por vez.
// Nunca usa `--dangerously-skip-permissions`, `--mode`, `--settings` nem `--model`.
import { tr } from '../../shared/i18n';
import { isAgyAcpMode, type AgyAcpMode } from '../../shared/permission-options';
import { AGY_ACP_START_TIMEOUT_MS, AGY_ACP_TURN_TIMEOUT_MS, runAgyAcp, type AgyAcpPermissionHandler } from './antigravity-acp';
import type { HeadlessHost, ManagedAgyMode } from './headless';
import type { HeadlessRun } from './headless-run';
import type { ProviderLauncher } from './spawn';

/** Prazo para o agy subir o servidor de linguagem e criar a sessão. */
export const AGY_START_TIMEOUT_MS = AGY_ACP_START_TIMEOUT_MS;

export type AgyStartRunner = (job: { cwd: string; prompt: string; mode?: AgyAcpMode }) => HeadlessRun;

export interface AgyStartRunnerOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  timeoutMs?: number;
  requestPermission?: AgyAcpPermissionHandler;
}

/** Roda `agy acp` (conversa nova) com o binário dado. */
export function createAgyStartRunner(bin: string, opts: AgyStartRunnerOptions = {}): AgyStartRunner {
  return (job) => {
    if (!job.prompt.trim()) {
      const error = tr('o Antigravity precisa de um pedido');
      return { started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) };
    }
    return runAgyAcp(
      bin,
      job,
      {
        env: opts.env,
        startTimeoutMs: opts.startTimeoutMs ?? AGY_START_TIMEOUT_MS,
        timeoutMs: opts.timeoutMs ?? AGY_ACP_TURN_TIMEOUT_MS,
        requestPermission: opts.requestPermission,
      },
    );
  };
}

/**
 * Lançador do Novo agente para o Antigravity: começa a conversa na pasta, espera `session/new` e entrega o turno ao
 * host. `home` = a pasta da conta do Antigravity CLI (para a fonte casar a conversa).
 */
export function createAgyLauncher(opts: { run: AgyStartRunner; home: () => string | undefined; host: HeadlessHost }): ProviderLauncher {
  return async (req) => {
    const home = opts.home();
    if (!home) return { ok: false, error: tr('a pasta do Antigravity CLI (~/.gemini/antigravity-cli) não foi encontrada') };
    const mode = isAgyAcpMode(req.permissionChoice) ? req.permissionChoice : 'default';
    const run = opts.run({ cwd: req.folder, prompt: req.prompt, mode });
    const s = await run.started;
    if (!s.ok) return { ok: false, error: s.error };
    opts.host.track('antigravity', s.id, { cwd: req.folder, home, agyMode: { desired: mode, active: mode } }, run, 'spawn');
    return { ok: true, how: 'cli' };
  };
}

/** Captura a escolha deste turno e só atualiza o modo ativo após a confirmação do ACP. */
export function runManagedAgyTurn<R extends { started: Promise<{ ok: boolean }> }>(
  launch: (mode: AgyAcpMode | undefined) => R,
  state: ManagedAgyMode | undefined,
  onApplied: () => void,
): R {
  const mode = state?.desired;
  const run = launch(mode);
  if (state && mode) {
    void run.started.then((result) => {
      if (!result.ok) return;
      state.active = mode;
      onApplied();
    });
  }
  return run;
}
