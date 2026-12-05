// Preferências do servidor salvas pelo escritório em <dataDir>/settings.json.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tr } from '../../shared/i18n';
import { HOLD_SETTING, isHoldMinutes } from '../../shared/server-settings';
import { errMsg, log } from '../log';

export class ServerSettingsStore {
  private settings: Record<string, unknown> = {};

  constructor(private readonly file: string) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          (HOLD_SETTING.name in data && !isHoldMinutes(data[HOLD_SETTING.name]))) {
        log.warn(tr('settings.json inválido; ignorando as configurações salvas.'));
        return;
      }
      this.settings = data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(tr('settings.json ilegível ({0}); ignorando as configurações salvas.', [errMsg(err)]));
      }
    }
  }

  get holdMin(): number | undefined {
    const value = this.settings[HOLD_SETTING.name];
    return isHoldMinutes(value) ? value : undefined;
  }

  setHoldMin(value: number | null): void {
    const next = { ...this.settings };
    if (value === null) delete next[HOLD_SETTING.name];
    else next[HOLD_SETTING.name] = value;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    this.settings = next;
  }
}
