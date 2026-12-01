// Cartão de uso do Antigravity: sem números, o cartão manda rodar `npm run antigravity:install -- --uso` e o botão
// "Como funciona" abre a ajuda do Antigravity (não o passo a passo do Claude Code). Claude Code e Codex seguem como em
// usage-source.test.ts.
import { describe, expect, it } from 'vitest';
import { usageHowVisible, usageMessage, usageSetupVisible } from './usage';

describe('cartão de uso: Antigravity', () => {
  const ag = { usageStatus: 'ok' as const, provider: 'antigravity' as const };
  it('botão "Como funciona" (ajuda do Antigravity), mensagem do --uso e sem o passo a passo do Claude Code', () => {
    expect(usageHowVisible(ag)).toBe(true);
    expect(usageMessage(ag)).toEqual(['sem dados: npm run antigravity:install -- --uso', 'sem dados']);
    expect(usageSetupVisible(ag)).toBe(false);
  });
  it('o Claude Code sem uso continua com o botão e a mensagem de antes', () => {
    const cl = { usageStatus: 'ok' as const, provider: 'claude' as const };
    expect(usageHowVisible(cl)).toBe(true);
    expect(usageMessage(cl)).toEqual(['sem dados de uso', 'sem dados']);
    expect(usageSetupVisible(cl)).toBe(true);
  });
});
