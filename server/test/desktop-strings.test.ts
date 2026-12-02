import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DESKTOP_LOCALES_FILE, desktopLocales, desktopLocalesJson } from '../../shared/desktop';
import { getLocale, LOCALES } from '../../shared/i18n';

describe('textos do aplicativo desktop', () => {
  it('src-tauri/locales.json está em dia (senão: npm run desktop:strings)', () => {
    const onDisk = readFileSync(join(import.meta.dirname, '..', '..', DESKTOP_LOCALES_FILE), 'utf8');
    expect(onDisk.replace(/\r\n/g, '\n')).toBe(desktopLocalesJson());
  });

  it('todo idioma tem os mesmos ids, com as mesmas lacunas, e o idioma ativo volta ao que era', () => {
    const before = getLocale();
    const all = desktopLocales();
    expect(getLocale()).toBe(before);
    const pt = all['pt-BR'];
    const holes = (s: string) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();
    for (const { id } of LOCALES) {
      expect(Object.keys(all[id]).sort()).toEqual(Object.keys(pt).sort());
      for (const [k, v] of Object.entries(all[id])) expect(holes(v), `${id}.${k}`).toEqual(holes(pt[k]));
    }
    expect(all.en.menuQuit).toBe('Quit Habblaud');
  });
});
