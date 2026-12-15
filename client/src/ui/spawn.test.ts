import { describe, expect, it, vi } from 'vitest';
import { AGY_ACP_MODES } from '../../../shared/permission-options';
import { confirmPermissionChoice, permissionChoices } from './permission-options';
import { ago, formatBytes, providerLabel, shortPath, spawnFolders, spawnHint, spawnProviders } from './spawn';
import { insertDictation, pickMimeType } from './dictation';

describe('ferramenta do Novo agente', () => {
  it('lista do servidor: só as conhecidas, sem repetir; vazia ou estranha = só o Claude Code', () => {
    expect(spawnProviders(['claude', 'codex', 'codex', 'gemini', 'antigravity'])).toEqual(['claude', 'codex', 'antigravity']);
    expect(providerLabel('antigravity')).toBe('Antigravity');
    expect(spawnHint('antigravity')).toMatch(/agy acp/);
    expect(spawnProviders([])).toEqual(['claude']);
    expect(spawnProviders(undefined)).toEqual(['claude']);
    expect(providerLabel('codex')).toBe('Codex');
    expect(spawnHint('codex')).toMatch(/repositório Git/);
    expect(spawnHint('claude')).toMatch(/Claude Code em segundo plano/);
  });

  it('oferece os quatro modos ACP e coloca o modo padrão primeiro', () => {
    vi.stubGlobal('document', {
      createElement: () => ({
        textContent: '',
        value: '',
        setAttribute(name: string, value: string) {
          if (name === 'value') this.value = value;
        },
      }),
    });
    try {
      const options = permissionChoices('antigravity', AGY_ACP_MODES);
      expect(options.map(({ value, textContent }) => [value, textContent])).toEqual([
        ['default', 'default'], ['accept-edits', 'accept-edits'], ['auto', 'auto'], ['plan', 'plan'],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restaura a escolha anterior ao cancelar a confirmação de acesso total', () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm });
    try {
      const select = { value: 'full-access' } as HTMLSelectElement;
      expect(confirmPermissionChoice(select, 'never')).toBe(false);
      expect(select.value).toBe('never');
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('os comandos rodam no host'));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('spawnFolders', () => {
  it('pastas das salas, a mais recente primeiro, sem as do demo nem caminhos relativos', () => {
    const rooms = [
      { id: 'r1', path: '/Users/a/antigo' },
      { id: 'r2', path: '/Users/a/novo' },
      { id: 'demo:x', path: '/demo/x' },
      { id: 'r3', path: 'relativo' },
      { id: 'r4', path: 'C:\\code\\win' },
    ];
    const agents = [
      { roomId: 'r1', lastEventAt: 10 },
      { roomId: 'r2', lastEventAt: 50 },
      { roomId: 'r4', lastEventAt: 20 },
    ];
    expect(spawnFolders({ rooms, agents } as never)).toEqual(['/Users/a/novo', 'C:\\code\\win', '/Users/a/antigo']);
    expect(spawnFolders(null)).toEqual([]);
  });
});

describe('Novo agente: lista de projetos e anexos', () => {
  it('caminho curto com ~ e tempo relativo', () => {
    expect(shortPath('/Users/ana/Coding/proj')).toBe('~/Coding/proj');
    expect(shortPath('/home/ana/proj')).toBe('~/proj');
    expect(shortPath('/opt/x')).toBe('/opt/x');
    expect(shortPath('C:\\Users\\ana\\proj')).toBe('~\\proj');
    const now = 10_000_000;
    expect([ago(0, now), ago(now - 10_000, now), ago(now - 5 * 60_000, now), ago(now - 3 * 3_600_000, now), ago(now - 72 * 3_600_000, now)]).toEqual(['', 'agora', '5 min', '3 h', '3 d']);
    expect([formatBytes(900), formatBytes(2_048), formatBytes(3_500_000)]).toEqual(['900 B', '2 KB', '3,3 MB']);
  });
});

describe('ditado no campo', () => {
  it('insere no cursor com espaço certo dos dois lados', () => {
    expect(insertDictation('', 0, 0, ' Crie um agente ')).toEqual({ value: 'Crie um agente', caret: 14 });
    expect(insertDictation('Revise', 6, 6, 'o relatório')).toEqual({ value: 'Revise o relatório', caret: 18 });
    expect(insertDictation('ab', 1, 1, 'X')).toEqual({ value: 'a X b', caret: 3 });
    expect(insertDictation('troque ISTO aqui', 7, 11, 'isso')).toEqual({ value: 'troque isso aqui', caret: 11 });
    expect(insertDictation('igual', 5, 5, '   ')).toEqual({ value: 'igual', caret: 5 });
  });
  it('escolhe o formato que o navegador grava (mp4 no iPhone, webm no Chrome)', () => {
    expect(pickMimeType((t) => t === 'audio/mp4')).toBe('audio/mp4');
    expect(pickMimeType((t) => t.startsWith('audio/webm'))).toBe('audio/webm;codecs=opus');
    expect(pickMimeType(() => false)).toBeUndefined();
    expect(pickMimeType(() => { throw new Error('x'); })).toBeUndefined();
  });
});
