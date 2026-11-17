import { writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTerminalParser } from '../sources/terminal';
import { tempDir } from '../test/fixtures';
import { DeliveryIndex, headlineOf, linkedFiles, parseTurns, summaryOf } from './deliveries';

/**
 * Os caminhos seguem o sistema do servidor: POSIX, ou letra de unidade e "\" no Windows. linkedFiles recebe a
 * plataforma e é testada com as duas em qualquer sistema. O DeliveryIndex usa a do processo: o teste com caminhos
 * "C:\..." só roda no Windows, porque fora dele "C:\..." não é caminho absoluto.
 */
const WINDOWS = process.platform === 'win32';

const ts = (s: number) => new Date(Date.UTC(2026, 9, 12, 12, 0, s)).toISOString();
const user = (id: string, s: number, text: string) => ({ type: 'user', uuid: id, timestamp: ts(s), message: { role: 'user', content: text } });
const tool = (id: string, s: number, name: string, input: object) => ({
  type: 'assistant',
  uuid: id,
  timestamp: ts(s),
  message: { id: `m-${id}`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t-${id}`, name, input }] },
});
const shot = (id: string, s: number, data: string) => ({
  type: 'user',
  uuid: id,
  timestamp: ts(s),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-x', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] },
});
const say = (id: string, s: number, text: string, stop = 'end_turn') => ({
  type: 'assistant',
  uuid: id,
  timestamp: ts(s),
  message: { id: `m-${id}`, role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] },
});

const REPLY = `**O relatório está pronto** e foi enviado. Veja [o PDF](/Users/ana/proj/relatorio.pdf) e ./telas/antes.png.

| a | b |
|---|---|

Em poucas palavras: o relatório de vendas agora mostra o último dia certo, e o PDF está na pasta do projeto para a BA conferir.`;

function transcript(project = '/Users/ana/proj', windows = false): string[] {
  const paths = windows ? win32 : posix;
  const print = paths.join(project, 'print.png');
  const protectedFile = paths.join(project, '..', '.ssh', 'id_rsa');
  const reply = REPLY.replace('/Users/ana/proj/relatorio.pdf', paths.join(project, 'relatorio.pdf'));
  return [
    user('u1', 0, 'Corrija o relatório de vendas'),
    tool('a1', 1, 'Edit', { file_path: '/Users/ana/proj/src/x.ts', old_string: 'a', new_string: 'b' }),
    say('a2', 2, 'Ainda trabalhando, já volto.', 'tool_use'),
    shot('r1', 3, 'AAAA'),
    shot('r2', 4, 'BBBB'),
    shot('r3', 5, 'CCCC'),
    tool('a3', 6, 'SendUserFile', { files: [print, protectedFile], caption: 'A tela nova' }),
    say('a4', 7, reply),
    user('u2', 8, 'Obrigado'),
    say('a5', 9, 'De nada!'),
    user('u3', 10, 'Agora rode os testes'),
    tool('a6', 11, 'Bash', { command: 'npm test' }),
    say('a7', 12, 'Rodando os testes… ainda falta a parte de integração, já volto.', 'tool_use'),
  ].map((l) => JSON.stringify(l));
}

describe('entregas: texto', () => {
  it('manchete = primeira frase sem markdown; resumo = último parágrafo corrido', () => {
    expect(headlineOf(REPLY)).toBe('O relatório está pronto e foi enviado.');
    expect(summaryOf(REPLY, headlineOf(REPLY))).toMatch(/^Em poucas palavras: o relatório de vendas agora mostra/);
    expect(summaryOf('Uma frase só, sem resumo nenhum aqui dentro.', 'x')).toBeUndefined();
    expect(headlineOf('# Título\n\n' + 'palavra '.repeat(60))).toMatch(/…$/);
  });

  it('links para arquivos de ver: absolutos, relativos ao projeto; nada protegido', () => {
    expect(linkedFiles(REPLY, '/Users/ana/proj', 'linux')).toEqual(['/Users/ana/proj/relatorio.pdf']);
    expect(linkedFiles('veja [a](telas/a.png) e [b](https://x.com/b.png) e /Users/ana/.ssh/k.png', '/Users/ana/proj', 'linux')).toEqual(['/Users/ana/proj/telas/a.png']);
    expect(linkedFiles('[c](relativo.png)', undefined, 'linux')).toEqual([]);
  });

  it('links no Windows: letra de unidade com "\\" ou "/", file:// e relativos ao projeto; nada de rede nem protegido', () => {
    const proj = 'C:\\Users\\ana\\proj';
    expect(linkedFiles('Veja [o PDF](C:\\Users\\ana\\proj\\relatorio.pdf) e `C:/Users/ana/proj/telas/depois.png`.', proj, 'win32')).toEqual([
      'C:\\Users\\ana\\proj\\relatorio.pdf',
      'C:\\Users\\ana\\proj\\telas\\depois.png',
    ]);
    expect(linkedFiles('[a](telas\\a.png), [b](file:///C:/Users/ana/proj/b.png) e [c](https://x.com/c.png)', proj, 'win32')).toEqual([
      'C:\\Users\\ana\\proj\\telas\\a.png',
      'C:\\Users\\ana\\proj\\b.png',
    ]);
    expect(linkedFiles('[d](\\\\servidor\\pasta\\d.png), [e](C:\\Users\\ana\\.ssh\\e.png) e \\\\servidor\\pasta\\f.png', proj, 'win32')).toEqual([]);
    expect(linkedFiles('[g](relativo.png)', undefined, 'win32')).toEqual([]);
    // Um "C:\..." num servidor que não é Windows continua de fora.
    expect(linkedFiles('[h](C:\\Users\\ana\\proj\\h.png)', '/Users/ana/proj', 'linux')).toEqual([]);
  });

  it('preserva espaços e Unicode em links, URLs locais e caminhos citados', () => {
    const project = 'C:\\Projeto da Ana';
    const text = [
      '[a](<C:\\Projeto da Ana\\revisão.png>)',
      '[b](file:///C:/Projeto%20da%20Ana/vers%C3%A3o.pdf)',
      '"C:/Projeto da Ana/ilustração.png"',
      'file:///C:/Projeto%20da%20Ana/foto.png',
      '[c](.\\esboço.png)',
    ].join(' ');
    expect(linkedFiles(text, project, 'win32')).toEqual([
      project + '\\revisão.png', project + '\\versão.pdf', project + '\\esboço.png',
      project + '\\ilustração.png', project + '\\foto.png',
    ]);
    expect(linkedFiles('[a](</projeto fictício/revisão.png>) e [b](file:///projeto%20fict%C3%ADcio/vers%C3%A3o.pdf)', undefined, 'linux'))
      .toEqual(['/projeto fictício/revisão.png', '/projeto fictício/versão.pdf']);
  });

  it('recusa travessia antes de normalizar, caminhos de outra plataforma e fluxos alternativos', () => {
    const text = '[a](../fora.png) [b](sub/%2E%2E/tela.png) [c](/projeto/tela.png) [d](C:tela.png) '
      + '[e](C:/Projeto/tela.png:7) C:/Projeto/tela.png:fluxo [f](file://servidor/pasta/tela.png)';
    expect(linkedFiles(text, 'C:\\Projeto', 'win32')).toEqual([]);
    expect(linkedFiles('[a](../fora.png) [b](file:///C:/Projeto/tela.png) [c](//servidor/pasta/tela.png)', '/projeto', 'linux')).toEqual([]);
    expect(linkedFiles('[a](<C:/Projeto/tela.png >) [b](C:/Projeto/.config/./gh/tela.png)', 'C:\\Projeto', 'win32')).toEqual([]);
  });
});

describe('entregas: pedidos do transcript', () => {
  it('só o texto que encerrou a vez vale; anexos, capturas (as 2 últimas) e contagem', () => {
    const { turns, last } = parseTurns(transcript(), createTerminalParser());
    expect(turns.map((t) => t.start.text)).toEqual(['Corrija o relatório de vendas', 'Obrigado']);
    const t = turns[0];
    expect([t.tools, t.edited.size, t.ended, t.text.startsWith('**O relatório')]).toEqual([2, 1, true, true]);
    expect(t.files.map((f) => f.path)).toEqual(['/Users/ana/proj/print.png', '/Users/ana/.ssh/id_rsa']);
    expect(t.captures.map((c) => c.data)).toEqual(['BBBB', 'CCCC']);
    expect(last?.start.text).toBe('Agora rode os testes');
    expect(last?.ended).toBe(false);
  });

  it('DeliveryIndex: monta as entregas, ids opacos e nada de arquivo protegido', async () => {
    const { dir, cleanup } = tempDir();
    onTestFinished(cleanup);
    const path = join(dir, 's.jsonl');
    const project = WINDOWS ? 'C:\\Users\\ana\\proj' : '/Users/ana/proj';
    const print = join(project, 'print.png');
    writeFileSync(path, transcript(project, WINDOWS).join('\n') + '\n');
    let busy = true;
    const idx = new DeliveryIndex({
      sessions: async () => [{ account: '.claude', sessionId: 's1', projectDir: 'p', project, lastAt: 1, size: 1, open: true, agentId: 'ag' }],
      resolve: () => ({ path, createParser: createTerminalParser }),
      isBusy: () => busy,
      agentName: () => 'Estela',
    });
    const list = await idx.list();
    expect(list).toHaveLength(1);
    const d = list[0];
    expect(d).toMatchObject({ agentName: 'Estela', request: 'Corrija o relatório de vendas', headline: 'O relatório está pronto e foi enviado.', tools: 2, edited: 1 });
    expect(d.attachments.map((a) => [a.name, a.kind, a.caption ?? '', !!a.capture])).toEqual([
      ['print.png', 'image', 'A tela nova', false],
      ['relatorio.pdf', 'pdf', '', false],
      ['tela-1.png', 'image', 'Tela capturada pelo agente', true],
      ['tela-2.png', 'image', 'Tela capturada pelo agente', true],
    ]);
    expect(d.attachments[0].id).toMatch(/^[a-f0-9]{20}$/);
    expect(JSON.stringify(list)).not.toContain(JSON.stringify(print));
    expect(JSON.stringify(list)).not.toContain('.ssh');
    expect(idx.attachment(d.attachments[0].id)).toMatchObject({ kind: 'file', path: print, type: 'image/png' });
    expect(idx.attachment(d.attachments[2].id)).toMatchObject({ kind: 'capture', type: 'image/png' });
    expect(idx.attachment('nao-existe')).toBeUndefined();
    // "De nada!" sem ferramentas não é entrega; o último pedido conta só quando o agente para.
    busy = false;
    expect((await idx.list()).map((x) => x.request)).toEqual(['Corrija o relatório de vendas']);
  });

  it.runIf(WINDOWS)('DeliveryIndex no Windows: os anexos com letra de unidade entram, o protegido e o de rede não', async () => {
    const { dir, cleanup } = tempDir();
    onTestFinished(cleanup);
    const path = join(dir, 's.jsonl');
    const reply = `**O relatório está pronto** e foi enviado. Veja [o PDF](C:\\Users\\ana\\proj\\relatorio.pdf) e [a rede](\\\\servidor\\pasta\\rede.png).

Em poucas palavras: o relatório de vendas agora mostra o último dia certo, e o PDF está na pasta do projeto para a BA conferir.`;
    const lines = [
      user('u1', 0, 'Corrija o relatório de vendas'),
      tool('a1', 1, 'SendUserFile', { files: ['C:\\Users\\ana\\proj\\print.png', 'C:\\Users\\ana\\.ssh\\id_rsa'], caption: 'A tela nova' }),
      say('a2', 2, reply),
      user('u2', 3, 'Obrigado'),
    ].map((l) => JSON.stringify(l));
    writeFileSync(path, lines.join('\n') + '\n');
    const idx = new DeliveryIndex({
      sessions: async () => [{ account: '.claude', sessionId: 's1', projectDir: 'p', project: 'C:\\Users\\ana\\proj', lastAt: 1, size: 1, open: true, agentId: 'ag' }],
      resolve: () => ({ path, createParser: createTerminalParser }),
      isBusy: () => false,
    });
    const list = await idx.list();
    expect(list).toHaveLength(1);
    expect(list[0].attachments.map((a) => [a.name, a.kind, a.caption ?? ''])).toEqual([
      ['print.png', 'image', 'A tela nova'],
      ['relatorio.pdf', 'pdf', ''],
    ]);
    expect(JSON.stringify(list)).not.toContain('.ssh');
    expect(idx.attachment(list[0].attachments[0].id)).toMatchObject({ kind: 'file', path: 'C:\\Users\\ana\\proj\\print.png', type: 'image/png' });
  });
});
