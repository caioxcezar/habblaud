// Serviço do servidor para instalar, atualizar e remover os plugins do Claude Code (mod/) sem sair do Habblaud.
// Copia os plugins empacotados para uma pasta estável (XDG_DATA_HOME/habblaud/mod) com troca atômica antes de
// registrar o marketplace no Claude Code, para funcionar inclusive em AppImage (/tmp/.mount_XXXX).
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ModAccountActionResult, ModAccountStatus, ModActionRequest, ModActionResponse, ModPluginName, ModPluginStatus, ModStatusResponse, ModStepResult } from '../../shared/mod';
import { tr } from '../../shared/i18n';
import { discoverClaudeDirs } from '../accounts/detect';
import {
  accountEnv,
  cliMessage,
  detectClaudeCommand,
  legacySummary,
  makeAsyncClaudeRunner,
  MARKETPLACE,
  MIN_CLAUDE_VERSION,
  MOD_PLUGIN,
  parseVersion,
  PERMISSIONS_PLUGIN,
  planInstall,
  planMigration,
  planUninstall,
  planUpdate,
  PLUGINS,
  readAccountStateAsync,
  sameDir,
  shortName,
  userInstall,
  verifyInstall,
  versionAtLeast,
  type AccountState,
  type AsyncClaudeRunner,
} from './core';
import { migrateLegacyState, readSettings, tildify, usageDirOf, writeSettings } from './settings';
import { hasBundledMod, readMarketplaceVersion, stableModDir, syncStableMod } from './stage';

export class ModBusyError extends Error {
  readonly status = 409;
  constructor() {
    super(tr('já existe uma operação de plugins em andamento; aguarde terminar'));
  }
}

export interface ModServiceOptions {
  /** Raiz do pacote/repositório contendo `.claude-plugin/marketplace.json` e `mod/`. */
  rootDir: string;
  /** Versão do Habblaud em execução (package.json). */
  version: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Pasta estável dos plugins (padrão: stableModDir(env, home)). */
  stableDir?: string;
  /** Contas do Claude Code (padrão: discoverClaudeDirs(env, home) a cada chamada). */
  accounts?: () => string[];
  /** Runner injetável para testes. */
  makeRunner?: (cmd: string) => AsyncClaudeRunner;
  now?: () => Date;
  log?: { info: (msg: string) => void; warn: (msg: string) => void };
}

interface ClaudeProbe {
  cmd: string;
  found: boolean;
  version?: string;
  supported: boolean;
  error?: string;
}

export class ModService {
  private readonly stableDir: string;
  private readonly accounts: () => string[];
  private readonly makeRunner: (cmd: string) => AsyncClaudeRunner;
  private readonly now: () => Date;
  private busy = false;

  constructor(private readonly opts: ModServiceOptions) {
    this.stableDir = opts.stableDir ?? stableModDir(opts.env, opts.home);
    this.accounts = opts.accounts ?? (() => discoverClaudeDirs(opts.env, opts.home));
    this.makeRunner = opts.makeRunner ?? makeAsyncClaudeRunner;
    this.now = opts.now ?? (() => new Date());
  }

  get available(): boolean {
    return hasBundledMod(this.opts.rootDir);
  }

  private resolveCmd(explicit?: string): string {
    return detectClaudeCommand(this.opts.env, this.opts.home, explicit);
  }

  private async probeClaude(cmd: string, runner: AsyncClaudeRunner): Promise<ClaudeProbe> {
    const vr = await runner(['--version'], this.opts.env);
    if (vr.error) {
      return { cmd, found: false, supported: false, error: tr('Não consegui rodar o Claude Code: {0}.', [vr.error]) };
    }
    if (vr.code !== 0) {
      return { cmd, found: false, supported: false, error: tr('O comando do Claude Code falhou ({0}).', [cliMessage(vr)]) };
    }
    const parsed = parseVersion(vr.stdout);
    const version = parsed ? parsed.join('.') : undefined;
    if (version && !versionAtLeast(version, MIN_CLAUDE_VERSION)) {
      return {
        cmd,
        found: true,
        version,
        supported: false,
        error: tr('O mod precisa do Claude Code {0} ou mais novo, e este é o {1}.', [MIN_CLAUDE_VERSION, version]),
      };
    }
    return { cmd, found: true, version, supported: true };
  }

  private buildPluginStatuses(state: AccountState): ModPluginStatus[] {
    return PLUGINS.map((id) => {
      const name = shortName(id) as ModPluginName;
      const cur = userInstall(state, id);
      if (!cur) {
        return { name, id, installed: false, enabled: false, outdated: false, errors: [] };
      }
      return {
        name,
        id,
        installed: true,
        enabled: cur.enabled,
        version: cur.version,
        outdated: cur.version !== this.opts.version,
        errors: cur.errors,
      };
    });
  }

  async status(claudeCmd?: string): Promise<ModStatusResponse> {
    const cmd = this.resolveCmd(claudeCmd);
    const runner = this.makeRunner(cmd);
    const probe = await this.probeClaude(cmd, runner);
    const dirs = this.accounts();
    const accounts: ModAccountStatus[] = [];
    let anyInstalled = false;
    let anyOutdated = false;

    if (probe.found) {
      for (const dir of dirs) {
        const id = basename(dir);
        const displayDir = tildify(dir, this.opts.home);
        const label = `${id} (${displayDir})`;
        const cenv = accountEnv(this.opts.env, dir, this.opts.home);
        const state = await readAccountStateAsync(runner, cenv);
        const read = readSettings(join(dir, 'settings.json'));
        const disableAllHooks = !('error' in read) && read.settings.disableAllHooks === true;
        if ('error' in state) {
          accounts.push({ id, dir: displayDir, label, marketplaceOk: false, plugins: [], disableAllHooks, error: state.error });
          continue;
        }
        const plugins = this.buildPluginStatuses(state);
        if (plugins.some((p) => p.installed)) anyInstalled = true;
        if (plugins.some((p) => p.outdated)) anyOutdated = true;
        const m = state.marketplace;
        const marketplaceOk = !!m?.path && (sameDir(m.path, this.stableDir) || sameDir(m.path, this.opts.rootDir));
        accounts.push({
          id,
          dir: displayDir,
          label,
          marketplaceOk,
          marketplacePath: m?.path ? tildify(m.path, this.opts.home) : m?.source,
          legacy: legacySummary(state),
          plugins,
          disableAllHooks,
        });
      }
    }

    return {
      version: this.opts.version,
      minClaudeVersion: MIN_CLAUDE_VERSION,
      stableDir: tildify(this.stableDir, this.opts.home),
      claudeCmd: cmd,
      claudeFound: probe.found,
      claudeVersion: probe.version,
      claudeSupported: probe.supported,
      claudeError: probe.error,
      accounts,
      anyInstalled,
      anyOutdated,
    };
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new ModBusyError();
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  async install(req: ModActionRequest = {}): Promise<ModActionResponse> {
    return this.runExclusive(async () => {
      const cmd = this.resolveCmd(req.claudeCmd);
      const runner = this.makeRunner(cmd);
      const probe = await this.probeClaude(cmd, runner);
      if (!probe.supported) {
        return { ok: false, action: 'install', changed: 0, reloadNeeded: false, accounts: [], error: probe.error ?? tr('Claude Code indisponível') };
      }
      if (!this.available) {
        return { ok: false, action: 'install', changed: 0, reloadNeeded: false, accounts: [], error: tr('Os arquivos dos plugins (mod/) não estão disponíveis neste pacote.') };
      }
      const dirs = this.accounts();
      if (!dirs.length) {
        return {
          ok: false,
          action: 'install',
          changed: 0,
          reloadNeeded: false,
          accounts: [],
          error: tr('Nenhuma conta do Claude Code encontrada (~/.claude* com projects/ ou sessions/).'),
        };
      }

      // Copia os plugins para a pasta estável (XDG_DATA_HOME/habblaud/mod) de forma atômica.
      try {
        syncStableMod(this.opts.rootDir, this.stableDir);
      } catch (err) {
        return {
          ok: false,
          action: 'install',
          changed: 0,
          reloadNeeded: false,
          accounts: [],
          error: tr('Não consegui copiar os plugins para {0}: {1}', [tildify(this.stableDir, this.opts.home), (err as Error).message]),
        };
      }

      // Nome antigo e pasta de uso.
      migrateLegacyState(this.opts.home, false);
      const usageDir = usageDirOf(this.opts.env, this.opts.home);
      try {
        if (!existsSync(usageDir)) mkdirSync(usageDir, { recursive: true, mode: 0o700 });
      } catch {
        // segue mesmo se não conseguir criar a pasta do uso
      }

      const permissions = req.permissions !== false;
      const messages = req.messages === true;
      const results: ModAccountActionResult[] = [];
      let changed = 0;
      let failures = 0;

      for (const dir of dirs) {
        const label = `${basename(dir)} (${tildify(dir, this.opts.home)})`;
        const cenv = accountEnv(this.opts.env, dir, this.opts.home);
        const steps: ModStepResult[] = [];
        const state = await readAccountStateAsync(runner, cenv);
        if ('error' in state) {
          steps.push({ kind: 'error', text: state.error });
          results.push({ label, ok: false, steps });
          failures++;
          continue;
        }

        const plan = planInstall(state, { root: this.stableDir, version: this.opts.version, permissions, messages });
        const failed = new Set<string>();
        let broken = false;
        let stepFailed = false;

        for (const item of plan.items) {
          if (!('args' in item)) {
            steps.push({ kind: 'unchanged', text: item.unchanged });
            continue;
          }
          if (broken) {
            if (item.plugin) failed.add(item.plugin);
            continue;
          }
          const r = await runner(item.args, cenv);
          if (!r.error && r.code === 0) {
            steps.push({ kind: 'done', text: item.message });
            changed++;
          } else {
            steps.push({ kind: 'error', text: tr('{0}: falhou ({1})', [item.message.split(':')[0], cliMessage(r)]) });
            if (item.plugin) failed.add(item.plugin);
            stepFailed = true;
            if (!item.keepGoing) broken = true;
          }
        }
        for (const n of plan.notes) steps.push({ kind: 'warn', text: n });

        let ok = (id: string) => plan.plugins.includes(id) && !failed.has(id);
        const after = await readAccountStateAsync(runner, cenv);
        if (!('error' in after)) {
          for (const w of verifyInstall(after, plan.plugins, this.opts.version)) steps.push({ kind: 'warn', text: w });
          const legacy = legacySummary(after);
          if (legacy) steps.push({ kind: 'warn', text: tr('nome antigo ainda registrado: {0}', [legacy]) });
          ok = (id: string) => userInstall(after, id)?.enabled === true;
        }

        // Migração do tap de statusline e hook de permissão antigos no settings.json.
        const settingsFile = join(dir, 'settings.json');
        const read = readSettings(settingsFile);
        if ('error' in read) {
          steps.push({ kind: 'error', text: tr('settings.json: {0}', [read.error]) });
          stepFailed = true;
        } else {
          const mig = planMigration(read.settings, { modInstalled: ok(MOD_PLUGIN), permissionsInstalled: ok(PERMISSIONS_PLUGIN), permissions });
          for (const k of mig.kept) steps.push({ kind: 'unchanged', text: k });
          for (const w of mig.warnings) steps.push({ kind: 'warn', text: w });
          if (read.settings.disableAllHooks === true) {
            steps.push({ kind: 'warn', text: tr('disableAllHooks está ligado no settings.json desta conta: o mod não roda até você desligar') });
          }
          if (mig.settings) {
            try {
              writeSettings(settingsFile, mig.settings, read.raw, this.now());
              for (const d of mig.done) steps.push({ kind: 'done', text: d });
              changed++;
            } catch (err) {
              steps.push({ kind: 'error', text: tr('não consegui gravar o settings.json ({0})', [(err as Error).message]) });
              stepFailed = true;
            }
          }
        }

        if (stepFailed) failures++;
        results.push({ label, ok: !stepFailed, steps });
      }

      const status = await this.status(req.claudeCmd);
      return { ok: failures === 0, action: 'install', changed, reloadNeeded: changed > 0, accounts: results, status };
    });
  }

  async update(req: Pick<ModActionRequest, 'claudeCmd'> = {}): Promise<ModActionResponse> {
    return this.runExclusive(async () => {
      const cmd = this.resolveCmd(req.claudeCmd);
      const runner = this.makeRunner(cmd);
      const probe = await this.probeClaude(cmd, runner);
      if (!probe.supported) {
        return { ok: false, action: 'update', changed: 0, reloadNeeded: false, accounts: [], error: probe.error ?? tr('Claude Code indisponível') };
      }
      if (!this.available) {
        return { ok: false, action: 'update', changed: 0, reloadNeeded: false, accounts: [], error: tr('Os arquivos dos plugins (mod/) não estão disponíveis neste pacote.') };
      }
      try {
        syncStableMod(this.opts.rootDir, this.stableDir);
      } catch (err) {
        return {
          ok: false,
          action: 'update',
          changed: 0,
          reloadNeeded: false,
          accounts: [],
          error: tr('Não consegui copiar os plugins para {0}: {1}', [tildify(this.stableDir, this.opts.home), (err as Error).message]),
        };
      }

      const dirs = this.accounts();
      const results: ModAccountActionResult[] = [];
      let changed = 0;
      let failures = 0;

      for (const dir of dirs) {
        const label = `${basename(dir)} (${tildify(dir, this.opts.home)})`;
        const cenv = accountEnv(this.opts.env, dir, this.opts.home);
        const steps: ModStepResult[] = [];
        const state = await readAccountStateAsync(runner, cenv);
        if ('error' in state) {
          steps.push({ kind: 'error', text: state.error });
          results.push({ label, ok: false, steps });
          failures++;
          continue;
        }
        const installed = PLUGINS.map((id) => userInstall(state, id)).filter((p) => !!p);
        if (!installed.length) {
          steps.push({ kind: 'unchanged', text: tr('nenhum plugin do Habblaud instalado nesta conta') });
          results.push({ label, ok: true, steps });
          continue;
        }

        // Se o marketplace apontava para outro lugar (ex.: versão anterior ou outro diretório), aponta para a pasta estável.
        const m = state.marketplace;
        const needsRebind = !m?.path || !sameDir(m.path, this.stableDir);
        const stale = installed.filter((p) => p.version !== this.opts.version);
        if (!needsRebind && !stale.length) {
          steps.push({ kind: 'unchanged', text: tr('já atualizado na versão {0}', [this.opts.version]) });
          results.push({ label, ok: true, steps });
          continue;
        }

        let stepFailed = false;
        const cliStepsToRun = [
          needsRebind
            ? { args: ['plugin', 'marketplace', 'add', this.stableDir], message: tr('marketplace {0}: atualizado para a pasta do app', [MARKETPLACE]) }
            : { args: ['plugin', 'marketplace', 'update', MARKETPLACE], message: tr('marketplace {0}: catálogo relido', [MARKETPLACE]) },
          ...stale.map((p) => ({ args: ['plugin', 'update', p.id, '--scope', 'user'], message: `${shortName(p.id)}: ${p.version ?? '?'} → ${this.opts.version}` })),
        ];

        for (const step of cliStepsToRun) {
          const r = await runner(step.args, cenv);
          if (!r.error && r.code === 0) {
            steps.push({ kind: 'done', text: step.message });
            changed++;
          } else {
            steps.push({ kind: 'error', text: tr('{0}: falhou ({1})', [step.message.split(':')[0], cliMessage(r)]) });
            stepFailed = true;
            break;
          }
        }
        if (stepFailed) failures++;
        results.push({ label, ok: !stepFailed, steps });
      }

      const status = await this.status(req.claudeCmd);
      return { ok: failures === 0, action: 'update', changed, reloadNeeded: changed > 0, accounts: results, status };
    });
  }

  async uninstall(req: Pick<ModActionRequest, 'claudeCmd'> = {}): Promise<ModActionResponse> {
    return this.runExclusive(async () => {
      const cmd = this.resolveCmd(req.claudeCmd);
      const runner = this.makeRunner(cmd);
      const probe = await this.probeClaude(cmd, runner);
      if (!probe.found) {
        return { ok: false, action: 'uninstall', changed: 0, reloadNeeded: false, accounts: [], error: probe.error ?? tr('Claude Code indisponível') };
      }

      const dirs = this.accounts();
      const results: ModAccountActionResult[] = [];
      let changed = 0;
      let failures = 0;

      for (const dir of dirs) {
        const label = `${basename(dir)} (${tildify(dir, this.opts.home)})`;
        const cenv = accountEnv(this.opts.env, dir, this.opts.home);
        const steps: ModStepResult[] = [];
        const state = await readAccountStateAsync(runner, cenv);
        if ('error' in state) {
          steps.push({ kind: 'error', text: state.error });
          results.push({ label, ok: false, steps });
          failures++;
          continue;
        }
        const plan = planUninstall(state);
        let stepFailed = false;
        for (const item of plan.items) {
          if (!('args' in item)) {
            steps.push({ kind: 'unchanged', text: item.unchanged });
            continue;
          }
          const r = await runner(item.args, cenv);
          if (!r.error && r.code === 0) {
            steps.push({ kind: 'done', text: item.message });
            changed++;
          } else {
            steps.push({ kind: 'error', text: tr('{0}: falhou ({1})', [item.message.split(':')[0], cliMessage(r)]) });
            stepFailed = true;
          }
        }
        if (stepFailed) failures++;
        results.push({ label, ok: !stepFailed, steps });
      }

      const status = await this.status(req.claudeCmd);
      return { ok: failures === 0, action: 'uninstall', changed, reloadNeeded: changed > 0, accounts: results, status };
    });
  }

  /**
   * Chamado em segundo plano na subida do servidor: se a cópia estável já existe (ou seja, o usuário já instalou os
   * plugins pelo app) e a versão do app mudou, atualiza a cópia estável e roda `claude plugin update` nas contas que
   * já têm plugins instalados (nunca instala nada novo sozinho).
   */
  async autoUpdateOnBoot(): Promise<void> {
    if (!this.available) return;
    try {
      await this.runExclusive(async () => {
        if (!existsSync(this.stableDir)) return;
        const stagedVersion = readMarketplaceVersion(this.stableDir);
        if (stagedVersion === this.opts.version) return;

        const dirs = this.accounts();
        if (!dirs.length) return;

        const cmd = this.resolveCmd();
        const runner = this.makeRunner(cmd);
        const probe = await this.probeClaude(cmd, runner);
        if (!probe.supported) return;

        try {
          syncStableMod(this.opts.rootDir, this.stableDir);
        } catch (err) {
          this.opts.log?.warn(tr('mod: não consegui atualizar a cópia estável em {0}: {1}', [tildify(this.stableDir, this.opts.home), (err as Error).message]));
          return;
        }

        for (const dir of dirs) {
          const label = basename(dir);
          const cenv = accountEnv(this.opts.env, dir, this.opts.home);
          const state = await readAccountStateAsync(runner, cenv);
          if ('error' in state) continue;
          const plan = planUpdate(state, { root: this.stableDir, version: this.opts.version });
          if (plan.action !== 'update') continue;
          let ok = true;
          for (const step of plan.steps) {
            const r = await runner(step.args, cenv);
            if (r.error || r.code !== 0) {
              this.opts.log?.warn(tr('mod na {0}: não consegui atualizar ({1})', [label, cliMessage(r)]));
              ok = false;
              break;
            }
          }
          if (ok) {
            this.opts.log?.info(tr('Mod atualizado para {0} na {1}; sessões abertas: /reload-plugins', [this.opts.version, label]));
          }
        }
      });
    } catch (err) {
      if (err instanceof ModBusyError) return;
      throw err;
    }
  }
}
