import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_INTERNAL_VARS, SERVER_SETTINGS } from '../../shared/server-settings';
import { loadConfig } from '../config';
import { serverSettingsView } from './view';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Arquivos de código do servidor e do código comum (sem testes nem traduções). */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'locales' && e.name !== 'node_modules') out.push(...sources(p));
    } else if (/\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

function view(env: NodeJS.ProcessEnv) {
  const full = { HOME: '/home/teste', HABBLAUD_IN_DOCKER: '0', HABBLAUD_CLAUDE_DIRS: '/contas/a', ...env };
  return serverSettingsView(loadConfig(full, ['node', 'server']), full);
}

describe('Configurações › Servidor', () => {
  it('o catálogo cobre toda variável HABBLAUD_* que o servidor lê', () => {
    const known = new Set([...SERVER_SETTINGS.map((d) => d.name), ...SERVER_INTERNAL_VARS]);
    const read = new Set<string>();
    for (const file of [...sources(join(ROOT, 'server')), ...sources(join(ROOT, 'shared'))]) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\benv(?:\.|\[\s*['"])(HABBLAUD_[A-Z0-9_]+)/g)) read.add(m[1]);
    }
    expect(read.size).toBeGreaterThan(20);
    expect([...read].filter((n) => !known.has(n)).sort()).toEqual([]);
  });

  it('nomes únicos e nenhum interno no modal', () => {
    const names = SERVER_SETTINGS.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => SERVER_INTERNAL_VARS.includes(n))).toEqual([]);
  });

  it('valor da variável, com a origem; sem ela, o valor que o servidor calculou ou nada', () => {
    const v = view({ HABBLAUD_PORT: '5050', HABBLAUD_CODEX: '0' });
    const by = new Map(v.settings.map((s) => [s.name, s]));
    expect(v.docker).toBe(false);
    expect(by.get('HABBLAUD_PORT')).toEqual({ name: 'HABBLAUD_PORT', source: 'env', value: '5050' });
    expect(by.get('HABBLAUD_CODEX')).toEqual({ name: 'HABBLAUD_CODEX', source: 'env', value: '0' });
    expect(by.get('HABBLAUD_HOST')).toEqual({ name: 'HABBLAUD_HOST', source: 'default', value: '127.0.0.1' });
    expect(by.get('HABBLAUD_DATA_DIR')).toEqual({ name: 'HABBLAUD_DATA_DIR', source: 'default', value: resolve('/home/teste', '.habblaud') });
    expect(by.get('HABBLAUD_PTY')).toEqual({ name: 'HABBLAUD_PTY', source: 'default' });
    // Uma entrada por variável do catálogo, na mesma ordem.
    expect(v.settings.map((s) => s.name)).toEqual(SERVER_SETTINGS.map((d) => d.name));
  });

  it('segredos nunca saem do servidor; o resto passa por maskSecrets', () => {
    const v = view({
      HABBLAUD_REMOTE_PASSWORD_HASH: 'scrypt$segredo-do-hash',
      HABBLAUD_REMOTE_PASSWORD: 'senha-em-texto',
      HABBLAUD_ACCOUNTS: '[{"id":"x","token":"sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}]',
    });
    const text = JSON.stringify(v);
    expect(text).not.toContain('segredo-do-hash');
    expect(text).not.toContain('senha-em-texto');
    expect(text).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const by = new Map(v.settings.map((s) => [s.name, s]));
    expect(by.get('HABBLAUD_REMOTE_PASSWORD_HASH')).toEqual({ name: 'HABBLAUD_REMOTE_PASSWORD_HASH', source: 'env', set: true });
    expect(by.get('HABBLAUD_REMOTE_USER')).toEqual({ name: 'HABBLAUD_REMOTE_USER', source: 'default' });
    expect(view({}).settings.find((s) => s.name === 'HABBLAUD_REMOTE_PASSWORD')).toEqual({ name: 'HABBLAUD_REMOTE_PASSWORD', source: 'default', set: false });
  });

  it('variável vazia conta como não definida', () => {
    const v = view({ HABBLAUD_PORT: '  ' });
    expect(v.settings.find((s) => s.name === 'HABBLAUD_PORT')).toEqual({ name: 'HABBLAUD_PORT', source: 'default', value: '4747' });
  });
});
