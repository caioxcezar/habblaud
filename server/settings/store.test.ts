import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../config';
import { log } from '../log';
import { ServerSettingsStore } from './store';
import { serverSettingsView } from './view';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'habblaud-settings-'));
  file = join(dir, 'settings.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('persiste a preferência, prioriza o valor salvo e restaura o ambiente ao apagar', () => {
  const env = { HABBLAUD_HOLD_MIN: ' 30 ' };
  const config = loadConfig(env);
  const setting = (store: ServerSettingsStore) =>
    serverSettingsView(config, env, store.holdMin).settings.find((entry) => entry.name === 'HABBLAUD_HOLD_MIN');

  const store = new ServerSettingsStore(file);
  expect(setting(store)).toMatchObject({ source: 'env', value: '30' });
  store.setHoldMin(5);
  const reloaded = new ServerSettingsStore(file);
  expect(setting(reloaded)).toMatchObject({ source: 'saved', value: '5' });
  reloaded.setHoldMin(null);
  expect(setting(new ServerSettingsStore(file))).toMatchObject({ source: 'env', value: '30' });
});

it.each(['0', '1441', '2.5', '5min'])('usa o padrão quando a variável é inválida (%s)', (value) => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  expect(loadConfig({ HABBLAUD_HOLD_MIN: value })).toMatchObject({ holdMin: 120, holdMinSource: 'default' });
  expect(warn).toHaveBeenCalledOnce();
});

it('ignora arquivo inválido e continua aceitando uma configuração nova', () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  writeFileSync(file, '{');
  const store = new ServerSettingsStore(file);
  expect(store.holdMin).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  store.setHoldMin(1440);
  expect(new ServerSettingsStore(file).holdMin).toBe(1440);
});
