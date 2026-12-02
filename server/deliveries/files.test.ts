import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../test/fixtures';
import { checkFile, DELIVERY_FILE_MAX_BYTES, fileType, insideKnownFolder, pathProblem } from './files';

describe('arquivos das entregas', () => {
  it('só tipos de ver e nada com cara de segredo', () => {
    expect(fileType('/a/b.PNG')).toEqual({ kind: 'image', type: 'image/png' });
    expect(fileType('/a/b.pdf')?.kind).toBe('pdf');
    expect(fileType('/a/b.json')).toBeUndefined();
    expect(fileType('/a/b.constructor')).toBeUndefined();
    expect(pathProblem('/Users/a/p/relatorio.pdf', 'linux')).toBeUndefined();
    for (const bad of ['/Users/a/.ssh/x.png', '/Users/a/p/.env.png', '/Users/a/p/secret-plan.pdf', '/Users/a/p/server.key', '/Users/a/.aws/c.txt', '/Users/a/.habblaud/remote-tls/ca.pdf', 'rel.png', '/a/../b.png', '/a/b.sh', '/a/id_ed25519']) {
      expect(pathProblem(bad, 'linux'), bad).toBeDefined();
    }
  });

  it('nomes em português e chaves sem prefixo também são segredo', () => {
    // O nome ganha extensão de ver: `kdbx`, `txt`, `csv` não passam sozinhos, mas o nome mostra o segredo.
    for (const bad of ['/Users/a/p/credenciais.csv', '/Users/a/p/credenciais-bancarias.txt', '/Users/a/p/senhas.pdf', '/Users/a/p/chaves.csv', '/Users/a/p/claves.csv', '/Users/a/p/segredo.txt', '/Users/a/p/cofre.kdbx.png', '/Users/a/p/id_ed25519.png', '/Users/a/p/id_rsa.pdf', '/Users/a/p/api_key.txt', '/Users/a/p/apikey.txt', '/Users/a/p/auth.yaml.png', '/Users/a/p/access-key.csv']) {
      expect(pathProblem(bad, 'linux'), bad).toBeDefined();
    }
    // Palavras que só lembram segredo de longe continuam aparecendo.
    for (const ok of ['/Users/a/p/relatorio.pdf', '/Users/a/p/chaveamento.pdf', '/Users/a/p/conclave.pdf', '/Users/a/p/monkey.png', '/Users/a/p/carteira-de-identidade.png']) {
      expect(pathProblem(ok, 'linux'), ok).toBeUndefined();
    }
  });

  it('reconhece nomes sensíveis em vários idiomas antes de extensões de visualização', () => {
    for (const bad of [
      '/fixtures/CONTRASEÑAS.HTML', '/fixtures/contrase\u006e\u0303as.docx', '/fixtures/secretos.log',
      '/fixtures/dados.2026.kdbx.webp', '/fixtures/dados.pem.final.pdf', '/fixtures/credenciais.pptx',
      '/fixtures\\chaves.csv', '/fixtures\\.ssh\\tela.png', '/fixtures\\.config\\gh\\tela.png',
    ]) {
      expect(pathProblem(bad, 'linux'), bad).toBe('arquivo protegido');
    }
    for (const ok of ['/fixtures/keyboard.png', '/fixtures/monkey.png', '/fixtures/chaveiro.png', '/fixtures\\relatorio.pdf']) {
      expect(pathProblem(ok, 'linux'), ok).toBeUndefined();
    }
    expect(pathProblem('/fixtures\\..\\tela.png', 'linux')).toBe('caminho inválido');
  });

  it('preserva capturas e documentos que só mencionam autenticação, identificadores ou chaves', () => {
    const files = [
      'auth-flow.png', 'login-auth.png', 'id-card.png', 'user-id.png',
      'key-art.png', 'keys-diagram.png', 'api-keys-page.png', 'chaves-de-acesso.png',
      'hotkeys.png', 'screenshot.png', 'relatorio-final.pdf',
    ];
    for (const file of files) {
      expect(pathProblem('/fixtures/' + file, 'linux'), file).toBeUndefined();
      expect(pathProblem('/fixtures\\' + file, 'linux'), file).toBeUndefined();
      expect(pathProblem('C:/fixtures/' + file, 'win32'), file).toBeUndefined();
      expect(pathProblem('C:\\fixtures\\' + file, 'win32'), file).toBeUndefined();
    }
  });

  it('protege nomes de chaves completos e arquivos de configuração de autenticação', () => {
    const files = [
      'key.txt', 'keys.csv', 'chave.txt', 'chaves.csv', 'claves.csv',
      'api-keys.txt', 'access-key.csv', 'private-key.txt', 'private key.txt',
      'auth.json.png', 'auth.yaml.png', 'AUTH.YML.PDF',
    ];
    for (const file of files) {
      expect(pathProblem('/fixtures/' + file, 'linux'), file).toBe('arquivo protegido');
      expect(pathProblem('C:/fixtures/' + file, 'win32'), file).toBe('arquivo protegido');
    }
  });

  it('checkFile: confere o caminho real (link para segredo cai), tamanho e tipo', () => {
    const fs = (real: string, size = 10, file = true) => ({ realpath: () => real, stat: () => ({ isFile: () => file, size }) });
    expect(checkFile('/Users/a/p/x.png', fs('/Users/a/p/x.png'), 'linux')).toEqual({ path: '/Users/a/p/x.png', size: 10 });
    expect(checkFile('/Users/a/p/x.png', fs('/Users/a/.ssh/x.png'), 'linux')).toEqual({ error: 'arquivo protegido' });
    expect(checkFile('/Users/a/p/x.png', fs('/Users/a/p/api_key.txt'), 'linux')).toEqual({ error: 'arquivo protegido' });
    expect(checkFile('/Users/a/p/x.png', fs('/Users/a/p/x.png', DELIVERY_FILE_MAX_BYTES + 1), 'linux')).toHaveProperty('error');
    expect(checkFile('/Users/a/p/x.png', fs('/Users/a/p/x.png', 1, false), 'linux')).toEqual({ error: 'não é um arquivo' });
    expect(checkFile('/nao/existe.png', { ...fs(''), realpath: () => { throw new Error('fixture ausente'); } }, 'linux')).toEqual({ error: 'arquivo não encontrado' });
  });

  it('no Windows: letra de unidade com "\\" ou "/"; nada de rede, dispositivo, fluxo alternativo ou nome terminado em ponto', () => {
    for (const ok of ['C:\\Users\\a\\p\\relatorio.pdf', 'c:/Users/a/p/print.PNG', 'D:\\proj\\docs\\tela ção.png']) {
      expect(pathProblem(ok, 'win32'), ok).toBeUndefined();
    }
    const bad = [
      '\\\\servidor\\pasta\\x.png',
      '//servidor/pasta/x.png',
      '\\\\?\\C:\\a\\x.png',
      '\\\\.\\C:\\a\\x.png',
      'C:x.png',
      '\\Users\\a\\p\\x.png',
      '/Users/a/p/x.png',
      'rel\\x.png',
      'C:\\a\\x.png:oculto.png',
      'C:\\a\\..\\b.png',
      'C:\\Users\\a\\.ssh.\\x.png',
      'C:\\Users\\a\\p\\x.png ',
      'C:\\Users\\a\\.ssh\\x.png',
      'C:\\Users\\a\\.SSH\\x.png',
      'C:\\Users\\a\\p\\.env.png',
      'C:\\Users\\a\\p\\Senha do banco.pdf',
      'C:\\Users\\a\\.habblaud\\remote-tls\\ca.pdf',
      'C:\\a\\b.ps1',
      'C:\\a\\NUL.png',
    ];
    for (const b of bad) expect(pathProblem(b, 'win32'), b).toBeDefined();
    // Fora do Windows, "C:\..." não é um caminho absoluto.
    expect(pathProblem('C:\\Users\\a\\p\\relatorio.pdf', 'linux')).toBe('caminho inválido');
  });

  it('no Windows mantém o filtro de segredos com os dois separadores', () => {
    for (const root of ['C:/fixtures/', 'C:\\fixtures\\']) {
      for (const file of ['credenciais.csv', 'chaves.csv', 'claves.csv', 'contraseñas.pdf', 'api_key.txt', 'cofre.kdbx.png', 'id_rsa.pdf']) {
        expect(pathProblem(root + file, 'win32'), file).toBe('arquivo protegido');
      }
      for (const file of ['keyboard.png', 'monkey.png', 'chaveiro.png', 'relatorio.pdf']) {
        expect(pathProblem(root + file, 'win32'), file).toBeUndefined();
      }
    }
  });

  it('checkFile no Windows: o caminho real decide (nome curto de pasta protegida e unidade de rede caem)', () => {
    const fs = (real: string) => ({ realpath: () => real, stat: () => ({ isFile: () => true, size: 10 }) });
    expect(checkFile('C:\\Users\\a\\p\\x.png', fs('C:\\Users\\a\\p\\x.png'), 'win32')).toEqual({ path: 'C:\\Users\\a\\p\\x.png', size: 10 });
    expect(checkFile('C:\\Users\\a\\SSH~1\\x.png', fs('C:\\Users\\a\\.ssh\\x.png'), 'win32')).toEqual({ error: 'arquivo protegido' });
    const network = { ...fs('\\\\servidor\\pasta\\x.png'), stat: vi.fn() };
    expect(checkFile('Z:\\x.png', network, 'win32')).toEqual({ error: 'caminho inválido' });
    expect(network.stat).not.toHaveBeenCalled();
  });

  it('verifica o destino de symlink ou junction e o limite da pasta conhecida no disco', () => {
    const { dir, cleanup } = tempDir();
    try {
      const root = join(dir, 'projeto');
      const outside = join(dir, 'fora');
      const protectedDir = join(outside, '.ssh');
      mkdirSync(root);
      mkdirSync(protectedDir, { recursive: true });
      writeFileSync(join(outside, 'tela.png'), 'fixture');
      writeFileSync(join(protectedDir, 'tela.png'), 'fixture');
      writeFileSync(join(root, 'local.png'), 'fixture');

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      symlinkSync(outside, join(root, 'externo'), linkType);
      symlinkSync(protectedDir, join(root, 'protegido'), linkType);

      const opts = { accountDirs: [], roots: [realpathSync.native(root)] };
      const local = checkFile(join(root, 'local.png'));
      const linked = checkFile(join(root, 'externo', 'tela.png'));
      expect(local).toHaveProperty('path');
      expect('path' in local && insideKnownFolder(local.path, opts)).toBe(true);
      expect(linked).toHaveProperty('path', realpathSync.native(join(outside, 'tela.png')));
      expect('path' in linked && insideKnownFolder(linked.path, opts)).toBe(false);
      expect(checkFile(join(root, 'protegido', 'tela.png'))).toEqual({ error: 'arquivo protegido' });
    } finally {
      cleanup();
    }
  });

  it.runIf(process.platform === 'win32')('checkFile no Windows, no disco: devolve o caminho com as letras que estão no disco', () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = join(dir, 'Tela.png');
      writeFileSync(file, 'x');
      expect(checkFile(file.toUpperCase())).toEqual({ path: realpathSync.native(file), size: 1 });
      expect(checkFile(join(dir, 'nao-existe.png'))).toEqual({ error: 'arquivo não encontrado' });
    } finally {
      cleanup();
    }
  });

  it('insideKnownFolder: só pastas de projeto que alguma conta conhece, as temporárias e os anexos', () => {
    const known = new Set(['/h/.claude/projects/-Users-ana-loja', '/h/.claude-2/projects/-Users-ana-x-y']);
    const opts = { accountDirs: ['/h/.claude', '/h/.claude-2'], roots: ['/tmp', '/h/.habblaud/attachments'], exists: (p: string) => known.has(p) };
    expect(insideKnownFolder('/Users/ana/loja/docs/print.png', opts, 'linux')).toBe(true);
    expect(insideKnownFolder('/Users/ana/x-y/a.pdf', opts, 'linux')).toBe(true);
    expect(insideKnownFolder('/tmp/claude/scratch/tela.png', opts, 'linux')).toBe(true);
    expect(insideKnownFolder('/h/.habblaud/attachments/20261013-ab/foto.jpg', opts, 'linux')).toBe(true);
    // Fora dos projetos: o resto da pasta pessoal, outra pasta de projeto que ninguém usou e o próprio "/Users".
    expect(insideKnownFolder('/Users/ana/Documents/extrato.pdf', opts, 'linux')).toBe(false);
    expect(insideKnownFolder('/Users/ana/lojas/a.png', opts, 'linux')).toBe(false);
    expect(insideKnownFolder('/tmpx/a.png', opts, 'linux')).toBe(false);
  });

  it('insideKnownFolder no Windows distingue pasta conhecida de prefixo e recusa caminhos estrangeiros', () => {
    const opts = {
      accountDirs: ['C:\\Conta\\.claude'],
      roots: ['C:\\Users\\Ana\\Temp'],
      exists: (p: string) => p === 'C:\\Conta\\.claude\\projects\\C--Users-Ana-Projeto',
    };
    expect(insideKnownFolder('C:\\Users\\Ana\\Projeto\\telas\\a.png', opts, 'win32')).toBe(true);
    expect(insideKnownFolder('c:/Users/Ana/Temp/a.png', opts, 'win32')).toBe(true);
    expect(insideKnownFolder('C:/Users/Ana/TempExtra/a.png', opts, 'win32')).toBe(false);
    expect(insideKnownFolder('C:/Users/Ana/Temp/../fora/a.png', opts, 'win32')).toBe(false);
    expect(insideKnownFolder('/Users/Ana/Temp/a.png', opts, 'win32')).toBe(false);
  });
});
