import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tr } from '../shared/i18n';

const WINDOWS = process.platform === 'win32';

// O chmod do Node no Windows só controla o atributo de escrita. Crie arquivos já com DACL
// privada e substitua a DACL inteira nos legados, inclusive as permissões explícitas.
const ACL_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
$path = $env:HABBLAUD_ACL_PATH
$operation = $env:HABBLAUD_ACL_OPERATION
if ($operation -eq 'publish') {
  try { [System.IO.File]::Move($path, $env:HABBLAUD_ACL_DESTINATION) }
  catch {
    if ([System.IO.File]::Exists($env:HABBLAUD_ACL_DESTINATION)) { exit 3 }
    throw
  }
  exit 0
}
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$isDirectory = $operation -eq 'directory'
if ($isDirectory) {
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
} else {
  $acl = [System.Security.AccessControl.FileSecurity]::new()
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
}
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
  $sid, 'FullControl', $inheritance, 'None', 'Allow'))

if ($operation -eq 'create') {
  $stream = [System.IO.FileStream]::new($path, 'CreateNew', 'Write', 'None', 4096, 'None', $acl)
  $stream.Dispose()
} else {
  if ($isDirectory -and -not [System.IO.Directory]::Exists($path)) {
    [void][System.IO.Directory]::CreateDirectory($path, $acl)
  }
  if ([System.IO.File]::GetAttributes($path) -band [System.IO.FileAttributes]::ReparsePoint) {
    throw 'ReparsePoint'
  }
  if ($isDirectory) {
    [System.IO.Directory]::SetAccessControl($path, $acl)
  } else {
    [System.IO.File]::SetAccessControl($path, $acl)
  }
}

if ($isDirectory) {
  $actual = [System.IO.Directory]::GetAccessControl($path)
} else {
  $actual = [System.IO.File]::GetAccessControl($path)
}
$rules = $actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
if (-not $actual.AreAccessRulesProtected -or $actual.GetOwner($sid.GetType()) -ne $sid -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne $inheritance) {
  throw 'Invalid DACL'
}
`, 'utf16le').toString('base64');

function permissionsError(): NodeJS.ErrnoException {
  return Object.assign(new Error(tr('Não foi possível proteger as permissões do arquivo ou da pasta.')), { code: 'EACCES' });
}

function windowsAcl(path: string, operation: 'create' | 'file' | 'directory' | 'publish', destination?: string): void {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', ACL_SCRIPT], {
      env: {
        ...process.env,
        HABBLAUD_ACL_PATH: resolve(path),
        HABBLAUD_ACL_OPERATION: operation,
        HABBLAUD_ACL_DESTINATION: destination && resolve(destination),
      },
      stdio: 'ignore',
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    if (operation === 'publish' && (err as { status?: number }).status === 3) {
      throw Object.assign(permissionsError(), { code: 'EEXIST' });
    }
    throw permissionsError();
  }
}

export function protectPrivateFile(file: string): void {
  const stat = lstatSync(file);
  if (!stat.isFile()) throw permissionsError();
  if (WINDOWS) windowsAcl(file, 'file');
  else if ((stat.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
}

/** Protege só a pasta indicada. Arquivos criados dentro dela herdam a DACL privada no Windows. */
export function ensurePrivateDirectory(dir: string): void {
  if (WINDOWS) {
    mkdirSync(dirname(dir), { recursive: true });
    windowsAcl(dir, 'directory');
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw permissionsError();
    chmodSync(dir, 0o700);
  }
}

/** Publica o conteúdo de uma vez. Com exclusivo, outro processo pode criar o destino primeiro. */
export function writePrivateFile(file: string, data: string | Uint8Array, exclusive = false): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.habblaud-${randomUUID()}.tmp`);
  try {
    if (WINDOWS) {
      windowsAcl(tmp, 'create');
      writeFileSync(tmp, data, { flag: 'r+' });
    } else {
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      protectPrivateFile(tmp);
    }
    if (!exclusive) renameSync(tmp, file);
    else if (WINDOWS) windowsAcl(tmp, 'publish', file);
    else linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
