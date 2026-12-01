// `antigravity:install --uso`: o statusLine da cota no settings.json do agy. Planos puros + o script de verdade rodando
// com um HOME temporário (nunca toca na configuração real).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isOurStatusLine,
  planUsageInstall,
  planUsageUninstall,
  quotaFile,
  settingsFile,
  statuslineCopy,
  statusLineEntry,
  STATUSLINE_SOURCE,
} from '../../scripts/antigravity-install';
import { tempDir } from './fixtures';

const SCRIPT = resolve(__dirname, '../../scripts/antigravity-install.ts');
let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const COPY = '/home/ana/.habblaud/antigravity-statusline.mjs';

describe('statusLine do Habblaud (planos puros)', () => {
  it('o comando é `node <cópia>` sem aspas nem barra invertida (cmd, PowerShell e bash executam)', () => {
    expect(statusLineEntry(COPY)).toEqual({ type: 'command', command: `node ${COPY}`, stack_with_default: true });
    expect((statusLineEntry('C:\\Users\\ana\\.habblaud\\antigravity-statusline.mjs').command as string)).toBe('node C:/Users/ana/.habblaud/antigravity-statusline.mjs');
  });

  it('marcador estrito: só o comando que termina na cópia é do Habblaud', () => {
    expect(isOurStatusLine(statusLineEntry(COPY))).toBe(true);
    expect(isOurStatusLine({ command: 'node "C:/x/antigravity-statusline.mjs"' })).toBe(true);
    expect(isOurStatusLine({ command: 'meu-antigravity-statusline.mjs.sh' })).toBe(false);
    expect(isOurStatusLine({ command: '~/bin/minha-linha.sh' })).toBe(false);
    expect(isOurStatusLine(undefined)).toBe(false);
    expect(isOurStatusLine('antigravity-statusline.mjs')).toBe(false);
  });

  it('instala mantendo as outras chaves; a segunda vez não muda nada', () => {
    const first = planUsageInstall({ theme: 'dark', model: 'x' }, COPY);
    expect(first).toMatchObject({ action: 'install', file: { theme: 'dark', model: 'x', statusLine: statusLineEntry(COPY) } });
    expect(planUsageInstall((first as { file: Record<string, unknown> }).file, COPY).action).toBe('none');
  });

  it('atualiza um statusLine do Habblaud de outro caminho, sem tocar no resto', () => {
    const old = { theme: 'dark', statusLine: { type: 'command', command: 'node /antigo/antigravity-statusline.mjs', stack_with_default: true } };
    expect(planUsageInstall(old, COPY)).toMatchObject({ action: 'install', file: { theme: 'dark', statusLine: statusLineEntry(COPY) } });
  });

  it('recusa um statusLine que não é do Habblaud e um caminho com espaço', () => {
    expect(planUsageInstall({ statusLine: { type: 'command', command: 'meu-script' } }, COPY).action).toBe('refuse');
    expect(planUsageInstall({}, '/home/ana lima/.habblaud/antigravity-statusline.mjs').action).toBe('refuse');
  });

  it('desinstala só o statusLine do Habblaud; o de outra pessoa e o resto ficam', () => {
    expect(planUsageUninstall({ theme: 'dark', statusLine: statusLineEntry(COPY) })).toMatchObject({ action: 'uninstall', file: { theme: 'dark' } });
    const other = { statusLine: { command: 'meu-script' } };
    expect(planUsageUninstall(other).action).toBe('none');
    expect((planUsageUninstall({ statusLine: statusLineEntry(COPY), a: 1 }) as { file: Record<string, unknown> }).file).not.toHaveProperty('statusLine');
  });

  it('o arquivo da cota respeita HABBLAUD_USAGE_DIR', () => {
    expect(quotaFile('/h', {})).toBe(join('/h', '.habblaud', 'usage', 'antigravity-quota.json'));
    expect(quotaFile('/h', { HABBLAUD_USAGE_DIR: '/dados/uso' })).toBe(join('/dados/uso', 'antigravity-quota.json'));
  });
});

// ---- o script de verdade, com HOME temporário -------------------------------------------------------------------

function sandbox() {
  const t = tempDir('habblaud-agyuso-');
  cleanups.push(t.cleanup);
  const home = t.dir;
  const env = { ...process.env, HOME: home, USERPROFILE: home, HABBLAUD_LANG: 'pt-BR', HABBLAUD_PORT: '1' };
  delete (env as Record<string, unknown>).HABBLAUD_USAGE_DIR;
  const run = (args: string[], extra: Record<string, string> = {}) => {
    try {
      const out = execFileSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], { env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  };
  const settings = settingsFile(home);
  const put = (text: string) => {
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, text);
  };
  const backups = () => (existsSync(dirname(settings)) ? readdirSync(dirname(settings)).filter((f) => f.includes('habblaud-backup')) : []);
  return { home, run, settings, put, backups, read: () => JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown> };
}

describe('antigravity:install --uso (script)', () => {
  it('copia o statusline, grava o statusLine mantendo as outras chaves e faz backup do settings anterior', () => {
    const s = sandbox();
    s.put(JSON.stringify({ theme: 'dark', hooks: { x: 1 } }));
    const r = s.run(['install', '--uso']);
    expect(r.code).toBe(0);
    expect(readFileSync(statuslineCopy(s.home), 'utf8')).toBe(readFileSync(STATUSLINE_SOURCE, 'utf8'));
    expect(s.read()).toEqual({ theme: 'dark', hooks: { x: 1 }, statusLine: statusLineEntry(statuslineCopy(s.home)) });
    expect(s.backups()).toHaveLength(1);
  });

  it('sem settings.json: cria só com o statusLine; a segunda rodada é idempotente (sem novo backup)', () => {
    const s = sandbox();
    expect(s.run(['install', '--uso']).code).toBe(0);
    expect(Object.keys(s.read())).toEqual(['statusLine']);
    const again = s.run(['install', '--uso']);
    expect(again.code).toBe(0);
    expect(s.backups()).toHaveLength(0);
  });

  it('--dry-run não grava nada (nem o settings, nem a cópia)', () => {
    const s = sandbox();
    const r = s.run(['install', '--uso', '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('dry-run');
    expect(existsSync(s.settings)).toBe(false);
    expect(existsSync(statuslineCopy(s.home))).toBe(false);
  });

  it('sem --uso o settings.json nunca é criado nem tocado', () => {
    const s = sandbox();
    expect(s.run(['install']).code).toBe(0);
    expect(existsSync(s.settings)).toBe(false);
    s.put('{"theme":"dark"}');
    expect(s.run(['install']).code).toBe(0);
    expect(readFileSync(s.settings, 'utf8')).toBe('{"theme":"dark"}');
  });

  it('statusLine de outra pessoa: fica intacto, sai com 1 e avisa; o hook, porém, é instalado', () => {
    const s = sandbox();
    const mine = JSON.stringify({ statusLine: { type: 'command', command: 'meu-script' } });
    s.put(mine);
    const r = s.run(['install', '--uso']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('não é do Habblaud');
    expect(readFileSync(s.settings, 'utf8')).toBe(mine);
    expect(existsSync(join(s.home, '.gemini', 'config', 'hooks.json'))).toBe(true);
  });

  it.each([['{ quebrado'], ['[1]'], ['null']])('settings.json inválido (%s): não é tocado e sai com 1', (bad) => {
    const s = sandbox();
    s.put(bad);
    expect(s.run(['install', '--uso']).code).toBe(1);
    expect(readFileSync(s.settings, 'utf8')).toBe(bad);
  });

  it('uninstall: tira o statusLine do Habblaud, a cópia e o arquivo da cota; o resto do settings fica', () => {
    const s = sandbox();
    s.put(JSON.stringify({ theme: 'dark' }));
    s.run(['install', '--uso']);
    const q = quotaFile(s.home);
    mkdirSync(dirname(q), { recursive: true });
    writeFileSync(q, '{}');
    writeFileSync(join(dirname(q), 'outro.json'), '{}');
    const r = s.run(['uninstall']);
    expect(r.code).toBe(0);
    expect(s.read()).toEqual({ theme: 'dark' });
    expect(existsSync(statuslineCopy(s.home))).toBe(false);
    expect(existsSync(q)).toBe(false);
    expect(existsSync(join(dirname(q), 'outro.json'))).toBe(true);
  });

  it('uninstall com HABBLAUD_USAGE_DIR: o arquivo de cota dessa pasta também sai', () => {
    const s = sandbox();
    const custom = join(s.home, 'meus-usos');
    s.run(['install', '--uso'], { HABBLAUD_USAGE_DIR: custom });
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, 'antigravity-quota.json'), '{}');
    expect(s.run(['uninstall'], { HABBLAUD_USAGE_DIR: custom }).code).toBe(0);
    expect(existsSync(join(custom, 'antigravity-quota.json'))).toBe(false);
  });

  it('uninstall não toca no statusLine de outra pessoa', () => {
    const s = sandbox();
    const mine = JSON.stringify({ statusLine: { type: 'command', command: 'meu-script' } });
    s.put(mine);
    expect(s.run(['uninstall']).code).toBe(0);
    expect(readFileSync(s.settings, 'utf8')).toBe(mine);
  });

  it('status mostra se o uso está ligado', () => {
    const s = sandbox();
    expect(s.run(['status']).out).toContain('Uso (cota semanal): desligado');
    s.run(['install', '--uso']);
    expect(s.run(['status']).out).toContain('Uso (cota semanal): ligado');
  });
});
