// Mensagens pelo escritório para as conversas do Antigravity CLI (`agy`): `agy --conversation=<id> --print=<texto>
// --output-format=json` retoma a conversa salva e roda um turno sem tela; os passos novos vão para o mesmo
// `brain/<id>/.system_generated/logs/transcript.jsonl` que a AntigravitySource já lê, então a resposta aparece no agente.
//
// Só com a conversa FECHADA (nenhum `agy` a mantém aberta: AntigravitySource.closedConversation). Com ela aberta num
// `agy` interativo, o turno do `-p` não aparece na tela e a sessão aberta grava os próprios passos com os mesmos
// números: o histórico bifurca (conferido no agy 1.5.20/1.5.21, issue #18). Por isso, um turno por vez por conversa.
//
// Nunca aprova ferramentas: sem --dangerously-skip-permissions, o modo sem tela nega sozinho o que precisaria de
// aprovação e conta em `denied_actions` (vira uma atividade no agente). Nunca muda a configuração do agy: sem
// --settings/--mode/--model, e com --disable-slash-commands (um texto que começa com "/" vira prompt, não comando).
// Sem shell (execFile), com prazo, argumentos com "=" (um texto que começa com "-" nunca vira opção).
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { tr } from '../../shared/i18n';
import { lastJson } from '../sources/antigravity/usage-cli';
import { isConversationId } from '../sources/antigravity/transcript';
import { firstLine } from './codex';

/** Sem erro neste tempo, o turno começou: a mensagem conta como entregue (o resto do turno segue sozinho). */
export const ACCEPT_MS = 3_000;
/** Limite do turno no agy (--print-timeout) e prazo do processo (um pouco acima, para o agy encerrar sozinho). */
export const PRINT_TIMEOUT_S = 60 * 60;
export const RUN_TIMEOUT_MS = (PRINT_TIMEOUT_S + 60) * 1_000;
/** PIDs dos `agy -p` que já terminaram continuam reconhecidos como do Habblaud por este tempo (hooks atrasados). */
export const OWN_PID_MEMORY_MS = 10 * 60_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const ERROR_MAX = 300;
const DENIED_MAX = 10;

export interface AgyPromptJob {
  /** Id da conversa (AgentInfo.sessionId do agente do Antigravity). */
  conversation: string;
  /** Pasta da conversa (AgentInfo.cwd): o turno roda nela, como quem retoma a conversa no terminal. */
  cwd: string;
  /** O texto como foi digitado. */
  text: string;
}

export type AgyPromptResult = { ok: true } | { ok: false; error: string };

/** Como o turno terminou: `denied` = ferramentas que precisariam de aprovação e o agy negou sozinho. */
export interface AgyPromptOutcome {
  ok: boolean;
  error?: string;
  denied: string[];
}

export interface AgyPromptRun {
  /** O turno começou (ok) ou o agy recusou logo de cara (ex.: conversa não encontrada). Nunca rejeita. */
  started: Promise<AgyPromptResult>;
  /** Fim do turno. Nunca rejeita. */
  finished: Promise<AgyPromptOutcome>;
}

export interface AgyPromptRunner {
  (job: AgyPromptJob): AgyPromptRun;
  /** O PID é de um `agy -p` do Habblaud (rodando ou terminado há até OWN_PID_MEMORY_MS)? */
  isOwn(pid: number): boolean;
}

/** Argumentos do `agy` (com "=": um texto que começa com "-" nunca vira uma opção). */
export function promptArgs(conversation: string, text: string): string[] {
  return [`--conversation=${conversation}`, `--print=${text}`, '--output-format=json', `--print-timeout=${PRINT_TIMEOUT_S}s`, '--disable-slash-commands'];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function cut(s: string): string {
  return s.length > ERROR_MAX ? `${s.slice(0, ERROR_MAX - 1)}…` : s;
}

/**
 * Saída JSON do `agy -p` -> como o turno terminou. `{status: "SUCCESS"}` = ok; senão o `error` do JSON. As ações
 * negadas vêm de `denied_actions[].display_name` (ou `.action`). Sem JSON: undefined.
 */
export function parseAgyPromptOutput(stdout: string): AgyPromptOutcome | undefined {
  const j = lastJson(stdout);
  if (!isObj(j) || typeof j.status !== 'string') return undefined;
  const denied: string[] = [];
  if (Array.isArray(j.denied_actions)) {
    for (const d of j.denied_actions) {
      if (denied.length >= DENIED_MAX || !isObj(d)) continue;
      const name = typeof d.display_name === 'string' && d.display_name.trim() ? d.display_name : d.action;
      if (typeof name === 'string' && name.trim() && !denied.includes(name.trim())) denied.push(name.trim().slice(0, 60));
    }
  }
  if (j.status === 'SUCCESS') return { ok: true, denied };
  const error = typeof j.error === 'string' && j.error.trim() ? cut(j.error.trim()) : tr('o agy terminou com {0}', [j.status.slice(0, 40)]);
  return { ok: false, error, denied };
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Roda `agy -p` na conversa com o binário dado. */
export function createAgyPromptRunner(bin: string, opts: { env?: NodeJS.ProcessEnv; acceptMs?: number; timeoutMs?: number; now?: () => number } = {}): AgyPromptRunner {
  const acceptMs = opts.acceptMs ?? ACCEPT_MS;
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const running = new Set<number>();
  const ended = new Map<number, number>();

  const fail = (error: string): AgyPromptRun => ({ started: Promise.resolve({ ok: false, error }), finished: Promise.resolve({ ok: false, error, denied: [] }) });

  const run = ((job: AgyPromptJob): AgyPromptRun => {
    if (!isConversationId(job.conversation)) return fail(tr('id de conversa do Antigravity inválido'));
    if (!isAbsolute(job.cwd) || !isDir(job.cwd)) return fail(tr('a pasta da conversa não existe mais ({0})', [job.cwd]));
    let resolveStarted!: (r: AgyPromptResult) => void;
    const started = new Promise<AgyPromptResult>((r) => (resolveStarted = r));
    const finished = new Promise<AgyPromptOutcome>((done) => {
      let pid: number | undefined;
      const end = (o: AgyPromptOutcome): void => {
        clearTimeout(timer);
        if (pid !== undefined) {
          running.delete(pid);
          ended.set(pid, now());
        }
        resolveStarted(o.ok ? { ok: true } : { ok: false, error: o.error ?? tr('o agy falhou') });
        done(o);
      };
      const timer = setTimeout(() => resolveStarted({ ok: true }), acceptMs);
      try {
        const child = execFile(
          bin,
          promptArgs(job.conversation, job.text),
          { cwd: job.cwd, env: opts.env ?? process.env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, windowsHide: true, encoding: 'utf8' },
          (err, stdout, stderr) => {
            const parsed = parseAgyPromptOutput(stdout ?? '');
            if (!err) return end(parsed ?? { ok: true, denied: [] });
            const e = err as NodeJS.ErrnoException & { killed?: boolean };
            if (e.killed) return end({ ok: false, error: tr('o agy não terminou o turno em {0} min', [Math.round(timeoutMs / 60_000)]), denied: parsed?.denied ?? [] });
            if (e.code === 'ENOENT' || e.code === 'EACCES') return end({ ok: false, error: tr('não consegui rodar o agy ({0})', [bin]), denied: [] });
            if (parsed && !parsed.ok) return end(parsed);
            end({ ok: false, error: firstLine(stderr) ?? tr('o agy falhou (código {0})', [String(e.code ?? '?')]), denied: parsed?.denied ?? [] });
          },
        );
        pid = child.pid;
        if (pid !== undefined) running.add(pid);
      } catch {
        // Argumento que não dá para passar a um processo (ex.: caractere NUL no texto).
        end({ ok: false, error: tr('a mensagem tem caracteres que não dá para mandar ao Antigravity'), denied: [] });
      }
    });
    return { started, finished };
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
