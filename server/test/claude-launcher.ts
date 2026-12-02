import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Um pacote fictício no layout global do npm, sem acessar o perfil do Claude Code. */
export function fakeNpmClaude(prefix: string, script: string): string {
  const pkg = join(prefix, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'cli.js'), script);
  const shim = join(prefix, 'claude.cmd');
  writeFileSync(shim, [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    '',
  ].join('\r\n'));
  return shim;
}
