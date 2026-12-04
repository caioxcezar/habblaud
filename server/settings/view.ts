// Configurações › Servidor (GET /api/server-settings, issue #117): cada variável do catálogo (shared/server-settings.ts)
// com o valor em uso e de onde veio. Só a página local recebe isto (http/app.ts): os caminhos dizem muito sobre o
// computador. Segredos nunca saem daqui, nem mascarados: só "definido" ou não. Os outros valores passam por
// maskSecrets, para um token colado por engano numa variável não aparecer inteiro.
import { maskSecrets } from '../../shared/activity';
import { getLocale } from '../../shared/i18n';
import { HOLD_SETTING, SERVER_SETTINGS, type ServerSettingsResponse, type ServerSettingValue } from '../../shared/server-settings';
import type { ServerConfig } from '../config';
import { defaultTlsDir } from '../http/remote';

/** O valor em uso quando a variável não está definida, nos casos em que o servidor sabe dizer melhor que o padrão. */
function effectiveDefaults(config: ServerConfig, env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return {
    HABBLAUD_PORT: String(config.port),
    HABBLAUD_HOST: config.inDocker ? undefined : config.host,
    HABBLAUD_CLAUDE_DIRS: config.claudeDirs.length ? config.claudeDirs.join(', ') : undefined,
    HABBLAUD_USAGE_DIR: config.usageDir,
    HABBLAUD_DATA_DIR: config.dataDir,
    HABBLAUD_REMOTE_TLS_DIR: defaultTlsDir(env, config.inDocker),
    HABBLAUD_LANG: getLocale(),
    HABBLAUD_WORLD_URL: config.world.enabled ? config.world.url : undefined,
  };
}

export function serverSettingsView(config: ServerConfig, env: NodeJS.ProcessEnv = process.env, savedHoldMin?: number): ServerSettingsResponse {
  const defaults = effectiveDefaults(config, env);
  const settings = SERVER_SETTINGS.map((def): ServerSettingValue => {
    if (def.name === HOLD_SETTING.name) {
      return { name: def.name, source: savedHoldMin === undefined ? config.holdMinSource : 'saved', value: String(savedHoldMin ?? config.holdMin) };
    }
    const raw = env[def.name];
    const set = raw !== undefined && raw.trim() !== '';
    if (def.secret) return { name: def.name, source: set ? 'env' : 'default', set };
    if (set) return { name: def.name, source: 'env', value: maskSecrets(raw.trim()) };
    const value = defaults[def.name];
    return value === undefined ? { name: def.name, source: 'default' } : { name: def.name, source: 'default', value };
  });
  return { docker: config.inDocker, settings };
}
