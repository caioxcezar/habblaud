// Cartão de uso do Antigravity: sem números, o cartão manda rodar `npm run antigravity:install -- --uso` e o botão
// "Como funciona" abre a ajuda do Antigravity (não o passo a passo do Claude Code). Claude Code e Codex seguem como em
// usage-source.test.ts.
import { describe, expect, it } from 'vitest';
import type { AccountInfo } from '../../../shared/types';
import { usageBarAccounts, usageHowVisible, usageMessage, usageSetupVisible } from './usage';

describe('cartão de uso: Antigravity', () => {
  const ag = { usageStatus: 'ok' as const, provider: 'antigravity' as const };
  it('botão "Como funciona" (ajuda do Antigravity), mensagem do --uso e sem o passo a passo do Claude Code', () => {
    expect(usageHowVisible(ag)).toBe(true);
    expect(usageMessage(ag)).toEqual(['sem dados: instale a CLI agy', 'sem dados']);
    expect(usageSetupVisible(ag)).toBe(false);
  });
  it('o Claude Code sem uso continua com o botão e a mensagem de antes', () => {
    const cl = { usageStatus: 'ok' as const, provider: 'claude' as const };
    expect(usageHowVisible(cl)).toBe(true);
    expect(usageMessage(cl)).toEqual(['sem dados de uso', 'sem dados']);
    expect(usageSetupVisible(cl)).toBe(true);
  });
});

describe('barra de uso: um cartão só do Antigravity', () => {
  const acc = (id: string, provider: string, configDir: string, extra: Record<string, unknown> = {}) =>
    ({ id, name: id, provider, configDir, usageStatus: 'ok', ...extra }) as unknown as AccountInfo;
  const usage = { fetchedAt: 1, sevenDay: { utilization: 10 } };

  it('App e CLI viram um cartão "Antigravity" no lugar do primeiro; fica o que tem números', () => {
    const list = [
      acc('claude', 'claude', '/h/.claude'),
      acc('antigravity', 'antigravity', 'C:\Users\a\.gemini\antigravity'),
      acc('codex', 'codex', '/h/.codex'),
      acc('antigravity-cli', 'antigravity', 'C:\Users\a\.gemini\antigravity-cli', { usage }),
    ];
    const out = usageBarAccounts(list);
    expect(out.map((a) => a.id)).toEqual(['claude', 'antigravity-cli', 'codex']);
    expect(out[1].name).toBe('Antigravity');
    expect(out[1].usage).toBe(usage);
  });

  it('sem números em nenhuma: fica a do CLI (também com barra normal)', () => {
    const out = usageBarAccounts([acc('antigravity', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity'), acc('antigravity-cli', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity-cli\\')]);
    expect(usageBarAccounts([acc('x', 'antigravity', '/h/.gemini/antigravity'), acc('y', 'antigravity', '/h/.gemini/antigravity-cli')])[0].id).toBe('y');
    expect(out.map((a) => [a.id, a.name])).toEqual([['antigravity-cli', 'Antigravity']]);
  });

  it('uma conta só do Antigravity: nada muda (nem o nome)', () => {
    const list = [acc('claude', 'claude', '/h/.claude'), acc('antigravity-cli', 'antigravity', '/h/.gemini/antigravity-cli')];
    expect(usageBarAccounts(list)).toEqual(list);
  });
});
