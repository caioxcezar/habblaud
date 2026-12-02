import { describe, expect, it } from 'vitest';
import { hookCommand } from '../../scripts/codex-install';

describe('hookCommand no Windows', () => {
  it('gera um comando sem aspas e com "/", que cmd, PowerShell e bash executam', () => {
    expect(hookCommand('C:\\Users\\dev\\Tools\\habblaud\\mod\\habblaud-codex\\hook.mjs', 'C:\\Program Files\\nodejs\\node.exe', 'win32')).toBe(
      'node C:/Users/dev/Tools/habblaud/mod/habblaud-codex/hook.mjs',
    );
  });
  it('com espaço no caminho, aspas duplas (não as simples do POSIX); fora do Windows, o formato antigo', () => {
    expect(hookCommand('/home/dev/hook.mjs', undefined, 'linux')).toBe('node "/home/dev/hook.mjs"');
    expect(hookCommand('C:\\My Tools\\hook.mjs', undefined, 'win32')).toBe('node "C:/My Tools/hook.mjs"');
  });
});
