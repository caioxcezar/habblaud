// Cartão de uso do Antigravity: sem números, o cartão manda rodar `npm run antigravity:install -- --uso` e o botão
// "Como funciona" abre a ajuda do Antigravity (não o passo a passo do Claude Code). Claude Code e Codex seguem como em
// usage-source.test.ts.
import { describe, expect, it } from 'vitest';
import type { AccountInfo } from '../../../shared/types';
import { hasSeveralAntigravity, usageBarAccounts, usageHowVisible, usageMessage, usageSetupVisible } from './usage';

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
  it('App sem números com a cota na outra conta do Antigravity: a mensagem manda ver a dica (a da opção), não instalar o agy', () => {
    expect(usageMessage(ag, true)).toEqual(['sem dados próprios: veja a dica', 'sem dados']);
  });
  it('a opção "mesma conta Google" só aparece com mais de uma conta do Antigravity', () => {
    const a = (provider: string) => ({ provider }) as unknown as AccountInfo;
    expect(hasSeveralAntigravity([a('claude'), a('antigravity')])).toBe(false);
    expect(hasSeveralAntigravity([a('antigravity'), a('antigravity')])).toBe(true);
  });
});

describe('barra de uso: Antigravity App e CLI', () => {
  const acc = (id: string, provider: string, configDir: string, extra: Record<string, unknown> = {}) =>
    ({ id, name: id, provider, configDir, sessions: 0, usageStatus: 'ok', ...extra }) as unknown as AccountInfo;
  const usage = { fetchedAt: 1, sevenDay: { utilization: 10 } };
  const claude = acc('claude', 'claude', '/h/.claude');
  const codex = acc('codex', 'codex', '/h/.codex');
  const app = (extra: Record<string, unknown> = {}) => acc('antigravity', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity', extra);
  const cli = (extra: Record<string, unknown> = {}) => acc('antigravity-cli', 'antigravity', 'C:\\Users\\a\\.gemini\\antigravity-cli', { usage, ...extra });
  /** O usuário confirmou em Configurações que o App e o agy usam a mesma conta Google. */
  const SAME = true;

  it('conta desconhecida (opção desligada, o padrão): dois cartões, cada um com os seus dados, sem copiar a cota', () => {
    const out = usageBarAccounts([claude, app(), cli()], [{ account: 'antigravity', status: 'working' }]);
    expect(out.map((a) => [a.id, a.name, a.usage ?? null])).toEqual([
      ['claude', 'claude', null],
      ['antigravity', 'antigravity', null],
      ['antigravity-cli', 'antigravity-cli', usage],
    ]);
  });

  it('contas diferentes (opção desligada): dois cartões sem cota copiada, com os dois em uso ou nenhum', () => {
    const both = usageBarAccounts(
      [app(), cli()],
      [
        { account: 'antigravity', status: 'idle' },
        { account: 'antigravity-cli', status: 'working' },
      ],
      false,
    );
    expect(both.map((a) => [a.id, a.usage ?? null])).toEqual([['antigravity', null], ['antigravity-cli', usage]]);
    expect(usageBarAccounts([app(), cli()], [], false).map((a) => [a.id, a.usage ?? null])).toEqual([['antigravity', null], ['antigravity-cli', usage]]);
  });

  it('mesma conta e só um em uso: um cartão "Antigravity" com a cota', () => {
    expect(usageBarAccounts([app({ sessions: 2 }), cli()], [], SAME).map((a) => [a.id, a.name, a.usage])).toEqual([['antigravity', 'Antigravity', usage]]);
  });

  it('mesma conta, só o App em uso: um cartão "Antigravity" (o do App) no lugar do primeiro, com a cota que veio do agy', () => {
    const out = usageBarAccounts([claude, app(), codex, cli()], [{ account: 'antigravity', status: 'working' }], SAME);
    expect(out.map((a) => [a.id, a.name])).toEqual([['claude', 'claude'], ['antigravity', 'Antigravity'], ['codex', 'codex']]);
    expect(out[1].usage).toBe(usage);
  });

  it('mesma conta, só o CLI em uso (sessão aberta): um cartão "Antigravity", o do CLI', () => {
    const out = usageBarAccounts([app(), cli({ sessions: 1 })], [{ account: 'antigravity', status: 'offline' }], SAME);
    expect(out.map((a) => [a.id, a.name])).toEqual([['antigravity-cli', 'Antigravity']]);
  });

  it('mesma conta, App e CLI em uso: os dois cartões, separados, e o do App mostra a mesma cota', () => {
    const out = usageBarAccounts([claude, app(), cli()], [
      { account: 'antigravity', status: 'idle' },
      { account: 'antigravity-cli', status: 'working' },
    ], SAME);
    expect(out.map((a) => [a.id, a.name])).toEqual([['claude', 'claude'], ['antigravity', 'antigravity'], ['antigravity-cli', 'antigravity-cli']]);
    expect(out[1].usage).toBe(usage);
  });

  it('mesma conta, nenhum em uso: um cartão "Antigravity", o que tem números; sem números, o do CLI (Windows e Unix)', () => {
    expect(usageBarAccounts([app(), cli()], [], SAME).map((a) => [a.id, a.name])).toEqual([['antigravity-cli', 'Antigravity']]);
    const noUsage = [app(), cli({ usage: undefined })];
    expect(usageBarAccounts(noUsage, [], SAME).map((a) => a.id)).toEqual(['antigravity-cli']);
    const unix = [acc('x', 'antigravity', '/h/.gemini/antigravity'), acc('y', 'antigravity', '/h/.gemini/antigravity-cli/')];
    expect(usageBarAccounts(unix, [], SAME).map((a) => a.id)).toEqual(['y']);
  });

  it('uma conta só do Antigravity: nada muda (nem o nome)', () => {
    const list = [claude, cli()];
    expect(usageBarAccounts(list, [], SAME)).toEqual(list);
  });
});
