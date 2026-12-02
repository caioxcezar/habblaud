// Testes do serviço de instalação/gerenciamento de plugins no servidor (server/mod/stage.ts, service.ts, http.ts).
// Usa HOME, pasta de pacote e CLI FALSOS em diretório temporário (nunca chama o `claude` de verdade).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AsyncClaudeRunner } from '../mod/core';
import { modRequestProblem } from '../mod/http';
import { ModBusyError, ModService } from '../mod/service';
import { hasBundledMod, readMarketplaceVersion, stableModDir, syncStableMod } from '../mod/stage';
import { tempDir } from './fixtures';

function makeFakeBundle(root: string, version: string): void {
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'habblaud', version }));
  for (const name of ['habblaud', 'habblaud-permissoes', 'habblaud-mensagens']) {
    mkdirSync(join(root, 'mod', name, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'mod', name, 'hooks'), { recursive: true });
    mkdirSync(join(root, 'mod', name, 'tests'), { recursive: true });
    writeFileSync(join(root, 'mod', name, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }));
    writeFileSync(join(root, 'mod', name, 'hooks', 'hooks.json'), '{}');
    writeFileSync(join(root, 'mod', name, 'tests', 'dummy.test.ts'), '// skipped');
  }
}

describe('server/mod/stage', () => {
  let tmp = '';
  let cleanup = () => {};
  beforeEach(() => {
    const t = tempDir('habblaud-mod-stage-');
    tmp = t.dir;
    cleanup = t.cleanup;
  });
  afterEach(() => {
    cleanup();
  });

  it('resolve stableModDir respeitando HABBLAUD_MOD_DIR, XDG_DATA_HOME e fallback da plataforma', () => {
    expect(stableModDir({ HABBLAUD_MOD_DIR: '/custom/mod' }, '/home/u', 'linux')).toBe(resolve('/custom/mod'));
    expect(stableModDir({ XDG_DATA_HOME: tmp }, tmp, 'linux')).toBe(join(tmp, 'habblaud', 'mod'));
    expect(stableModDir({}, tmp, 'linux')).toBe(join(tmp, '.local', 'share', 'habblaud', 'mod'));
    expect(stableModDir({}, tmp, 'darwin')).toBe(join(tmp, 'Library', 'Application Support', 'habblaud', 'mod'));
    expect(stableModDir({ LOCALAPPDATA: tmp }, '/Users/u', 'win32')).toBe(join(tmp, 'habblaud', 'mod'));
  });

  it('copia atomicamente o marketplace e os três plugins, pulando tests/ e limpando versões antigas', () => {
    const src1 = join(tmp, 'src-1.4.0');
    const src2 = join(tmp, 'src-1.5.0');
    const target = join(tmp, 'data', 'habblaud', 'mod');
    makeFakeBundle(src1, '1.4.0');
    makeFakeBundle(src2, '1.5.0');

    expect(hasBundledMod(src1)).toBe(true);
    expect(hasBundledMod(join(tmp, 'empty'))).toBe(false);

    // Resto de uma tentativa interrompida anterior.
    mkdirSync(`${target}.staging-999-1`, { recursive: true });

    const r1 = syncStableMod(src1, target);
    expect(r1.version).toBe('1.4.0');
    expect(readMarketplaceVersion(target)).toBe('1.4.0');
    expect(existsSync(join(target, 'mod', 'habblaud', 'hooks', 'hooks.json'))).toBe(true);
    expect(existsSync(join(target, 'mod', 'habblaud', 'tests'))).toBe(false);
    expect(existsSync(`${target}.staging-999-1`)).toBe(false);

    // Atualização atômica para a versão 1.5.0.
    const r2 = syncStableMod(src2, target);
    expect(r2.version).toBe('1.5.0');
    expect(readMarketplaceVersion(target)).toBe('1.5.0');
    const manifest = JSON.parse(readFileSync(join(target, 'mod', 'habblaud', '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string };
    expect(manifest.version).toBe('1.5.0');
  });
});

describe('server/mod/service', () => {
  let tmp = '';
  let cleanup = () => {};
  let home = '';
  let accountDir = '';
  let bundleDir = '';
  let stableDir = '';

  beforeEach(() => {
    const t = tempDir('habblaud-mod-svc-');
    tmp = t.dir;
    cleanup = t.cleanup;
    home = join(tmp, 'home');
    accountDir = join(home, '.claude');
    bundleDir = join(tmp, 'app-resources');
    stableDir = join(tmp, 'xdg', 'habblaud', 'mod');
    mkdirSync(join(accountDir, 'projects'), { recursive: true });
    makeFakeBundle(bundleDir, '1.4.0');
  });

  afterEach(() => {
    cleanup();
  });

  function makeFakeCli(opts: { version?: string; missing?: boolean; initialPlugins?: Array<{ id: string; version: string; enabled?: boolean }>; initialMarketplace?: string } = {}) {
    const calls: string[][] = [];
    let marketplacePath = opts.initialMarketplace;
    const plugins = new Map<string, { id: string; version: string; scope: string; enabled: boolean; errors: string[] }>();
    for (const p of opts.initialPlugins ?? []) {
      plugins.set(p.id, { id: p.id, version: p.version, scope: 'user', enabled: p.enabled ?? true, errors: [] });
    }
    const runner: AsyncClaudeRunner = async (args) => {
      calls.push(args);
      if (opts.missing) return { code: null, stdout: '', stderr: '', error: 'o comando "claude" não foi encontrado no PATH' };
      if (args[0] === '--version') return { code: 0, stdout: `${opts.version ?? '2.1.300'} (Claude Code)\n`, stderr: '' };
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
        const list = marketplacePath ? [{ name: 'habblaud', source: 'directory', path: marketplacePath }] : [];
        return { code: 0, stdout: JSON.stringify(list), stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
        marketplacePath = args[3];
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') {
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'remove') {
        marketplacePath = undefined;
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'list') {
        return { code: 0, stdout: JSON.stringify([...plugins.values()]), stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'install') {
        const ver = marketplacePath ? readMarketplaceVersion(marketplacePath) ?? '1.4.0' : '1.4.0';
        plugins.set(args[2], { id: args[2], version: ver, scope: 'user', enabled: true, errors: [] });
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'update') {
        const cur = plugins.get(args[2]);
        if (cur) cur.version = marketplacePath ? readMarketplaceVersion(marketplacePath) ?? '1.4.0' : '1.4.0';
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'uninstall') {
        plugins.delete(args[2]);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected: ${args.join(' ')}` };
    };
    return { runner, calls, getMarketplace: () => marketplacePath, getPlugins: () => [...plugins.values()] };
  }

  it('recusa instalar quando claude não está no PATH ou tem versão anterior à 2.1.287', async () => {
    const missingCli = makeFakeCli({ missing: true });
    const svc1 = new ModService({ rootDir: bundleDir, version: '1.4.0', home, env: {}, stableDir, accounts: () => [accountDir], makeRunner: () => missingCli.runner });
    const st1 = await svc1.status();
    expect(st1.claudeFound).toBe(false);
    expect(st1.claudeSupported).toBe(false);
    const res1 = await svc1.install();
    expect(res1.ok).toBe(false);
    expect(existsSync(stableDir)).toBe(false);

    const oldCli = makeFakeCli({ version: '2.1.200' });
    const svc2 = new ModService({ rootDir: bundleDir, version: '1.4.0', home, env: {}, stableDir, accounts: () => [accountDir], makeRunner: () => oldCli.runner });
    const st2 = await svc2.status();
    expect(st2.claudeFound).toBe(true);
    expect(st2.claudeSupported).toBe(false);
    const res2 = await svc2.install();
    expect(res2.ok).toBe(false);
    expect(existsSync(stableDir)).toBe(false);
  });

  it('copia para a pasta estável, instala respeitando opt-in de habblaud-mensagens e desinstala', async () => {
    const cli = makeFakeCli();
    const svc = new ModService({ rootDir: bundleDir, version: '1.4.0', home, env: {}, stableDir, accounts: () => [accountDir], makeRunner: () => cli.runner });

    // Instala sem habblaud-mensagens (padrão seguro da interface).
    const r1 = await svc.install({ permissions: true, messages: false });
    expect(r1.ok).toBe(true);
    expect(r1.reloadNeeded).toBe(true);
    expect(cli.getMarketplace()).toBe(stableDir);
    expect(cli.getPlugins().map((p) => p.id).sort()).toEqual(['habblaud-permissoes@habblaud', 'habblaud@habblaud']);

    // Agora com consentimento explícito para habblaud-mensagens.
    const r2 = await svc.install({ permissions: true, messages: true });
    expect(r2.ok).toBe(true);
    expect(cli.getPlugins().map((p) => p.id).sort()).toEqual(['habblaud-mensagens@habblaud', 'habblaud-permissoes@habblaud', 'habblaud@habblaud']);

    // Desinstalação pela interface.
    const r3 = await svc.uninstall();
    expect(r3.ok).toBe(true);
    expect(cli.getPlugins()).toEqual([]);
    expect(cli.getMarketplace()).toBeUndefined();
  });

  it('autoUpdateOnBoot atualiza a cópia estável e os plugins já instalados quando a versão do app sobe', async () => {
    syncStableMod(bundleDir, stableDir);
    const cli = makeFakeCli({
      initialMarketplace: stableDir,
      initialPlugins: [{ id: 'habblaud@habblaud', version: '1.4.0' }],
    });

    // Simula nova versão do app (1.5.0).
    makeFakeBundle(bundleDir, '1.5.0');
    const svc = new ModService({ rootDir: bundleDir, version: '1.5.0', home, env: {}, stableDir, accounts: () => [accountDir], makeRunner: () => cli.runner });
    await svc.autoUpdateOnBoot();

    expect(readMarketplaceVersion(stableDir)).toBe('1.5.0');
    expect(cli.getPlugins()).toEqual([expect.objectContaining({ id: 'habblaud@habblaud', version: '1.5.0' })]);
  });

  it('bloqueia install/update/uninstall com ModBusyError (409) enquanto autoUpdateOnBoot está em andamento', async () => {
    syncStableMod(bundleDir, stableDir);
    const cli = makeFakeCli({
      initialMarketplace: stableDir,
      initialPlugins: [{ id: 'habblaud@habblaud', version: '1.4.0' }],
    });

    makeFakeBundle(bundleDir, '1.5.0');

    let entered!: () => void;
    const onEnter = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pausedOnce = false;
    const gatedRunner: AsyncClaudeRunner = async (args, env) => {
      if (!pausedOnce) {
        pausedOnce = true;
        entered();
        await gate;
      }
      return cli.runner(args, env);
    };

    const svc = new ModService({ rootDir: bundleDir, version: '1.5.0', home, env: {}, stableDir, accounts: () => [accountDir], makeRunner: () => gatedRunner });
    const boot = svc.autoUpdateOnBoot();
    await onEnter;

    await expect(svc.install()).rejects.toMatchObject({ status: 409 });
    await expect(svc.install()).rejects.toBeInstanceOf(ModBusyError);
    await expect(svc.update()).rejects.toBeInstanceOf(ModBusyError);
    await expect(svc.uninstall()).rejects.toBeInstanceOf(ModBusyError);
    // Outra chamada concorrente a autoUpdateOnBoot ignora ModBusyError silenciosamente.
    await expect(svc.autoUpdateOnBoot()).resolves.toBeUndefined();

    release();
    await boot;

    expect(readMarketplaceVersion(stableDir)).toBe('1.5.0');
    expect(cli.getPlugins()).toEqual([expect.objectContaining({ id: 'habblaud@habblaud', version: '1.5.0' })]);
    // Trava liberada após o término do autoUpdateOnBoot.
    const after = await svc.update();
    expect(after.ok).toBe(true);
  });
});

describe('server/mod/http guard', () => {
  const fakeReq = (overrides: { addr?: string; host?: string; origin?: string; site?: string } = {}): IncomingMessage =>
    ({
      socket: { remoteAddress: overrides.addr ?? '127.0.0.1' },
      headers: {
        host: overrides.host ?? '127.0.0.1:4747',
        ...(overrides.origin ? { origin: overrides.origin } : {}),
        ...(overrides.site ? { 'sec-fetch-site': overrides.site } : {}),
      },
    }) as unknown as IncomingMessage;

  it('aceita loopback com Host local e mesma origem, e recusa conexões ou origens externas', () => {
    expect(modRequestProblem(fakeReq())).toBeNull();
    expect(modRequestProblem(fakeReq({ host: 'localhost:4747', origin: 'http://localhost:4747', site: 'same-origin' }))).toBeNull();
    expect(modRequestProblem(fakeReq({ addr: '192.168.1.50' }))).not.toBeNull();
    expect(modRequestProblem(fakeReq({ host: 'evil.example' }))).not.toBeNull();
    expect(modRequestProblem(fakeReq({ origin: 'http://evil.example' }))).not.toBeNull();
    expect(modRequestProblem(fakeReq({ site: 'cross-site' }))).not.toBeNull();
    expect(modRequestProblem(fakeReq({ site: 'same-site' }))).not.toBeNull();
  });
});
