// O app desktop (Tauri) tem que sair com a versão do package.json, a única que o `npm run release` sobe.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAURI = resolve(ROOT, 'src-tauri');

function packageVersion(file: string): string | undefined {
  const m = readFileSync(file, 'utf8').match(/^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m);
  return m?.[1];
}

describe('versão do app desktop', () => {
  it('o tauri.conf.json lê a versão do package.json da raiz', () => {
    const conf = JSON.parse(readFileSync(resolve(TAURI, 'tauri.conf.json'), 'utf8')) as { version?: string };
    expect(conf.version).toBe('../package.json');
    const pkg = JSON.parse(readFileSync(resolve(TAURI, conf.version!), 'utf8')) as { version?: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(resolve(TAURI, conf.version!)).toBe(resolve(ROOT, 'package.json'));
  });

  it('o Cargo.toml não tem uma versão escrita à mão que possa ficar para trás', () => {
    expect(packageVersion(resolve(TAURI, 'Cargo.toml'))).toBe('0.0.0');
    const lock = readFileSync(resolve(TAURI, 'Cargo.lock'), 'utf8');
    expect(lock).toMatch(/name = "habblaud-desktop"\r?\nversion = "0\.0\.0"/);
  });
});
