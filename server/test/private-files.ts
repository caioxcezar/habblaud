import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';

function powershell(script: string, path: string): string {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(exe, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le').toString('base64'),
  ], { env: { ...process.env, HABBLAUD_TEST_ACL_PATH: path }, encoding: 'utf8', windowsHide: true });
}

function getWindowsAcl(path: string): { protected: boolean; owner: string; user: string; defaultOwner: string; rules: Array<{ sid: string; inherited: boolean; allow: boolean; rights: number }> } {
  const [isProtected, owner, user, defaultOwner, ...rules] = powershell(`
$path = $env:HABBLAUD_TEST_ACL_PATH
if ([System.IO.Directory]::Exists($path)) {
  $acl = [System.IO.Directory]::GetAccessControl($path)
} else {
  $acl = [System.IO.File]::GetAccessControl($path)
}
$sidType = [System.Security.Principal.SecurityIdentifier]
$acl.AreAccessRulesProtected.ToString()
$acl.GetOwner($sidType).Value
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$identity.User.Value
$identity.Owner.Value
foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
  "$($rule.IdentityReference.Value)|$($rule.IsInherited)|$($rule.AccessControlType)|$([int]$rule.FileSystemRights)"
}
`, path).trim().split(/\r?\n/);
  return {
    protected: isProtected === 'True',
    owner,
    user,
    defaultOwner,
    rules: rules.map((rule) => {
      const [sid, inherited, type, rights] = rule.split('|');
      return { sid, inherited: inherited === 'True', allow: type === 'Allow', rights: Number(rights) };
    }),
  };
}

export function expectPrivate(path: string, mode: 0o600 | 0o700 = 0o600, inherited = false): void {
  if (process.platform === 'win32') {
    const acl = getWindowsAcl(path);
    // Arquivos com DACL herdada recebem o proprietário padrão do token (ex.: Administradores em um runner elevado).
    expect(acl.owner).toBe(inherited ? acl.defaultOwner : acl.user);
    expect(acl.protected).toBe(!inherited);
    expect(acl.rules).toEqual([{ sid: acl.user, inherited, allow: true, rights: 0x1f01ff }]);
  } else {
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
}

/** Abre o acesso de um arquivo de teste e comprova que a preparação realmente funcionou. */
export function allowGroupRead(path: string): void {
  if (process.platform === 'win32') {
    powershell(`
$path = $env:HABBLAUD_TEST_ACL_PATH
$acl = [System.IO.File]::GetAccessControl($path)
$everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'))
[System.IO.File]::SetAccessControl($path, $acl)
`, path);
    expect(getWindowsAcl(path).rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', inherited: false, allow: true }));
  } else {
    chmodSync(path, 0o644);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  }
}
