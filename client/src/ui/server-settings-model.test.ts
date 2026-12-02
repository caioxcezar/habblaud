import { describe, expect, it } from 'vitest';
import type { ServerSettingsResponse } from '../../../shared/server-settings';
import { serverSettingSections, serverSettingsIntro } from './server-settings-model';

const RESP: ServerSettingsResponse = {
  docker: false,
  settings: [
    { name: 'HABBLAUD_PORT', source: 'env', value: '5050' },
    { name: 'HABBLAUD_PTY', source: 'default' },
    { name: 'HABBLAUD_REMOTE_PASSWORD_HASH', source: 'env', set: true },
    { name: 'HABBLAUD_REMOTE_PASSWORD', source: 'default', set: false },
    { name: 'HABBLAUD_DATA_DIR', source: 'default', value: '/home/x/.habblaud' },
    { name: 'HABBLAUD_DO_FUTURO', source: 'env', value: '1' },
  ],
};

describe('Configurações › Servidor: seções do modal', () => {
  it('agrupa na ordem dos grupos e mostra valor, padrão ou "definido"', () => {
    const sections = serverSettingSections(RESP);
    expect(sections.map((s) => s.id)).toEqual(['network', 'sessions', 'remote', 'data']);
    const rows = new Map(sections.flatMap((s) => s.rows).map((r) => [r.name, r]));
    expect(rows.get('HABBLAUD_PORT')).toMatchObject({ value: '5050', literal: true, source: 'env', line: 'HABBLAUD_PORT=5050' });
    expect(rows.get('HABBLAUD_PTY')).toMatchObject({ value: 'desligado', literal: false, source: 'default', line: 'HABBLAUD_PTY=' });
    expect(rows.get('HABBLAUD_DATA_DIR')).toMatchObject({ value: '/home/x/.habblaud', literal: true, line: 'HABBLAUD_DATA_DIR=/home/x/.habblaud' });
  });

  it('segredo: só "definido" ou "não definido", e a linha sai sem valor', () => {
    const rows = new Map(serverSettingSections(RESP).flatMap((s) => s.rows).map((r) => [r.name, r]));
    expect(rows.get('HABBLAUD_REMOTE_PASSWORD_HASH')).toMatchObject({ value: 'definido (valor oculto)', secret: true, literal: false, line: 'HABBLAUD_REMOTE_PASSWORD_HASH=' });
    expect(rows.get('HABBLAUD_REMOTE_PASSWORD')).toMatchObject({ value: 'não definido', secret: true });
  });

  it('variável que a página não conhece fica de fora', () => {
    const names = serverSettingSections(RESP).flatMap((s) => s.rows.map((r) => r.name));
    expect(names).not.toContain('HABBLAUD_DO_FUTURO');
  });

  it('filtro por nome, descrição ou valor (sem diferenciar maiúsculas)', () => {
    expect(serverSettingSections(RESP, 'port').flatMap((s) => s.rows.map((r) => r.name))).toEqual(['HABBLAUD_PORT']);
    expect(serverSettingSections(RESP, '/HOME/X').flatMap((s) => s.rows.map((r) => r.name))).toEqual(['HABBLAUD_DATA_DIR']);
    expect(serverSettingSections(RESP, 'nada-com-isso')).toEqual([]);
  });

  it('o aviso do topo muda no Docker', () => {
    expect(serverSettingsIntro(true)).toContain('.env');
    expect(serverSettingsIntro(false)).toContain('reinicie');
  });
});
