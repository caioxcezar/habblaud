import { join, posix, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHookSpec, inspectInstalled, planInstall, planUninstall } from '../../scripts/antigravity-install';
import { hookCommand, hookPathProblem } from '../../scripts/codex-install';
import { antigravityDisabled, planAntigravityMounts, renderOverride } from '../../scripts/docker-up';

const hookMod = (await import(pathToFileURL(resolve('mod/habblaud-antigravity/hook.mjs')).href)) as {
  antigravityHomeOf: (env: NodeJS.ProcessEnv, input: Record<string, unknown>) => string;
  findAgyPid: (opts?: { platform?: NodeJS.Platform; ppid?: number; inspect?: (pid: number) => { comm: string; ppid: number } | undefined }) => number | undefined;
  parsePsTable: (output: string) => Map<number, { ppid: number; comm: string }>;
  run: (rawStdin: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, pid?: number) => Promise<void>;
};
const { antigravityHomeOf, findAgyPid, parsePsTable, run: runHook } = hookMod;
const CONVERSATION = '51f4f754-7eb6-4d38-8f25-2cf103529898';
const homes = [
  { platform: 'Linux', home: '/home/dev', paths: posix },
  { platform: 'Windows', home: 'C:\\Users\\Ana Maria', paths: win32 },
  { platform: 'Windows UNC', home: '\\\\server\\share\\dev', paths: win32 },
];

describe('antigravity hook & installer', () => {
  it.each(homes)('deduz antigravityHome para App e CLI ($platform)', ({ home, paths }) => {
    const env = { HOME: home };
    const app = paths.join(home, '.gemini', 'antigravity');
    const cli = paths.join(home, '.gemini', 'antigravity-cli');
    const artifactDirectoryPath = paths.join(cli, 'brain', CONVERSATION);
    const transcriptPath = paths.join(app, 'brain', CONVERSATION, '.system_generated', 'logs', 'transcript.jsonl');
    expect(antigravityHomeOf(env, { transcriptPath, artifactDirectoryPath })).toBe(app);
    expect(antigravityHomeOf(env, { transcriptPath: paths.join('relative', 'brain', CONVERSATION), artifactDirectoryPath })).toBe(cli);
    expect(antigravityHomeOf(env, {})).toBe(app);
  });

  it.each(homes)('envia o evento por POST e não quebra quando o servidor falha ($platform)', async ({ home, paths }) => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return { ok: true };
    }) as unknown as typeof fetch;

    const antigravityHome = paths.join(home, '.gemini', 'antigravity-cli');
    await runHook(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: CONVERSATION,
        transcriptPath: paths.join(antigravityHome, 'brain', CONVERSATION, '.system_generated', 'logs', 'transcript.jsonl'),
        fullyIdle: true,
      }),
      { HOME: home, HABBLAUD_PORT: '4848' },
      fakeFetch,
      4242,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('http://127.0.0.1:4848/api/antigravity/events');
    expect(sent[0].body).toMatchObject({ account: 'antigravity-cli', antigravityHome, pid: 4242 });

    // Falha de rede nunca rejeita
    await expect(
      runHook(JSON.stringify({ hookEventName: 'Stop' }), { HOME: home }, (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch, undefined),
    ).resolves.toBeUndefined();
  });

  it('findAgyPid sobe pelos wrappers de shell até achar o processo agy e ignora outros ancestrais', () => {
    const tree = new Map<number, { comm: string; ppid: number }>([
      [300, { comm: 'sh', ppid: 200 }],
      [200, { comm: 'agy', ppid: 100 }],
      [100, { comm: 'fish', ppid: 1 }],
      [400, { comm: 'Electron', ppid: 1 }],
    ]);
    expect(findAgyPid({ platform: 'linux', ppid: 300, inspect: (p) => tree.get(p) })).toBe(200);
    expect(findAgyPid({ platform: 'linux', ppid: 200, inspect: (p) => tree.get(p) })).toBe(200);
    expect(findAgyPid({ platform: 'linux', ppid: 400, inspect: (p) => tree.get(p) })).toBeUndefined();
    expect(findAgyPid({ platform: 'win32', ppid: 300 })).toBeUndefined();

    // Formato do `ps -eo pid=,ppid=,comm=` no macOS (uma única chamada):
    const macPs = parsePsTable(
      [
        '  100     1 /bin/zsh',
        '  200   100 /Users/dev/.local/bin/agy',
        '  300   200 /bin/sh',
        '  400     1 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
      ].join('\n'),
    );
    expect(findAgyPid({ platform: 'darwin', ppid: 300, inspect: (p) => macPs.get(p) })).toBe(200);
    expect(findAgyPid({ platform: 'darwin', ppid: 400, inspect: (p) => macPs.get(p) })).toBeUndefined();
  });

  it('planInstall / planUninstall preservam outros hooks e são idempotentes', () => {
    const cmd = 'node "/opt/habblaud/mod/habblaud-antigravity/hook.mjs"';
    const base = { 'my-linter': { PostToolUse: [{ matcher: 'edit_file', hooks: [{ command: './lint.sh' }] }] } };

    const p1 = planInstall(base, cmd);
    expect(p1.action).toBe('install');
    if (p1.action !== 'install') throw new Error('expected install');
    expect(p1.file['my-linter']).toEqual(base['my-linter']);
    expect(p1.file.habblaud).toEqual(buildHookSpec(cmd));
    expect(p1.file.habblaud).not.toHaveProperty('PreToolUse');
    expect(inspectInstalled(p1.file)).toEqual({ installed: true, command: cmd });

    // Idempotente
    expect(planInstall(p1.file, cmd).action).toBe('none');

    // Uninstall remove apenas habblaud
    const u1 = planUninstall(p1.file);
    expect(u1.action).toBe('uninstall');
    if (u1.action !== 'uninstall') throw new Error('expected uninstall');
    expect(u1.file).toEqual(base);
    expect(planUninstall(u1.file).action).toBe('none');
  });
});

describe('docker-up antigravity mounts', () => {
  it('monta somente brain/ (read-only) e escreve HABBLAUD_ANTIGRAVITY_DIRS e HABBLAUD_ACCOUNTS', () => {
    expect(antigravityDisabled({ HABBLAUD_ANTIGRAVITY: '0' })).toBe(true);
    expect(antigravityDisabled({})).toBe(false);

    const accounts = [
      { id: 'antigravity', provider: 'antigravity' as const, configDir: '/home/dev/.gemini/antigravity', short: 'A', name: 'Antigravity App', color: '#4aa8e8' },
      { id: 'antigravity-cli', provider: 'antigravity' as const, configDir: '/home/dev/.gemini/antigravity-cli', short: 'G', name: 'Antigravity CLI', color: '#5cc97b' },
    ];
    const dirs = accounts.map((a) => a.configDir);
    const brainDirs = dirs.map((dir) => join(dir, 'brain'));
    const mounts = planAntigravityMounts(dirs, accounts, (p) => (brainDirs.includes(p) ? p : undefined));
    expect(mounts).toHaveLength(2);
    expect(mounts[0].binds).toEqual([{ source: brainDirs[0], target: '/antigravity/antigravity/brain' }]);
    expect(mounts[1].binds).toEqual([{ source: brainDirs[1], target: '/antigravity/antigravity-cli/brain' }]);

    const yaml = renderOverride([], new Date('2026-11-30T00:00:00Z'), undefined, undefined, [], undefined, [], mounts);
    expect(yaml).toContain('HABBLAUD_ANTIGRAVITY_DIRS: "/antigravity/antigravity,/antigravity/antigravity-cli"');
    expect(yaml).toContain('\\"provider\\":\\"antigravity\\"');
    expect(yaml).toContain('target: "/antigravity/antigravity/brain"');
    expect(yaml).toContain('read_only: true');
  });
});

// Mesma regra do Codex (scripts/codex-install.ts, hookCommand): no Windows, aspas duplas só com espaço no caminho.
describe('antigravity-install no Windows (caminho com espaço)', () => {
  const win = (...parts: string[]) => parts.join(String.fromCharCode(92));
  const PLAIN = win('C:', 'Users', 'dev', 'habblaud', 'mod', 'habblaud-antigravity', 'hook.mjs');
  const SPACED = win('C:', 'Users', 'Ana Maria', 'habblaud', 'mod', 'habblaud-antigravity', 'hook.mjs');

  it('sem espaço, o comando da 1.2.0 (instalação existente fica como está); com espaço, aspas duplas e atualiza no lugar', () => {
    const v120 = 'node C:/Users/dev/habblaud/mod/habblaud-antigravity/hook.mjs';
    expect(hookCommand(PLAIN, win('C:', 'Program Files', 'nodejs', 'node.exe'), 'win32')).toBe(v120);
    const installed = planInstall({}, v120);
    if (installed.action !== 'install') throw new Error('expected install');
    expect(planInstall(installed.file, hookCommand(PLAIN, undefined, 'win32')).action).toBe('none');

    const spaced = hookCommand(SPACED, undefined, 'win32');
    expect(spaced).toBe('node "C:/Users/Ana Maria/habblaud/mod/habblaud-antigravity/hook.mjs"');
    const oldSpaced = planInstall({ outro: { Stop: [] } }, `node '${SPACED}'`);
    if (oldSpaced.action !== 'install') throw new Error('expected install');
    const upd = planInstall(oldSpaced.file, spaced);
    if (upd.action !== 'install') throw new Error('expected update');
    expect(upd.file.outro).toEqual({ Stop: [] });
    expect(inspectInstalled(upd.file)).toEqual({ installed: true, command: spaced });
    expect(hookPathProblem(SPACED, 'win32')).toBeUndefined();
    expect(hookPathProblem(win('C:', 'Users', 'Ana Maria', '%APPDATA%', 'hook.mjs'), 'win32')).toBeDefined();
    // Fora do Windows nada muda.
    expect(hookCommand('/opt/habblaud/mod/habblaud-antigravity/hook.mjs', undefined, 'linux')).toBe('node "/opt/habblaud/mod/habblaud-antigravity/hook.mjs"');
  });
});
