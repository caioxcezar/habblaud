// Agentes do Antigravity começados pelo escritório (Novo agente, issue #37): uma conversa nova do `agy` sem tela,
// `agy --print=<pedido> --output-format=stream-json` na pasta escolhida. As instruções seguintes vão pela caixa de
// mensagens, pelo entregador do agy da #18 (`agy --conversation <id> -p`, messages/antigravity.ts).
//
// Conferido no agy 1.5.21 (Linux):
// - o primeiro evento do `stream-json` é o `init`, com o `conversation_id` (uns 3 s depois de começar): dá para
//   devolver o agente na hora; o transcript vai para o mesmo `brain/<id>/.system_generated/logs/` que a fonte do
//   Antigravity já lê;
// - o `agy -p` segura a trava de presença (`presence/<id>.lock`) só durante o turno: depois, a conversa fica fechada,
//   que é justamente o caso em que o entregador da #18 é seguro. O host (spawn/headless.ts) a mantém no escritório
//   entre os turnos e garante um turno por vez (dois `-p` na mesma conversa bifurcariam o histórico);
// - o fim do turno é o evento `result`, com o mesmo formato do `--output-format json` (status, error,
//   denied_actions): o modo sem tela nega sozinho o que precisaria de aprovação, e isso vira atividade no agente.
// Nunca usa --dangerously-skip-permissions, --mode, --settings nem --model; --disable-slash-commands faz um pedido que
// começa com "/" virar prompt. Argumentos com "=" (um pedido que começa com "-" nunca vira opção). O Antigravity App
// fica de fora (não tem CLI): o `agy` sempre grava em ~/.gemini/antigravity-cli.
import { tr } from '../../shared/i18n';
import { parseAgyPromptOutput, PRINT_TIMEOUT_S, RUN_TIMEOUT_MS } from '../messages/antigravity';
import { isConversationId } from '../sources/antigravity/transcript';
import type { HeadlessHost } from './headless';
import { addDenied, cutError, runHeadless, type HeadlessRun, type HeadlessState } from './headless-run';
import type { ProviderLauncher } from './spawn';

/** Prazo para o agy dizer o id da conversa (ele sobe o servidor de linguagem antes). */
export const AGY_START_TIMEOUT_MS = 60_000;

/** Argumentos do `agy` para uma conversa nova sem tela. */
export function agyPrintArgs(prompt: string): string[] {
  return [`--print=${prompt}`, '--output-format=stream-json', `--print-timeout=${PRINT_TIMEOUT_S}s`, '--disable-slash-commands'];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Um evento do `agy -p --output-format stream-json`: init (id), result (fim do turno) e erro. */
export function parseAgyEvent(ev: Record<string, unknown>, state: HeadlessState): void {
  if (ev.event === 'init') {
    if (typeof ev.conversation_id === 'string' && isConversationId(ev.conversation_id)) state.id ??= ev.conversation_id;
  } else if (ev.event === 'result' && isObj(ev.result)) {
    const r = ev.result;
    if (!state.id && typeof r.conversation_id === 'string' && isConversationId(r.conversation_id)) state.id = r.conversation_id;
    const o = parseAgyPromptOutput(JSON.stringify(r));
    if (!o) return;
    for (const d of o.denied) addDenied(state, d);
    if (o.ok) state.done = true;
    else state.error = o.error;
  } else if (ev.event === 'error') {
    const msg = isObj(ev.error) ? ev.error.message : ev.message;
    if (typeof msg === 'string' && msg.trim()) state.error = cutError(msg);
  }
}

export type AgyStartRunner = (job: { cwd: string; prompt: string }) => HeadlessRun;

/** Roda `agy -p` (conversa nova) com o binário dado. */
export function createAgyStartRunner(bin: string, opts: { env?: NodeJS.ProcessEnv; startTimeoutMs?: number; timeoutMs?: number } = {}): AgyStartRunner {
  return (job) => {
    if (!job.prompt.trim()) {
      const error = tr('o Antigravity precisa de um pedido');
      return { started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) };
    }
    return runHeadless(bin, agyPrintArgs(job.prompt), {
      cwd: job.cwd,
      env: opts.env,
      startTimeoutMs: opts.startTimeoutMs ?? AGY_START_TIMEOUT_MS,
      timeoutMs: opts.timeoutMs ?? RUN_TIMEOUT_MS,
      parse: parseAgyEvent,
      label: 'agy',
    });
  };
}

/**
 * Lançador do Novo agente para o Antigravity: começa a conversa na pasta, espera o `init` e entrega o turno ao host.
 * `home` = a pasta da conta do Antigravity CLI (para a fonte casar a conversa).
 */
export function createAgyLauncher(opts: { run: AgyStartRunner; home: () => string | undefined; host: HeadlessHost }): ProviderLauncher {
  return async (req) => {
    const home = opts.home();
    if (!home) return { ok: false, error: tr('a pasta do Antigravity CLI (~/.gemini/antigravity-cli) não foi encontrada') };
    const run = opts.run({ cwd: req.folder, prompt: req.prompt });
    const s = await run.started;
    if (!s.ok) return { ok: false, error: s.error };
    opts.host.track('antigravity', s.id, { cwd: req.folder, home }, run, 'spawn');
    return { ok: true, how: 'cli' };
  };
}
