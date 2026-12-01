// Testes de ciclo de vida / presença do Antigravity (issue #30): travas em `presence/`, PID vindo do hook
// (`pidAlive`), fallback no Docker/App e `HABBLAUD_ANTIGRAVITY_TIMEOUT`.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { ANTIGRAVITY_SPEC } from '../../antigravity/http';
import { parseProviderEvent } from '../../hooks/events';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { parseProcLocks, readPresenceLocks } from './presence';
import { AntigravitySource, CLOSE_AFTER_MISSING_MS, RECENT_SESSION_MS, sessionTimeoutMs } from './source';
import { transcriptFileOf } from './transcript';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'habblaud-agy-pres-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const CONV_1 = '51f4f754-7eb6-4d38-8f25-2cf103529898';
const CONV_2 = 'ab903190-6425-495f-8e70-0b8f70fc77be';

function writeTranscript(agyDir: string, convId: string, repo: string, at: number, text = 'Oi'): string {
  const file = transcriptFileOf(agyDir, convId);
  mkdirSync(join(agyDir, 'brain', convId, '.system_generated', 'logs'), { recursive: true });
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(at).toISOString(),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(at + 100).toISOString(),
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(repo, 'index.ts')) } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(at + 200).toISOString(),
      content: 'Pronto',
    }),
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  const sec = at / 1000;
  utimesSync(file, sec, sec);
  return file;
}

function makeOffice(root: string, now: () => number) {
  const accounts = new AccountsService({ dirs: [], home: root, env: {}, onChange: () => {} });
  const office = new Office({
    names: new NameStore(join(root, 'names.json')),
    version: '1.2.0',
    startedAt: now(),
    now,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
  });
  return { accounts, office };
}

describe('presence.ts: leitura somente leitura de /proc/locks', () => {
  it('parseProcLocks extrai só travas WRITE ativas e ignora READ e linhas bloqueadas (->)', () => {
    const sample = [
      '1: POSIX  ADVISORY  READ 3321 00:23:19940279 0 EOF',
      '25: FLOCK  ADVISORY  WRITE 25023 00:23:20098578 0 EOF',
      '29: FLOCK  ADVISORY  WRITE 54020 00:23:20103099 0 EOF',
      '29: -> FLOCK  ADVISORY  WRITE 99999 00:23:20103099 0 EOF',
      '30: OFDLCK ADVISORY  WRITE 1234 00:1a:777 0 EOF',
      'lixo qualquer',
    ].join('\n');

    const byPid = parseProcLocks(sample);
    expect([...byPid.keys()].sort((a, b) => a - b)).toEqual([1234, 25023, 54020]);
    expect([...(byPid.get(54020) ?? [])]).toEqual(['20103099']);
    expect(byPid.has(3321)).toBe(false);
    expect(byPid.has(99999)).toBe(false);
  });

  it('readPresenceLocks devolve null fora do Linux ou se /proc/locks falhar', () => {
    expect(readPresenceLocks(['/a'], { platform: 'darwin' })).toBeNull();
    expect(readPresenceLocks(['/a'], { platform: 'win32' })).toBeNull();
    expect(
      readPresenceLocks(['/a'], {
        platform: 'linux',
        readProcLocks: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();
  });

  it('readPresenceLocks casa presence/<id>.lock por inode (btrfs-safe), ignora App sem presence/ e fds sem trava', () => {
    const cli = '/home/dev/.gemini/antigravity-cli';
    const app = '/home/dev/.gemini/antigravity';
    const activeLock = `${cli}/presence/${CONV_1}.lock`;
    const unlockedFile = `${cli}/presence/${CONV_2}.lock`;
    const deletedLock = `${cli}/presence/${CONV_2}.lock (deleted)`;

    const result = readPresenceLocks([app, cli], {
      platform: 'linux',
      isDir: (d) => d === `${cli}/presence`,
      canonicalPath: (d) => d,
      readProcLocks: () =>
        [
          '10: FLOCK  ADVISORY  WRITE 100 00:23:999 0 EOF', // root (EACCES)
          '25: FLOCK  ADVISORY  WRITE 54020 00:23:20103099 0 EOF', // agy ativo
          '26: FLOCK  ADVISORY  WRITE 54021 00:23:11111111 0 EOF', // outro arquivo
        ].join('\n'),
      listFds: (pid) => {
        if (pid === 100) throw new Error('EACCES');
        if (pid === 54020) return ['1', '16', '17', '18'];
        return ['5'];
      },
      readFdLink: (pid, fd) => {
        if (pid === 54020 && fd === '16') return activeLock;
        if (pid === 54020 && fd === '17') return unlockedFile;
        if (pid === 54020 && fd === '18') return deletedLock;
        return '/dev/null';
      },
      statInode: (file) => (file === activeLock ? '20103099' : file === unlockedFile ? '55555' : undefined),
    });

    expect(result).not.toBeNull();
    expect(result!.has(app)).toBe(false);
    expect([...(result!.get(cli)?.entries() ?? [])]).toEqual([[CONV_1, 54020]]);
  });
});

describe('AntigravitySource: encerramento por trava em presence/', () => {
  it('sai da sala assim que a trava é liberada, não ressuscita por mtime recente e reabre ao retomar', () => {
    const root = makeTmp();
    const cli = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(cli, 'presence'), { recursive: true });

    let now = Date.parse('2026-12-01T10:00:00Z');
    writeTranscript(cli, CONV_1, repo, now);
    writeFileSync(join(cli, 'presence', `${CONV_1}.lock`), '');

    const active = new Map<string, number>([[CONV_1, 54020]]);
    const { accounts, office } = makeOffice(root, () => now);
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [cli],
      env: {},
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => new Map([[cli, new Map(active)]]),
    });

    source.start();
    const agentId = `antigravity-cli:${CONV_1}`;
    expect(office.get(agentId)?.status).toBe('idle');
    expect(source.sources()[0].sessions).toBe(1);

    // Mesmo parado por mais de 30 min, continua presente enquanto a trava do agy estiver ativa.
    now += 45 * 60_000;
    source.poll();
    expect(office.get(agentId)?.status).toBe('idle');
    expect(source.sources()[0].sessions).toBe(1);

    // Usuário fecha o agy -> trava some. Primeiro poll inicia a folga CLOSE_AFTER_MISSING_MS; depois encerra.
    active.clear();
    now += 2_000;
    source.poll();
    expect(office.get(agentId)?.status).toBe('idle');

    now += CLOSE_AFTER_MISSING_MS + 500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);
    expect(['offline', 'done', undefined]).toContain(office.get(agentId)?.status);

    // Mesmo com transcript recente (mtime < 30 min), polls seguintes NÃO ressuscitam a conversa fechada.
    writeTranscript(cli, CONV_1, repo, now - 1_000, 'Último turno');
    now += 2_500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);

    // Usuário retoma a conversa (`agy --resume`): trava volta -> agente reentra na sala.
    active.set(CONV_1, 60000);
    now += 2_500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);
    expect(office.get(agentId)?.status).toBe('idle');

    source.stop();
  });

  it('no boot, conversa com presence/<id>.lock destravado não entra como fantasma mesmo com transcript recente', () => {
    const root = makeTmp();
    const cli = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(cli, 'presence'), { recursive: true });

    const now = Date.parse('2026-12-01T10:00:00Z');
    writeTranscript(cli, CONV_1, repo, now - 5_000);
    writeFileSync(join(cli, 'presence', `${CONV_1}.lock`), '');

    const { accounts, office } = makeOffice(root, () => now);
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [cli],
      env: {},
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => new Map([[cli, new Map()]]),
    });

    source.start();
    expect(source.sources()[0].sessions).toBe(0);
    expect(office.get(`antigravity-cli:${CONV_1}`)).toBeUndefined();
    source.stop();
  });
});

describe('AntigravitySource: encerramento por PID do hook e fallback', () => {
  it('fecha a sessão quando o PID informado pelo hook morre e não ressuscita sem escrita nova', () => {
    const root = makeTmp();
    const cli = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });

    let now = Date.parse('2026-12-01T10:00:00Z');
    writeTranscript(cli, CONV_1, repo, now);

    const alive = new Set<number>([7777]);
    const { accounts, office } = makeOffice(root, () => now);
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [cli],
      env: {},
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => null,
      isAlive: (pid) => alive.has(pid),
    });

    source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV_1, cwd: repo, fullyIdle: true }, { pid: 7777 });
    const agentId = `antigravity-cli:${CONV_1}`;
    expect(office.get(agentId)?.status).toBe('idle');

    // Enquanto o PID viver, fica na sala mesmo após 45 min sem atividade.
    now += 45 * 60_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);

    // Processo do agy encerra -> sai após a folga e não volta no poll seguinte.
    alive.delete(7777);
    now += 2_000;
    source.poll();
    now += CLOSE_AFTER_MISSING_MS + 500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);
    expect(['offline', 'done', undefined]).toContain(office.get(agentId)?.status);

    now += 2_500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);

    // Novo hook (sessão retomada em outro PID) reabre normalmente.
    alive.add(8888);
    source.applyHookEvent('antigravity-cli', { hookEventName: 'PreInvocation', conversationId: CONV_1, cwd: repo }, { pid: 8888 });
    expect(source.sources()[0].sessions).toBe(1);
    expect(office.get(agentId)?.status).toBe('working');

    source.stop();
  });

  it('mesmo PID em nova conversa (sem trava, ex.: macOS): SessionStart fecha a antiga na hora; outros eventos devolvem ao timeout', () => {
    const root = makeTmp();
    const cli = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });

    let now = Date.parse('2026-12-01T10:00:00Z');
    writeTranscript(cli, CONV_1, repo, now);
    writeTranscript(cli, CONV_2, repo, now);

    const alive = new Set<number>([5555]);
    const { accounts, office } = makeOffice(root, () => now);
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [cli],
      env: {},
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => null,
      isAlive: (pid) => alive.has(pid),
    });

    const id1 = `antigravity-cli:${CONV_1}`;
    const id2 = `antigravity-cli:${CONV_2}`;

    // 1) Troca via SessionStart (`/new` ou `/resume` no mesmo agy): fecha CONV_1 imediatamente.
    source.applyHookEvent('antigravity-cli', { hookEventName: 'PreInvocation', conversationId: CONV_1, cwd: repo }, { pid: 5555 });
    expect(office.get(id1)?.status).toBe('working');

    now += 5_000;
    source.applyHookEvent('antigravity-cli', { hookEventName: 'SessionStart', conversationId: CONV_2, cwd: repo }, { pid: 5555 });
    expect(['offline', 'done', undefined]).toContain(office.get(id1)?.status);
    expect(office.get(id2)?.status).toBe('idle');
    expect(source.sources()[0].sessions).toBe(1);

    // Poll seguinte não ressuscita CONV_1 mesmo com transcript recente.
    now += 2_500;
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);

    // 2) Dois eventos não-SessionStart com o mesmo PID: a conversa antiga volta ao timeout de inatividade (não fica presa 2 h).
    now += 5_000;
    source.applyHookEvent('antigravity-cli', { hookEventName: 'PreInvocation', conversationId: CONV_1, cwd: repo }, { pid: 5555 });
    expect(source.sources()[0].sessions).toBe(2);

    now += 2 * 60 * 60_000; // 2 horas depois, PID 5555 ainda vivo
    source.poll();
    expect(source.sources()[0].sessions).toBe(1);
    expect(office.get(id1)?.status).toBe('idle');
    expect(['offline', 'done', undefined]).toContain(office.get(id2)?.status);

    source.stop();
  });

  it('no Docker ignora PIDs/travas e usa HABBLAUD_ANTIGRAVITY_TIMEOUT no fallback', () => {
    expect(sessionTimeoutMs({})).toBe(RECENT_SESSION_MS);
    expect(sessionTimeoutMs({ HABBLAUD_ANTIGRAVITY_TIMEOUT: 'abc' })).toBe(RECENT_SESSION_MS);
    expect(sessionTimeoutMs({ HABBLAUD_ANTIGRAVITY_TIMEOUT: '0' })).toBe(RECENT_SESSION_MS);
    expect(sessionTimeoutMs({ HABBLAUD_ANTIGRAVITY_TIMEOUT: '15' })).toBe(60_000);
    expect(sessionTimeoutMs({ HABBLAUD_ANTIGRAVITY_TIMEOUT: '120' })).toBe(120_000);

    const root = makeTmp();
    const cli = join(root, '.gemini', 'antigravity-cli');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });

    let now = Date.parse('2026-12-01T10:00:00Z');
    writeTranscript(cli, CONV_1, repo, now);

    let locksCalled = false;
    let aliveCalled = false;
    const { accounts, office } = makeOffice(root, () => now);
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [cli],
      inDocker: true,
      env: { HABBLAUD_ANTIGRAVITY_TIMEOUT: '120' },
      home: root,
      pollMs: 60_000,
      now: () => now,
      readLocks: () => {
        locksCalled = true;
        return null;
      },
      isAlive: () => {
        aliveCalled = true;
        return false;
      },
    });

    source.applyHookEvent('antigravity-cli', { hookEventName: 'Stop', conversationId: CONV_1, cwd: repo, fullyIdle: true }, { pid: 9999 });
    now += 60_000;
    source.poll();
    expect(locksCalled).toBe(false);
    expect(aliveCalled).toBe(false);
    expect(source.sources()[0].sessions).toBe(1);

    now += 70_000;
    source.poll();
    expect(source.sources()[0].sessions).toBe(0);
    source.stop();
  });

  it('parseProviderEvent aceita pid válido e ignora valores inválidos', () => {
    expect(
      parseProviderEvent({ account: 'antigravity-cli', pid: 4242, event: { hookEventName: 'Stop', conversationId: CONV_1 } }, ANTIGRAVITY_SPEC),
    ).toMatchObject({ account: 'antigravity-cli', pid: 4242 });

    for (const bad of [0, 1, -5, 12.5, '4242', 99_999_999]) {
      const parsed = parseProviderEvent({ account: 'antigravity-cli', pid: bad, event: { hookEventName: 'Stop', conversationId: CONV_1 } }, ANTIGRAVITY_SPEC);
      expect(parsed.pid).toBeUndefined();
    }
  });
});
