#!/usr/bin/env node
// Hook do Habblaud para o Google Antigravity (App e CLI `agy`): `npm run antigravity:install` registra este script em
// ~/.gemini/config/hooks.json sob a chave "habblaud". Recebe o JSON do evento (camelCase) no stdin, envia para
// POST http://127.0.0.1:<porta>/api/antigravity/events e sempre imprime `{}` e sai com 0 (nunca trava nem bloqueia
// a sessão, mesmo se o Habblaud estiver fora do ar).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 4747;
export const CONFIG_FILE = 'antigravity-hook.json';
// Os eventos que antigravity:install registra (sem PreToolUse: o hook nunca entra nas regras de permissão do agy).
export const OBSERVED = new Set(['SessionStart', 'PreInvocation', 'PostToolUse', 'PostInvocation', 'Stop']);
const EVENT_TIMEOUT_MS = 1_500;
const STDIN_TIMEOUT_MS = 5_000;
const MAX_STDIN = 8 * 1024 * 1024;
const MAX_STRING = 8_000;
const MAX_BODY = 200_000;

const debug = process.env.HABBLAUD_HOOK_DEBUG === '1' ? (msg) => process.stderr.write(`[habblaud-antigravity] ${msg}\n`) : () => {};
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65_536;
const AGY_COMM_RE = /^agy(\.exe)?$/i;

/** Analisa a saída de `ps -eo pid=,ppid=,comm=` (macOS) em um mapa `pid -> { ppid, comm }`. */
export function parsePsTable(output) {
  const table = new Map();
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const ppid = Number.parseInt(m[2], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    table.set(pid, { ppid, comm: basename(m[3].trim()) });
  }
  return table;
}

/**
 * Sobe a árvore de processos a partir do pai do hook até achar o processo `agy` (pulando wrappers como sh/bash).
 * Só devolve um PID quando o nome do processo é `agy`, evitando associar a sessão a um shell passageiro ou ao
 * processo compartilhado do Antigravity App.
 */
export function findAgyPid(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const startPid = opts.ppid ?? process.ppid;
  if (!Number.isInteger(startPid) || startPid <= 1) return undefined;

  let inspect = opts.inspect;
  if (!inspect) {
    if (platform === 'linux') {
      inspect = (pid) => {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const open = raw.indexOf('(');
        const close = raw.lastIndexOf(')');
        if (open < 0 || close <= open) return undefined;
        const comm = raw.slice(open + 1, close);
        const fields = raw.slice(close + 2).split(' ');
        return { comm, ppid: Number.parseInt(fields[1] ?? '', 10) };
      };
    } else if (platform === 'darwin') {
      try {
        const out = execFileSync('ps', ['-eo', 'pid=,ppid=,comm='], {
          encoding: 'utf8',
          timeout: 200,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const table = parsePsTable(out);
        inspect = (pid) => table.get(pid);
      } catch {
        return undefined;
      }
    }
  }

  if (!inspect) return undefined;
  let cur = startPid;
  for (let depth = 0; depth < 8 && Number.isInteger(cur) && cur > 1; depth++) {
    let info;
    try {
      info = inspect(cur);
    } catch {
      return undefined;
    }
    if (!info) return undefined;
    if (typeof info.comm === 'string' && AGY_COMM_RE.test(info.comm)) return cur;
    if (!Number.isInteger(info.ppid) || info.ppid <= 1 || info.ppid === cur) return undefined;
    cur = info.ppid;
  }
  return undefined;
}

function absolutePathApi(p) {
  if (posix.isAbsolute(p)) return posix;
  if (win32.isAbsolute(p)) return win32;
  return undefined;
}

/** Porta do Habblaud: ~/.habblaud/antigravity-hook.json ({port}), senão HABBLAUD_PORT, senão 4747. */
export function readConfig(env = process.env) {
  const home = env.HOME || homedir();
  let file;
  try {
    file = JSON.parse(readFileSync(join(home, '.habblaud', CONFIG_FILE), 'utf8'));
  } catch {
    file = undefined;
  }
  const f = isObject(file) ? file : {};
  const filePort = Number(f.port);
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  return {
    port: validPort(filePort) ? filePort : validPort(envPort) ? envPort : DEFAULT_PORT,
  };
}

/** Pasta de dados do Antigravity (ex.: ~/.gemini/antigravity ou ~/.gemini/antigravity-cli) deduzida do transcriptPath. */
export function antigravityHomeOf(env, input) {
  const home = env.HOME || homedir();
  for (const candidate of [input?.transcriptPath, input?.artifactDirectoryPath]) {
    if (typeof candidate !== 'string') continue;
    const match = /^(.+)[\\/]brain[\\/][^\\/]+(?:[\\/].+)?$/.exec(candidate);
    if (!match) continue;
    const pathApi = absolutePathApi(match[1]);
    if (pathApi) return pathApi.resolve(match[1].trim().replace(/\$\{HOME\}|\$HOME\b/g, () => home));
  }
  const joinHome = absolutePathApi(home)?.join ?? join;
  return joinHome(home, '.gemini', 'antigravity');
}

export function accountOf(homeDir) {
  const basenameOf = absolutePathApi(homeDir)?.basename ?? basename;
  return basenameOf(homeDir) || homeDir;
}

export function trimInput(v, max = MAX_STRING, depth = 0) {
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) : v;
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => trimInput(x, max, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = trimInput(x, max, depth + 1);
  return out;
}

function fitBody(payload) {
  for (const max of [MAX_STRING, 1_500, 300]) {
    const json = JSON.stringify(max === MAX_STRING ? payload : { ...payload, event: trimInput(payload.event, max) });
    if (Buffer.byteLength(json) <= MAX_BODY) return json;
  }
  const ev = payload.event;
  return JSON.stringify({
    account: payload.account,
    antigravityHome: payload.antigravityHome,
    ...(payload.pid ? { pid: payload.pid } : {}),
    event: {
      hookEventName: ev.hookEventName,
      conversationId: ev.conversationId,
      cwd: ev.cwd,
      transcriptPath: ev.transcriptPath,
      modelName: ev.modelName,
      fullyIdle: ev.fullyIdle,
    },
  });
}

function readStdin(timeoutMs = STDIN_TIMEOUT_MS) {
  return new Promise((done) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (s) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(s);
    };
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString('utf8')), timeoutMs);
    process.stdin.on('data', (c) => {
      bytes += c.length;
      if (bytes <= MAX_STDIN) chunks.push(c);
    });
    process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => finish(''));
  });
}

export async function run(rawStdin, env = process.env, fetchImpl = fetch, pid = findAgyPid()) {
  let input;
  try {
    input = JSON.parse(rawStdin);
  } catch {
    debug('invalid stdin JSON');
    return;
  }
  if (!isObject(input) || typeof input.hookEventName !== 'string' || !OBSERVED.has(input.hookEventName)) return;

  const { port } = readConfig(env);
  const antigravityHome = antigravityHomeOf(env, input);
  const account = accountOf(antigravityHome);
  const validPid = Number.isInteger(pid) && pid > 1 ? pid : undefined;
  const body = fitBody({ account, antigravityHome, ...(validPid ? { pid: validPid } : {}), event: trimInput(input) });

  try {
    await fetchImpl(`http://127.0.0.1:${port}/api/antigravity/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(EVENT_TIMEOUT_MS),
    });
  } catch (err) {
    debug(`send failed: ${err?.message ?? err}`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const raw = await readStdin();
    await run(raw);
  } catch (err) {
    debug(`unexpected error: ${err?.message ?? err}`);
  }
  process.stdout.write('{}\n');
  process.exit(0);
}
