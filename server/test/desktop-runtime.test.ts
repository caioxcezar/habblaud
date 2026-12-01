// scripts/desktop-runtime.ts: o que vai para o app desktop rodar o terminal interativo (#60).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KEEP_FILE, planRuntime, stageRuntime } from '../../scripts/desktop-runtime';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Uma node_modules falsa com os arquivos dados (conteúdo = o próprio caminho). */
function fakeModules(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'habblaud-runtime-'));
  dirs.push(root);
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), f);
  }
  return root;
}

const XTERM = [
  '@xterm/headless/package.json',
  '@xterm/headless/lib-headless/xterm-headless.js',
  '@xterm/headless/lib-headless/xterm-headless.js.map',
  '@xterm/headless/typings/xterm-headless.d.ts',
  '@xterm/addon-serialize/package.json',
  '@xterm/addon-serialize/lib/addon-serialize.js',
  '@xterm/addon-serialize/src/SerializeAddon.ts',
];
const PTY_JS = [
  'node-pty/package.json',
  'node-pty/LICENSE',
  'node-pty/lib/index.js',
  'node-pty/lib/index.js.map',
  'node-pty/lib/unixTerminal.test.js',
  'node-pty/lib/conpty_console_list_agent.js',
  'node-pty/lib/worker/conoutSocketWorker.js',
  'node-pty/src/unix/pty.cc',
  'node-pty/binding.gyp',
];

describe('desktop-runtime: planRuntime', () => {
  it('Linux compilado: o JavaScript do node-pty sem testes nem .map, o build/Release sem restos da compilação e os @xterm', () => {
    const nm = fakeModules([
      ...PTY_JS,
      ...XTERM,
      'node-pty/build/Release/pty.node',
      'node-pty/build/Release/obj.target/pty/src/unix/pty.o',
      'node-pty/build/Release/.deps/Release/pty.node.d',
      'node-pty/build/Makefile',
      'node-pty/prebuilds/darwin-arm64/pty.node',
    ]);
    const plan = planRuntime(nm, 'linux', 'x64');
    expect(plan.problem).toBeUndefined();
    expect(plan.files.sort()).toEqual(
      [
        'node-pty/package.json',
        'node-pty/LICENSE',
        'node-pty/lib/index.js',
        'node-pty/lib/conpty_console_list_agent.js',
        'node-pty/lib/worker/conoutSocketWorker.js',
        'node-pty/build/Release/pty.node',
        '@xterm/headless/package.json',
        '@xterm/headless/lib-headless/xterm-headless.js',
        '@xterm/addon-serialize/package.json',
        '@xterm/addon-serialize/lib/addon-serialize.js',
      ].sort(),
    );
  });

  it('Windows: a pasta prebuilds/win32-x64 inteira (conpty, winpty, OpenConsole), sem os .pdb', () => {
    const win = ['conpty.node', 'conpty_console_list.node', 'pty.node', 'winpty.dll', 'winpty-agent.exe', 'conpty/conpty.dll', 'conpty/OpenConsole.exe'];
    const nm = fakeModules([
      ...PTY_JS,
      ...XTERM,
      ...win.map((f) => `node-pty/prebuilds/win32-x64/${f}`),
      'node-pty/prebuilds/win32-x64/conpty.pdb',
      'node-pty/prebuilds/win32-x64/winpty-agent.pdb',
      'node-pty/prebuilds/win32-arm64/conpty.node',
    ]);
    const plan = planRuntime(nm, 'win32', 'x64');
    expect(plan.problem).toBeUndefined();
    const native = plan.files.filter((f) => f.startsWith('node-pty/prebuilds/')).sort();
    expect(native).toEqual(win.map((f) => `node-pty/prebuilds/win32-x64/${f}`).sort());
  });

  it('macOS: o spawn-helper vai junto do pty.node', () => {
    const nm = fakeModules([...PTY_JS, ...XTERM, 'node-pty/prebuilds/darwin-arm64/pty.node', 'node-pty/prebuilds/darwin-arm64/spawn-helper']);
    const plan = planRuntime(nm, 'darwin', 'arm64');
    expect(plan.files).toContain('node-pty/prebuilds/darwin-arm64/spawn-helper');
  });

  it('build/Release vem antes dos prebuilds, como no node-pty', () => {
    const nm = fakeModules([...PTY_JS, ...XTERM, 'node-pty/build/Release/pty.node', 'node-pty/prebuilds/darwin-x64/pty.node']);
    const native = planRuntime(nm, 'darwin', 'x64').files.filter((f) => f.endsWith('.node'));
    expect(native).toEqual(['node-pty/build/Release/pty.node']);
  });

  it('sem o binário desta plataforma (só os prebuilds de outras), sem node-pty ou sem um @xterm: nada vai, com o motivo', () => {
    const otherOnly = fakeModules([...PTY_JS, ...XTERM, 'node-pty/prebuilds/darwin-arm64/pty.node', 'node-pty/prebuilds/win32-x64/conpty.node']);
    const linux = planRuntime(otherOnly, 'linux', 'x64');
    expect(linux.files).toEqual([]);
    expect(linux.problem).toMatch(/linux-x64.*npm rebuild node-pty/);

    expect(planRuntime(fakeModules(XTERM), 'linux', 'x64').problem).toMatch(/node-pty não instalado/);

    const noHeadless = fakeModules([...PTY_JS, 'node-pty/build/Release/pty.node', ...XTERM.filter((f) => !f.startsWith('@xterm/headless/'))]);
    const r = planRuntime(noHeadless, 'linux', 'x64');
    expect(r.files).toEqual([]);
    expect(r.problem).toMatch(/@xterm\/headless não instalado/);
  });
});

describe('desktop-runtime: stageRuntime', () => {
  it('troca o conteúdo da pasta pelo do plano, mantém o .gitkeep e a permissão de execução', () => {
    const nm = fakeModules([...PTY_JS, ...XTERM, 'node-pty/prebuilds/darwin-arm64/pty.node', 'node-pty/prebuilds/darwin-arm64/spawn-helper']);
    chmodSync(join(nm, 'node-pty/prebuilds/darwin-arm64/spawn-helper'), 0o755);
    const out = mkdtempSync(join(tmpdir(), 'habblaud-runtime-out-'));
    dirs.push(out);
    writeFileSync(join(out, KEEP_FILE), '');
    mkdirSync(join(out, 'velho'));
    writeFileSync(join(out, 'velho', 'sobra.js'), '');

    const plan = planRuntime(nm, 'darwin', 'arm64');
    stageRuntime(nm, out, plan);
    expect(existsSync(join(out, 'velho'))).toBe(false);
    expect(existsSync(join(out, KEEP_FILE))).toBe(true);
    for (const f of plan.files) expect(existsSync(join(out, f)), f).toBe(true);
    if (process.platform !== 'win32') expect(statSync(join(out, 'node-pty/prebuilds/darwin-arm64/spawn-helper')).mode & 0o111).not.toBe(0);

    // Plano vazio (sem o binário): só o .gitkeep fica, e o app sai sem o terminal interativo.
    stageRuntime(nm, out, { files: [], problem: 'x' });
    expect(readdirSync(out)).toEqual([KEEP_FILE]);
  });
});
