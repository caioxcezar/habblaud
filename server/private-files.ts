import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { tr } from '../shared/i18n';
import { log } from './log';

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

function aclCommand(path: string, operation: 'create' | 'file' | 'directory' | 'publish', destination?: string) {
  return {
    exe: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', ACL_SCRIPT],
    options: {
      env: {
        ...process.env,
        HABBLAUD_ACL_PATH: resolve(path),
        HABBLAUD_ACL_OPERATION: operation,
        HABBLAUD_ACL_DESTINATION: destination && resolve(destination),
      },
      timeout: 10_000,
      windowsHide: true,
    },
  };
}

function windowsAclError(path: string): Error {
  const message = tr('Não foi possível aplicar a ACL privada em {0}. No Windows, use um volume NTFS e verifique se a política local permite o PowerShell.', [path]);
  log.warnOnce('private-files-windows-acl', message);
  return Object.assign(new Error(message), { code: 'EACCES' });
}

function windowsAcl(path: string, operation: 'create' | 'file' | 'directory' | 'publish', destination?: string): void {
  const { exe, args, options } = aclCommand(path, operation, destination);
  try {
    execFileSync(exe, args, { ...options, stdio: 'ignore' });
  } catch (err) {
    if (operation === 'publish' && (err as { status?: number }).status === 3) {
      throw Object.assign(permissionsError(), { code: 'EEXIST' });
    }
    throw windowsAclError(destination ?? path);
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

function publishPrivatePosixFile(tmp: string, file: string, data: string | Uint8Array): void {
  try {
    linkSync(tmp, file);
    return;
  } catch (err) {
    // Volumes que aceitam chmod podem recusar hard links. O_EXCL ainda impede sobrescrever o segredo de outro processo.
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
  const fd = openSync(file, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      if ((fstatSync(fd).mode & 0o777) !== 0o600) throw permissionsError();
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    rmSync(file, { force: true });
    throw err;
  }
}

/** Grava um arquivo privado. Com exclusivo, falha se outro processo já criou o destino. */
export function writePrivateFile(file: string, data: string | Uint8Array, exclusive = false): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.habblaud-${randomUUID()}.tmp`);
  try {
    if (WINDOWS) {
      windowsAcl(tmp, 'create', file);
      writeFileSync(tmp, data, { flag: 'r+' });
    } else {
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      protectPrivateFile(tmp);
    }
    if (!exclusive) renameSync(tmp, file);
    else if (WINDOWS) windowsAcl(tmp, 'publish', file);
    else publishPrivatePosixFile(tmp, file, data);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const execFileAsync = promisify(execFile);

/** Grava em segundo plano. Confere a sessão de novo antes de publicar, sem ceder o controle entre a conferência e o rename. */
export async function writePrivateFileInBackground(file: string, data: string, isCurrent: () => boolean): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  if (!isCurrent()) return;
  const tmp = join(dir, `.habblaud-${randomUUID()}.tmp`);
  try {
    if (WINDOWS) {
      const { exe, args, options } = aclCommand(tmp, 'create');
      try {
        await execFileAsync(exe, args, options);
      } catch {
        throw windowsAclError(file);
      }
      if (!isCurrent()) return;
      await writeFile(tmp, data, { flag: 'r+' });
    } else {
      await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
      await chmod(tmp, 0o600);
    }
    if (isCurrent()) renameSync(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
