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

describe('barra de uso: Antigravity App e CLI conforme o que está em uso', () => {
  const acc = (id: string, provider: string, configDir: string, extra: Record<string, unknown> = {}) =>
    ({ id, name: id, provider, configDir, sessions: 0, usageStatus: 'ok', ...extra }) as unknown as AccountInfo;
  const usage = { fetchedAt: 1, sevenDay: { utilization: 10 } };
  const claude = acc('claude', 'claude', '/h/.claude');
  const codex = acc('codex', 'codex', '/h/.codex');
  const app = (extra: Record<string, unknown> = {}) => acc('antigravity', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity', extra);
  const cli = (extra: Record<string, unknown> = {}) => acc('antigravity-cli', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity-cli', { usage, ...extra });

  it('só o App em uso: um cartão "Antigravity" (o do App) no lugar do primeiro, com a cota que veio do agy', () => {
    const out = usageBarAccounts([claude, app(), codex, cli()], [{ account: 'antigravity', status: 'working' }]);
    expect(out.map((a) => [a.id, a.name])).toEqual([['claude', 'claude'], ['antigravity', 'Antigravity'], ['codex', 'codex']]);
    expect(out[1].usage).toBe(usage);
  });

  it('só o CLI em uso (sessão aberta): um cartão "Antigravity", o do CLI', () => {
    const out = usageBarAccounts([app(), cli({ sessions: 1 })], [{ account: 'antigravity', status: 'offline' }]);
    expect(out.map((a) => [a.id, a.name])).toEqual([['antigravity-cli', 'Antigravity']]);
  });

  it('App e CLI em uso: os dois cartões, separados, e o do App mostra a mesma cota', () => {
    const out = usageBarAccounts([claude, app(), cli()], [
      { account: 'antigravity', status: 'idle' },
      { account: 'antigravity-cli', status: 'working' },
    ]);
    expect(out.map((a) => [a.id, a.name])).toEqual([['claude', 'claude'], ['antigravity', 'antigravity'], ['antigravity-cli', 'antigravity-cli']]);
    expect(out[1].usage).toBe(usage);
  });

  it('nenhum em uso: um cartão "Antigravity", o que tem números; sem números, o do CLI (Windows e Unix)', () => {
    expect(usageBarAccounts([app(), cli()]).map((a) => [a.id, a.name])).toEqual([['antigravity-cli', 'Antigravity']]);
    const noUsage = [app(), cli({ usage: undefined })];
    expect(usageBarAccounts(noUsage).map((a) => a.id)).toEqual(['antigravity-cli']);
    const unix = [acc('x', 'antigravity', '/h/.gemini/antigravity'), acc('y', 'antigravity', '/h/.gemini/antigravity-cli/')];
    expect(usageBarAccounts(unix).map((a) => a.id)).toEqual(['y']);
  });

  it('uma conta só do Antigravity: nada muda (nem o nome)', () => {
    const list = [claude, cli()];
    expect(usageBarAccounts(list)).toEqual(list);
  });
});
