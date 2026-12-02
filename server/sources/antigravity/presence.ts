// Presença das sessões abertas do Antigravity CLI (`agy`): o `agy` mantém um FLOCK exclusivo em
// `<dir>/presence/<conversationId>.lock` enquanto a conversa está aberta e o libera ao fechar ou trocar de conversa
// (os arquivos `.lock` ficam no disco depois, então a existência sozinha não basta).
//
// No Linux (fora do Docker), lemos `/proc/locks` + `/proc/<pid>/fd` em modo estritamente somente leitura: nunca abre
// o `.lock` nem tenta adquirir `flock` (não interfere no `agy`) e compara o inode resolvido pelo fd (funciona em
// btrfs, onde `stat.dev` do subvolume difere do superbloco em `/proc/locks`). Em outros sistemas devolve `null`.
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isConversationId } from './transcript';

export const PRESENCE_DIR = 'presence';

const PROC_LOCK_RE = /^\d+:\s+(?:FLOCK|POSIX|OFDLCK)\s+(?:ADVISORY|MANDATORY)\s+WRITE\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/i;

/**
 * Extrai de `/proc/locks` os inodes com trava de escrita ativa por PID (`pid -> Set<inode>`).
 * Linhas bloqueadas (`->`) e travas de leitura ficam de fora.
 */
export function parseProcLocks(content: string): Map<number, Set<string>> {
  const byPid = new Map<number, Set<string>>();
  for (const line of content.split('\n')) {
    const m = PROC_LOCK_RE.exec(line.trim());
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let set = byPid.get(pid);
    if (!set) {
      set = new Set<string>();
      byPid.set(pid, set);
    }
    set.add(m[2]);
  }
  return byPid;
}

/** Existe o arquivo `presence/<conversationId>.lock` no disco? */
export function hasPresenceLockFile(accountDir: string, conversationId: string): boolean {
  try {
    return statSync(join(accountDir, PRESENCE_DIR, `${conversationId}.lock`)).isFile();
  } catch {
    return false;
  }
}

export interface PresenceReaderDeps {
  platform?: NodeJS.Platform;
  readProcLocks?: () => string;
  listFds?: (pid: number) => string[];
  readFdLink?: (pid: number, fd: string) => string;
  statInode?: (file: string) => string | undefined;
  isDir?: (dir: string) => boolean;
  canonicalPath?: (dir: string) => string;
}

function defaultIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultCanonical(p: string): string {
  try {
    return realpathSync(p).replace(/\/+$/, '');
  } catch {
    return posix.resolve(p).replace(/\/+$/, '');
  }
}

function defaultStatInode(file: string): string | undefined {
  try {
    return statSync(file, { bigint: true }).ino.toString();
  } catch {
    return undefined;
  }
}

/**
 * Devolve, para cada pasta de conta que tem `presence/`, o mapa `conversationId -> pid` das travas ativas.
 * Contas sem pasta `presence/` não entram no mapa retornado; devolve `null` fora do Linux ou se `/proc/locks`
 * estiver inacessível.
 */
export function readPresenceLocks(
  accountDirs: readonly string[],
  deps: PresenceReaderDeps = {},
): Map<string, Map<string, number>> | null {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return null;

  let rawLocks: string;
  try {
    rawLocks = deps.readProcLocks ? deps.readProcLocks() : readFileSync('/proc/locks', 'utf8');
  } catch {
    return null;
  }

  const isDir = deps.isDir ?? defaultIsDir;
  const canonical = deps.canonicalPath ?? defaultCanonical;
  const result = new Map<string, Map<string, number>>();
  const watched: Array<{ prefix: string; locks: Map<string, number> }> = [];

  for (const accDir of accountDirs) {
    const pDir = posix.join(accDir, PRESENCE_DIR);
    if (!isDir(pDir)) continue;
    const locks = new Map<string, number>();
    result.set(accDir, locks);
    watched.push({ prefix: `${canonical(pDir)}/`, locks });
  }
  if (!watched.length) return result;

  const byPid = parseProcLocks(rawLocks);
  if (!byPid.size) return result;

  const listFds = deps.listFds ?? ((pid: number) => readdirSync(`/proc/${pid}/fd`));
  const readFdLink = deps.readFdLink ?? ((pid: number, fd: string) => readlinkSync(`/proc/${pid}/fd/${fd}`));
  const statInode = deps.statInode ?? defaultStatInode;

  for (const [pid, inodes] of byPid) {
    let fds: string[];
    try {
      fds = listFds(pid);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = readFdLink(pid, fd);
      } catch {
        continue;
      }
      if (!target.endsWith('.lock')) continue;
      for (const w of watched) {
        if (!target.startsWith(w.prefix)) continue;
        const name = target.slice(w.prefix.length);
        if (name.includes('/')) continue;
        const convId = name.slice(0, -5);
        if (!isConversationId(convId)) continue;
        const ino = statInode(target);
        if (ino !== undefined && inodes.has(ino)) {
          w.locks.set(convId, pid);
        }
        break;
      }
    }
  }
  return result;
}
