import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveClaudeLaunch } from './claude-bin';
import { makeAsyncClaudeRunner, makeClaudeRunner } from './mod/core';
import { fakeNpmClaude } from './test/claude-launcher';
import { tempDir } from './test/fixtures';

describe.runIf(process.platform === 'win32')('lançadores do Claude no Windows', () => {
  it('roda o cli.js via Node nos dois runners de mods, com PATH e ambiente da conta', async ({ onTestFinished }) => {
    const { dir, cleanup } = tempDir('hb-npm ação-');
    onTestFinished(cleanup);
    fakeNpmClaude(dir, 'console.log(JSON.stringify([process.env.CLAUDE_CONFIG_DIR, ...process.argv.slice(2)]))');
    const account = join(dir, 'conta de teste');
    const env = { Path: `"${dir}";${dirname(process.execPath)}`, Pathext: '.EXE;.CMD', CLAUDE_CONFIG_DIR: account };
    const args = ['plugin', 'marketplace', 'add', join(dir, '100% & ação')];
    for (const result of [makeClaudeRunner()(args, env), await makeAsyncClaudeRunner()(args, env)]) {
      expect(result).toMatchObject({ code: 0, stderr: '' });
      expect(JSON.parse(result.stdout)).toEqual([account, ...args]);
    }
  });

  it('resolve o .bunx para o .exe e preserva argv no processo nativo', async ({ onTestFinished }) => {
    const { dir, cleanup } = tempDir('hb-bun ação-');
    onTestFinished(cleanup);
    const bin = join(dir, 'bin', 'claude.exe');
    const target = join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    mkdirSync(dirname(bin), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(bin, '');
    copyFileSync(process.execPath, target);
    const metadata = join(dirname(bin), 'claude.bunx');
    writeFileSync(metadata, 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"\0\uab30', 'utf16le');
    const value = 'ação "Q" | 100%\r\nlinha dois \\';
    const args = ['-p', 'JSON.stringify(process.argv[1])', value];
    expect(resolveClaudeLaunch(bin, args)).toEqual({ file: target, args });
    const result = await makeAsyncClaudeRunner(bin)(args, process.env);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(result.stdout)).toBe(value);
    writeFileSync(metadata, `${target}"\0\uab38`, 'utf16le');
    expect(resolveClaudeLaunch(bin, args)).toEqual({ file: target, args });
    rmSync(target);
    expect(() => resolveClaudeLaunch(bin, args)).toThrow(/incompleto/);
  });

  it('reconhece o .bunx de um cli.js com shebang simples de Node', async ({ onTestFinished }) => {
    const { dir, cleanup } = tempDir('hb-bun node-');
    onTestFinished(cleanup);
    const rel = 'node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const bin = join(dir, 'bin', 'claude.exe');
    mkdirSync(dirname(bin), { recursive: true });
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(bin, '');
    writeFileSync(join(dir, rel), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const lengthsAndFlags = String.fromCharCode((rel.length + 1) * 2, 0, 10, 0, 0xab37);
    writeFileSync(join(dir, 'bin', 'claude.bunx'), `${rel}"\0node ${lengthsAndFlags}`, 'utf16le');
    const args = ['ação', 'duas\nlinhas'];
    const result = await makeAsyncClaudeRunner(bin)(args, process.env);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it('recusa batch desconhecido sem abrir um processo', async ({ onTestFinished }) => {
    const { dir, cleanup } = tempDir();
    onTestFinished(cleanup);
    const file = join(dir, 'custom.bat');
    writeFileSync(file, '@echo off\r\n');
    const expected = { code: null, stdout: '', stderr: '', error: expect.stringContaining('Informe o executável real') };
    expect(makeClaudeRunner(file)(['--version'], process.env)).toEqual(expected);
    expect(await makeAsyncClaudeRunner(file)(['--version'], process.env)).toEqual(expected);
  });
});
