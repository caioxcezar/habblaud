// Uso do Antigravity sem o agy aberto: de tempos em tempos o servidor roda `agy -p /usage --output-format json` e grava
// as cotas no MESMO arquivo que o statusline do agy grava (mod/habblaud-antigravity/statusline.mjs), que a
// AntigravitySource já lê. O `/usage` é um comando local do agy: o resultado traz `num_turns: 0` e 0 tokens (conferido
// no agy 1.5.20), então não gasta cota nem chama o modelo, e funciona mesmo com o limite esgotado.
//
// Sem shell (execFile), com prazo, uma execução por vez, na pasta temporária do sistema. Do JSON só ficam id,
// restante e data de renovação de cada cota (mais o nome de cada grupo de modelos); descrições e o resto são
// descartados. Só fora do Docker (o container não enxerga o agy do host). HABBLAUD_AGY_USAGE_POLL=0 desliga.
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { errMsg, log } from '../../log';
import { tr } from '../../../shared/i18n';

/** De quanto em quanto tempo rodar o `/usage` (padrão 5 min; nunca menos que 1 min). */
export const DEFAULT_POLL_S = 300;
export const MIN_POLL_S = 60;
/** Prazo de uma execução (o `--print-timeout` do agy fica abaixo dele). */
export const RUN_TIMEOUT_MS = 45_000;
export const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '30s'];
const MAX_OUTPUT = 512 * 1024;
const MAX_BUCKETS = 12;

function canExecute(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Binário do agy: HABBLAUD_AGY_BIN (caminho de um executável), senão `agy` no PATH, senão o lugar onde o instalador
 * oficial o põe (`%LOCALAPPDATA%\agy\bin\agy.exe` no Windows, `~/.local/bin/agy` fora dele). undefined = não achou.
 */
export function findAgyBin(
  env: NodeJS.ProcessEnv,
  home: string = env.HOME || homedir(),
  isExecutable: (p: string) => boolean = canExecute,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const explicit = env.HABBLAUD_AGY_BIN?.trim();
  if (explicit) return isExecutable(explicit) ? explicit : undefined;
  const name = platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (!dir || !isAbsolute(dir)) continue;
    const p = join(dir, name);
    if (isExecutable(p)) return p;
  }
  const fallback = platform === 'win32' ? join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe') : join(home, '.local', 'bin', 'agy');
  return isExecutable(fallback) ? fallback : undefined;
}

/** HABBLAUD_AGY_USAGE_POLL (segundos): ausente ou inválido = 300; 0 = desligado; abaixo de 60 vira 60. */
export function usagePollSeconds(env: NodeJS.ProcessEnv): number {
  const raw = env.HABBLAUD_AGY_USAGE_POLL?.trim();
  if (!raw) return DEFAULT_POLL_S;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_POLL_S;
  if (n === 0) return 0;
  return Math.max(MIN_POLL_S, Math.round(n));
}

export interface QuotaBody {
  fetchedAt: number;
  quota: Record<string, { remaining_fraction: number; reset_time?: string }>;
  /** Nome de cada grupo de modelos, pelo prefixo do id da cota (ex.: {"3p": "Claude and GPT models"}). */
  groupNames?: Record<string, string>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** O JSON do agy (a última linha que é um objeto JSON, caso venha algum aviso antes). */
export function lastJson(stdout: string): unknown {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch {
      // linha que não é JSON inteiro: tenta a anterior
    }
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

/**
 * Saída de `agy -p /usage --output-format json` -> o corpo do arquivo de cota ({fetchedAt, quota, groupNames}).
 * Lê `command.data.groups[].buckets[]` ({id, remaining_fraction, reset_time}). Sem nenhuma cota com número ->
 * undefined (inclusive se o comando não foi o `usage`).
 */
export function parseAgyUsage(stdout: string, now: number): QuotaBody | undefined {
  const j = lastJson(stdout);
  if (!isObj(j) || !isObj(j.command) || j.command.name !== 'usage' || !isObj(j.command.data)) return undefined;
  const groups = j.command.data.groups;
  if (!Array.isArray(groups)) return undefined;
  const quota: QuotaBody['quota'] = {};
  const groupNames: Record<string, string> = {};
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.buckets)) continue;
    for (const b of g.buckets) {
      if (Object.keys(quota).length >= MAX_BUCKETS) break;
      if (!isObj(b) || typeof b.id !== 'string' || !b.id || b.id.length > 40) continue;
      if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
      const bucket: { remaining_fraction: number; reset_time?: string } = { remaining_fraction: b.remaining_fraction };
      if (typeof b.reset_time === 'string' && b.reset_time.length <= 40) bucket.reset_time = b.reset_time;
      quota[b.id] = bucket;
      const prefix = b.id.replace(/[-_](5h|weekly)$/i, '');
      if (typeof g.name === 'string' && g.name.trim() && !groupNames[prefix]) groupNames[prefix] = g.name.trim().slice(0, 60);
    }
  }
  if (!Object.keys(quota).length) return undefined;
  const body: QuotaBody = { fetchedAt: now, quota };
  if (Object.keys(groupNames).length) body.groupNames = groupNames;
  return body;
}

/** Grava o arquivo de cota com troca atômica (o leitor nunca vê um arquivo pela metade). */
export function writeQuotaFile(file: string, body: QuotaBody): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

export type AgyRunner = (bin: string, args: string[]) => Promise<string>;

/** Roda o agy sem shell, com prazo e saída limitada. Rejeita com a mensagem do erro. */
export const runAgy: AgyRunner = (bin, args) =>
  new Promise((done, fail) => {
    execFile(bin, args, { cwd: tmpdir(), timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        fail(new Error(e.killed ? tr('o agy não respondeu em {0} s', [Math.round(RUN_TIMEOUT_MS / 1_000)]) : errMsg(err)));
      } else done(stdout);
    });
  });

export interface AgyUsagePollerOptions {
  bin: string;
  /** O arquivo de cota (o mesmo que a AntigravitySource lê). */
  file: string;
  pollMs: number;
  now?: () => number;
  run?: AgyRunner;
}

/** Roda o `/usage` do agy agora e a cada `pollMs`, uma execução por vez, e grava as cotas no arquivo. */
export class AgyUsagePoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private stopped = false;

  constructor(private readonly opts: AgyUsagePollerOptions) {}

  start(): void {
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.opts.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Uma leitura. true = gravou cotas novas. Nunca rejeita; falha vai para o log (uma vez por motivo). */
  async runOnce(): Promise<boolean> {
    if (this.busy || this.stopped) return false;
    this.busy = true;
    try {
      const stdout = await (this.opts.run ?? runAgy)(this.opts.bin, USAGE_ARGS);
      const body = parseAgyUsage(stdout, (this.opts.now ?? Date.now)());
      if (!body) {
        log.warnOnce('agy-usage:parse', tr('Antigravity: o /usage do agy não trouxe cotas (formato novo?); o cartão segue com a última leitura.'));
        return false;
      }
      if (this.stopped) return false;
      writeQuotaFile(this.opts.file, body);
      log.clearOnce('agy-usage:parse');
      return true;
    } catch (err) {
      log.warnOnce(`agy-usage:${errMsg(err)}`, tr('Antigravity: não consegui ler o /usage do agy ({0}).', [errMsg(err)]));
      return false;
    } finally {
      this.busy = false;
    }
  }
}
