import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadSecret } from './http/remote';
import { log } from './log';
import { writePrivateFile } from './private-files';
import { tempDir } from './test/fixtures';
import { expectPrivate } from './test/private-files';

const { linkSync } = vi.hoisted(() => ({ linkSync: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal<typeof import('node:fs')>(), linkSync }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  log.clearOnce('private-files-windows-acl');
});

it.skipIf(process.platform === 'win32')('persiste o segredo com modo 600 quando o volume não aceita hard links', () => {
  const tmp = tempDir();
  try {
    linkSync.mockImplementation(() => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); });
    const file = join(tmp.dir, 'remote-secret');
    const secret = loadSecret(file);
    expect(linkSync).toHaveBeenCalledWith(expect.any(String), file);
    expectPrivate(file);
    expect(readFileSync(file, 'utf8')).toBe(secret.toString('hex'));
    expect(loadSecret(file)).toEqual(secret);
    expect(() => writePrivateFile(file, 'replacement', true)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(loadSecret(file)).toEqual(secret);
  } finally {
    tmp.cleanup();
  }
});

it.skipIf(process.platform !== 'win32')('avisa e não grava o segredo sem conseguir aplicar a ACL', () => {
  const tmp = tempDir();
  try {
    vi.stubEnv('SystemRoot', tmp.dir);
    const warn = vi.spyOn(log, 'warnOnce');
    const file = join(tmp.dir, 'remote-secret');
    expect(loadSecret(file)).toHaveLength(32);
    expect(existsSync(file)).toBe(false);
    expect(warn).toHaveBeenCalledWith('private-files-windows-acl', expect.stringContaining('PowerShell'));
  } finally {
    tmp.cleanup();
  }
});
