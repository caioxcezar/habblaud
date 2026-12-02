import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findWhisper, parseWhisperJson } from './whisper';

describe('Whisper local', () => {
  it('lê texto e idioma do JSON do whisper-cli, sem marcas de silêncio', () => {
    const raw = JSON.stringify({ result: { language: 'pt' }, transcription: [{ text: ' Crie um agente' }, { text: ' para o relatório. [BLANK_AUDIO]' }] });
    expect(parseWhisperJson(raw)).toEqual({ text: 'Crie um agente para o relatório.', lang: 'pt' });
    expect(parseWhisperJson('{}')).toEqual({ text: '', lang: '' });
  });

  it('acha binários e o melhor modelo multilíngue (nunca um .en)', () => {
    // Os modelos ficam na pasta pessoal: o caminho é montado com o separador do sistema (join).
    const small = join('/h', '.local', 'share', 'whisper', 'ggml-small.bin');
    const base = join('/h', '.local', 'share', 'whisper', 'ggml-base.bin');
    const have = new Set(['/opt/homebrew/bin/whisper-cli', '/opt/homebrew/bin/ffmpeg', join('/h', '.whisper', 'ggml-base.en.bin'), base, small]);
    const setup = findWhisper({ HOME: '/h', PATH: '' }, (p) => have.has(p));
    expect(setup).toEqual({ bin: '/opt/homebrew/bin/whisper-cli', ffmpeg: '/opt/homebrew/bin/ffmpeg', model: small, langs: ['pt', 'en'] });
    have.delete(small);
    have.delete(base);
    expect(findWhisper({ HOME: '/h', PATH: '' }, (p) => have.has(p))).toHaveProperty('missing');
    expect(findWhisper({ HOME: '/h', PATH: '' }, () => false)).toEqual({ missing: 'whisper-cli (brew install whisper-cpp)' });
    expect(findWhisper({ HOME: '/h', PATH: '', HABBLAUD_DICTATION_LANGS: 'en, pt, xx-bad' }, () => true)).toMatchObject({ langs: ['en', 'pt'] });
  });

  it('no Windows acha whisper-cli.exe e ffmpeg.exe no PATH (pastas com espaço, acento e aspas)', () => {
    const home = 'C:\\Users\\Zoë Ação';
    const model = join(home, '.whisper', 'ggml-base.bin');
    const bin = win32.join('C:\\Program Files\\whisper ção\\bin', 'whisper-cli.exe');
    const ffmpeg = win32.join('D:\\ffmpeg\\bin', 'ffmpeg.exe');
    const have = new Set([bin, ffmpeg, model]);
    const env = { HOME: home, PATH: 'C:\\Windows\\System32;;"C:\\Program Files\\whisper ção\\bin"; D:\\ffmpeg\\bin ' };
    expect(findWhisper(env, (p) => have.has(p), 'win32')).toEqual({ bin, ffmpeg, model, langs: ['pt', 'en'] });
  });

  it('no Windows ignora o nome sem extensão e os .cmd/.bat, que o execFile não roda sem shell', () => {
    const dir = 'C:\\tools';
    const have = new Set([win32.join(dir, 'whisper-cli'), win32.join(dir, 'whisper-cli.cmd'), win32.join(dir, 'whisper-cli.bat')]);
    expect(findWhisper({ HOME: 'C:\\Users\\z', PATH: dir }, (p) => have.has(p), 'win32')).toEqual({ missing: 'whisper-cli (brew install whisper-cpp)' });
  });

  it('no Linux e no macOS procura o nome sem extensão, com ":" no PATH', () => {
    const seen: string[] = [];
    const bin = posix.join('/home/zoë/my bin', 'whisper-cli');
    const ffmpeg = posix.join('/usr/bin', 'ffmpeg');
    const model = join('/home/zoë', '.local', 'share', 'whisper', 'ggml-small.bin');
    const have = new Set([bin, ffmpeg, model]);
    const exists = (p: string) => (seen.push(p), have.has(p));
    for (const platform of ['linux', 'darwin'] as const) {
      seen.length = 0;
      expect(findWhisper({ HOME: '/home/zoë', PATH: '/usr/bin:/home/zoë/my bin' }, exists, platform)).toEqual({ bin, ffmpeg, model, langs: ['pt', 'en'] });
      expect(seen.filter((p) => /\.(exe|com)$/i.test(p))).toEqual([]);
    }
  });

  it('os caminhos configurados mandam, e um configurado que não existe conta como ausente', () => {
    const bin = 'C:\\Meus Programas\\Ação\\whisper-cli.exe';
    const ffmpeg = '/opt/ffmpeg ção/ffmpeg';
    const model = 'D:\\modelos\\ggml-medium.bin';
    const env = { HOME: '/h', PATH: '', HABBLAUD_WHISPER_BIN: ` ${bin} `, HABBLAUD_FFMPEG_BIN: ffmpeg, HABBLAUD_WHISPER_MODEL: model };
    const have = new Set([bin, ffmpeg, model, '/opt/homebrew/bin/whisper-cli', '/opt/homebrew/bin/ffmpeg']);
    expect(findWhisper(env, (p) => have.has(p), 'win32')).toEqual({ bin, ffmpeg, model, langs: ['pt', 'en'] });
    have.delete(model);
    expect(findWhisper(env, (p) => have.has(p), 'win32')).toHaveProperty('missing');
    have.delete(ffmpeg);
    expect(findWhisper(env, (p) => have.has(p), 'win32')).toEqual({ missing: 'ffmpeg (brew install ffmpeg)' });
  });

  it('acha executáveis e modelo de verdade no disco deste sistema (pasta com espaço e acento)', () => {
    const root = mkdtempSync(join(tmpdir(), 'habblaud whisper ção-'));
    try {
      const ext = process.platform === 'win32' ? '.exe' : '';
      const binDir = join(root, 'Program Files', 'whisper ção');
      const home = join(root, 'Zoë Ação');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(home, '.whisper'), { recursive: true });
      for (const name of ['whisper-cli', 'ffmpeg']) writeFileSync(join(binDir, name + ext), '', { mode: 0o755 });
      writeFileSync(join(home, '.whisper', 'ggml-base.en.bin'), '');
      writeFileSync(join(home, '.whisper', 'ggml-base.bin'), '');
      // Ignora as instalações do Homebrew desta máquina, que têm prioridade sobre o PATH.
      const exists = (p: string) => !/^\/(opt\/homebrew|usr\/local)\//.test(p) && existsSync(p);
      expect(findWhisper({ HOME: home, PATH: binDir }, exists)).toEqual({
        bin: join(binDir, `whisper-cli${ext}`),
        ffmpeg: join(binDir, `ffmpeg${ext}`),
        model: join(home, '.whisper', 'ggml-base.bin'),
        langs: ['pt', 'en'],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
