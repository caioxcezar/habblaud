import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { collectKeys } from '../../scripts/i18n-check';
import { tempDir } from './fixtures';

it.each(['\n', '\r\n', '\r'])('i18n:check extrai chaves e linhas com fim de linha %j', (eol) => {
  const tmp = tempDir();
  try {
    for (const dir of ['client/src', 'shared', 'server', 'scripts']) {
      mkdirSync(join(tmp.dir, dir), { recursive: true });
    }
    const source = [
      "const ajuda = tr(`Uso: x",
      '',
      '  --opção  faz algo`);',
      "const outro = tr('uma linha');",
    ].join(eol);
    writeFileSync(join(tmp.dir, 'scripts', 'help.ts'), source);

    expect(collectKeys(tmp.dir)).toEqual(new Map([
      ['Uso: x\n\n  --opção  faz algo', [join('scripts', 'help.ts') + ':1']],
      ['uma linha', [join('scripts', 'help.ts') + ':4']],
    ]));
  } finally {
    tmp.cleanup();
  }
});
