// Monta src-tauri/runtime com o mínimo para o terminal interativo rodar no app desktop: node-pty (o
// JavaScript e o binário nativo desta plataforma), @xterm/headless e @xterm/addon-serialize. O Tauri empacota essa
// pasta como `node_modules`, ao lado de `dist/`, onde o `import()` feito a partir de `dist/server/` a encontra (#60).
//
// Uso: npm run desktop:runtime (roda sozinho antes de `tauri build`, pelo beforeBuildCommand).
// Sem o binário nativo desta plataforma (no Linux o node-pty compila na instalação: `npm rebuild node-pty`), a pasta
// fica vazia e o app sai sem o terminal interativo; na CI (CI=true) ou com HABBLAUD_DESKTOP_REQUIRE_PTY=1, isso é erro.
// Ferramenta de build: mensagens em português sem tr(), no padrão de scripts/release.ts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/** Pasta montada; o Tauri a empacota como `node_modules` (bundle.resources). Não se chama node_modules aqui porque o
 * .gitignore ignora toda pasta com esse nome, e o .gitkeep precisa ficar no Git. */
export const RUNTIME_DIR = join('src-tauri', 'runtime');

/** Pastas onde o node-pty procura o binário nativo, na ordem do `loadNativeModule` dele (lib/utils.js). */
function nativeDirs(platform: NodeJS.Platform, arch: string): string[] {
  return ['build/Release', 'build/Debug', `prebuilds/${platform}-${arch}`];
}

/** O módulo nativo principal: `conpty.node` no Windows (ou o `pty.node` do winpty), `pty.node` nos demais. */
function mainNative(platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? ['conpty.node', 'pty.node'] : ['pty.node'];
}

/** Arquivos nativos de execução: módulos, DLLs e executáveis (conpty/OpenConsole, winpty-agent, spawn-helper). */
function isNativeRuntime(name: string): boolean {
  return /\.(node|dll|exe)$/i.test(name) || name === 'spawn-helper';
}

/** Lista recursiva dos arquivos de `dir` (caminhos relativos com `/`), pulando o que `skipDir` recusar. */
function walk(dir: string, skipDir: (name: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const visit = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) {
        if (!skipDir(ent.name)) visit(p);
      } else if (ent.isFile()) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  if (existsSync(dir)) visit(dir);
  return out;
}

export interface RuntimePlan {
  /** Arquivos a copiar, relativos a node_modules (ex.: `node-pty/lib/index.js`). */
  files: string[];
  /** Por que o terminal interativo não iria junto (undefined = vai). */
  problem?: string;
}

/**
 * O que copiar de `nodeModules` para o app rodar o terminal interativo em `platform`-`arch`. Só o necessário em
 * execução: `package.json` e licença de cada pacote, o JavaScript do node-pty sem testes nem `.map`, a primeira pasta
 * de binários que o node-pty usaria (sem `.pdb` nem restos da compilação) e o arquivo principal de cada @xterm.
 */
export function planRuntime(nodeModules: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): RuntimePlan {
  const pty = join(nodeModules, 'node-pty');
  if (!existsSync(join(pty, 'package.json'))) return { files: [], problem: 'node-pty não instalado (rode npm install)' };
  const native = nativeDirs(platform, arch).find((d) => mainNative(platform).some((n) => existsSync(join(pty, d, n))));
  if (!native) {
    return {
      files: [],
      problem: `node-pty sem o binário nativo para ${platform}-${arch} (procurado em ${nativeDirs(platform, arch).join(', ')}; no Linux, rode npm rebuild node-pty)`,
    };
  }
  const files: string[] = ['node-pty/package.json'];
  if (existsSync(join(pty, 'LICENSE'))) files.push('node-pty/LICENSE');
  for (const f of walk(join(pty, 'lib'))) if (f.endsWith('.js') && !f.endsWith('.test.js')) files.push(`node-pty/lib/${f}`);
  for (const f of walk(join(pty, native), (d) => d === 'obj.target' || d === '.deps')) {
    if (isNativeRuntime(f.split('/').pop()!)) files.push(`node-pty/${native}/${f}`);
  }
  for (const [name, main] of [
    ['@xterm/headless', 'lib-headless/xterm-headless.js'],
    ['@xterm/addon-serialize', 'lib/addon-serialize.js'],
  ] as const) {
    if (!existsSync(join(nodeModules, name, main))) return { files: [], problem: `${name} não instalado (rode npm install)` };
    files.push(`${name}/package.json`, `${name}/${main}`);
    if (existsSync(join(nodeModules, name, 'LICENSE'))) files.push(`${name}/LICENSE`);
  }
  return { files };
}

/** Arquivo que mantém a pasta no Git: o Tauri recusa compilar se um recurso não existe (nem o `cargo check`). */
export const KEEP_FILE = '.gitkeep';

/**
 * Deixa em `outDir` só os arquivos do plano (e o `.gitkeep`), mantendo a permissão de cada um (o spawn-helper precisa
 * de +x). Sem problema no plano vazio: a pasta fica só com o `.gitkeep`, e o app sai sem o terminal interativo.
 */
export function stageRuntime(nodeModules: string, outDir: string, plan: RuntimePlan): void {
  mkdirSync(outDir, { recursive: true });
  for (const ent of readdirSync(outDir)) if (ent !== KEEP_FILE) rmSync(join(outDir, ent), { recursive: true, force: true });
  for (const f of plan.files) {
    const from = join(nodeModules, f);
    const to = join(outDir, f);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, statSync(from).mode & 0o777);
  }
}

function main(): number {
  const root = join(import.meta.dirname, '..');
  const out = join(root, RUNTIME_DIR);
  const strict = /^(1|true)$/i.test(process.env.CI ?? '') || process.env.HABBLAUD_DESKTOP_REQUIRE_PTY === '1';
  const plan = planRuntime(join(root, 'node_modules'));
  stageRuntime(join(root, 'node_modules'), out, plan);
  if (plan.problem) {
    if (strict) {
      console.error(`✗ ${plan.problem}. O app desktop sairia sem o terminal interativo.`);
      return 1;
    }
    console.warn(`! ${plan.problem}. O app desktop sai sem o terminal interativo.`);
    return 0;
  }
  const bytes = plan.files.reduce((n, f) => n + statSync(join(out, f)).size, 0);
  console.log(`✓ ${RUNTIME_DIR}: ${plan.files.length} arquivos, ${(bytes / 1_048_576).toFixed(1)} MB (${process.platform}-${process.arch}).`);
  return 0;
}

if (process.argv[1] && /desktop-runtime\.ts$/.test(process.argv[1])) process.exitCode = main();
