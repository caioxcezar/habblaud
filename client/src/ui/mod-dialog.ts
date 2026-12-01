// Diálogo de instalação, atualização e remoção dos plugins do Claude Code (mod/) pelo próprio Habblaud.
// Fala com GET /api/mod/status e POST /api/mod/{install,update,uninstall} (rotas locais em server/mod/http.ts).
// O plugin habblaud-mensagens exige opt-in explícito porque digita nas sessões em nome de quem usa.
import type { ModActionResponse, ModPluginName, ModStatusResponse } from '../../../shared/mod';
import { tr } from '../../../shared/i18n';
import type { UiContext } from './context';
import { h, iconButton, setHidden, setText } from './dom';
import { ICONS } from './icons';

interface PluginMeta {
  name: ModPluginName;
  title: string;
  desc: string;
  warn?: string;
  required?: boolean;
  defaultChecked: boolean;
}

const PLUGIN_CATALOG: readonly PluginMeta[] = [
  {
    name: 'habblaud',
    title: 'habblaud',
    desc: tr('Uso do plano (5 h e semanal) ao vivo, aviso quando outra sessão precisa de você e o comando /habblaud.'),
    required: true,
    defaultChecked: true,
  },
  {
    name: 'habblaud-permissoes',
    title: 'habblaud-permissoes',
    desc: tr('Aprovar ou recusar pedidos de permissão e responder perguntas do agente pelo escritório.'),
    defaultChecked: true,
  },
  {
    name: 'habblaud-mensagens',
    title: 'habblaud-mensagens',
    desc: tr('Mandar mensagens às sessões do Claude Code pela gaveta do agente ou pelo rodapé do terminal.'),
    warn: tr('Atenção: este plugin envia texto às sessões do Claude Code em seu nome. Marque apenas se quiser usar este recurso.'),
    defaultChecked: false,
  },
];

export class ModDialog {
  readonly el: HTMLDialogElement;
  private statusBox: HTMLElement;
  private claudeWrap: HTMLElement;
  private claudeInput: HTMLInputElement;
  private claudeCheckBtn: HTMLButtonElement;
  private pluginList: HTMLElement;
  private checkboxes = new Map<ModPluginName, HTMLInputElement>();
  private badges = new Map<ModPluginName, HTMLElement>();
  private rows = new Map<ModPluginName, HTMLElement>();
  private accountsBox: HTMLElement;
  private installBtn: HTMLButtonElement;
  private updateBtn: HTMLButtonElement;
  private uninstallBtn: HTMLButtonElement;
  private resultBox: HTMLElement;

  private status: ModStatusResponse | null = null;
  private busy = false;
  private confirmUninstall = false;
  private customCmd = '';
  private focusPlugin?: ModPluginName;

  constructor(private ctx: UiContext) {
    const close = iconButton(ICONS.close, tr('Fechar'), () => this.el.close(), 'ui-icon-btn--sm');

    this.statusBox = h('div', { class: 'ui-mod__status', role: 'status', attrs: { 'aria-live': 'polite' } });

    this.claudeInput = h('input', {
      class: 'ui-mod__input',
      type: 'text',
      attrs: { placeholder: tr('Caminho do comando claude (ex.: ~/.local/bin/claude)'), autocomplete: 'off', spellcheck: 'false' },
    });
    this.claudeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.refresh(this.claudeInput.value.trim());
      }
    });
    this.claudeCheckBtn = h('button', {
      class: 'ui-btn',
      type: 'button',
      text: tr('Verificar'),
      on: { click: () => void this.refresh(this.claudeInput.value.trim()) },
    });
    this.claudeWrap = h(
      'div',
      { class: 'ui-mod__cmd', hidden: true },
      h('label', { class: 'ui-mod__cmd-label', text: tr('Comando do Claude Code') }),
      h('div', { class: 'ui-mod__cmd-row' }, this.claudeInput, this.claudeCheckBtn),
    );

    this.pluginList = h('div', { class: 'ui-mod__plugins' });
    for (const p of PLUGIN_CATALOG) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = p.defaultChecked;
      if (p.required) cb.disabled = true;
      const badge = h('span', { class: 'ui-mod__badge', hidden: true });
      const head = h('span', { class: 'ui-mod__plugin-head' }, h('strong', { text: p.title }), badge);
      const body = h(
        'span',
        { class: 'ui-mod__plugin-body' },
        head,
        h('span', { class: 'ui-mod__plugin-desc', text: p.desc }),
        p.warn ? h('span', { class: 'ui-mod__plugin-warn', text: p.warn }) : null,
      );
      const row = h('label', { class: 'ui-mod__plugin' }, cb, body);
      this.checkboxes.set(p.name, cb);
      this.badges.set(p.name, badge);
      this.rows.set(p.name, row);
      this.pluginList.append(row);
    }

    this.accountsBox = h('div', { class: 'ui-mod__accounts', hidden: true });

    this.installBtn = h('button', {
      class: 'ui-btn ui-btn--primary',
      type: 'button',
      text: tr('Instalar'),
      on: { click: () => void this.runAction('install') },
    });
    this.updateBtn = h('button', {
      class: 'ui-btn',
      type: 'button',
      text: tr('Atualizar'),
      hidden: true,
      on: { click: () => void this.runAction('update') },
    });
    this.uninstallBtn = h('button', {
      class: 'ui-btn ui-btn--danger',
      type: 'button',
      text: tr('Desinstalar'),
      hidden: true,
      on: { click: () => void this.onUninstallClick() },
    });

    const actions = h('div', { class: 'ui-mod__actions' }, this.installBtn, this.updateBtn, this.uninstallBtn);
    this.resultBox = h('div', { class: 'ui-mod__result', hidden: true, role: 'status', attrs: { 'aria-live': 'polite' } });

    this.el = h(
      'dialog',
      { class: 'ui-dialog ui-mod', attrs: { 'aria-labelledby': 'ui-mod-title' } },
      h('div', { class: 'ui-dialog__head' }, h('h2', { text: tr('Plugins do Claude Code'), attrs: { id: 'ui-mod-title' } }), close),
      h(
        'div',
        { class: 'ui-dialog__body ui-mod__body' },
        this.statusBox,
        this.claudeWrap,
        this.pluginList,
        this.accountsBox,
        actions,
        this.resultBox,
      ),
    );
    this.el.addEventListener('click', (e) => {
      if (e.target === this.el) this.el.close();
    });
  }

  get isOpen(): boolean {
    return this.el.open;
  }

  open(focus?: ModPluginName): void {
    this.focusPlugin = focus;
    this.confirmUninstall = false;
    setHidden(this.resultBox, true);
    this.resultBox.replaceChildren();
    for (const [name, row] of this.rows) {
      row.classList.toggle('is-focus', name === focus);
    }
    if (!this.el.open) this.el.showModal();
    void this.refresh(this.customCmd);
  }

  private async refresh(claudeCmd = ''): Promise<void> {
    this.customCmd = claudeCmd;
    this.busy = true;
    this.confirmUninstall = false;
    this.syncControls();
    this.statusBox.className = 'ui-mod__status';
    setText(this.statusBox, tr('Consultando o Claude Code…'));
    try {
      const qs = claudeCmd ? `?claude=${encodeURIComponent(claudeCmd)}` : '';
      const res = await fetch(`/api/mod/status${qs}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = (await res.json()) as ModStatusResponse & { error?: string };
      if (!res.ok) {
        this.status = null;
        this.statusBox.className = 'ui-mod__status is-error';
        setText(this.statusBox, data.error ?? tr('Não foi possível consultar os plugins.'));
        setHidden(this.claudeWrap, false);
        return;
      }
      this.applyStatus(data);
    } catch {
      this.status = null;
      this.statusBox.className = 'ui-mod__status is-error';
      setText(this.statusBox, tr('Não foi possível falar com o servidor local do Habblaud.'));
    } finally {
      this.busy = false;
      this.syncControls();
    }
  }

  private applyStatus(s: ModStatusResponse): void {
    this.status = s;
    if (!this.claudeInput.value && s.claudeCmd !== 'claude') this.claudeInput.value = s.claudeCmd;
    if (!s.claudeSupported) {
      this.statusBox.className = 'ui-mod__status is-error';
      setText(this.statusBox, s.claudeError ?? tr('Claude Code indisponível.'));
      setHidden(this.claudeWrap, false);
    } else {
      this.statusBox.className = 'ui-mod__status is-ok';
      setText(
        this.statusBox,
        tr('Claude Code {0} · Habblaud {1} · pasta estável: {2}', [s.claudeVersion ?? '?', s.version, s.stableDir]),
      );
      setHidden(this.claudeWrap, !this.customCmd);
    }

    // Atualiza badges de cada plugin com base nas contas detectadas.
    for (const p of PLUGIN_CATALOG) {
      const badge = this.badges.get(p.name)!;
      const states = s.accounts.flatMap((a) => a.plugins.filter((pl) => pl.name === p.name));
      const installed = states.filter((pl) => pl.installed);
      const outdated = installed.some((pl) => pl.outdated);
      if (!installed.length) {
        setHidden(badge, true);
      } else {
        setHidden(badge, false);
        badge.className = `ui-mod__badge ${outdated ? 'is-warn' : 'is-ok'}`;
        setText(badge, outdated ? tr('desatualizado') : tr('instalado'));
      }
      // Se já está instalado (e não estamos forçando desmarcar), mantém marcado na caixa.
      if (installed.length > 0 && !p.required) {
        const cb = this.checkboxes.get(p.name)!;
        cb.checked = true;
      }
    }

    // Lista de contas detectadas.
    if (!s.claudeFound) {
      setHidden(this.accountsBox, true);
      this.accountsBox.replaceChildren();
    } else if (!s.accounts.length) {
      setHidden(this.accountsBox, false);
      this.accountsBox.replaceChildren(
        h('p', { class: 'ui-mod__accounts-empty', text: tr('Nenhuma conta do Claude Code encontrada (~/.claude* com projects/ ou sessions/).') }),
      );
    } else {
      setHidden(this.accountsBox, false);
      const list = h(
        'ul',
        { class: 'ui-mod__account-list' },
        ...s.accounts.map((a) => {
          const summary = a.error
            ? tr('erro: {0}', [a.error])
            : a.plugins.filter((p) => p.installed).map((p) => `${p.name} ${p.version ?? ''}`.trim()).join(', ') || tr('nenhum plugin instalado');
          return h(
            'li',
            {},
            h('strong', { text: a.label }),
            h('span', { class: 'ui-mod__account-summary', text: ` — ${summary}` }),
            a.disableAllHooks
              ? h('span', { class: 'ui-mod__account-warn', text: tr(' (disableAllHooks está ligado no settings.json)') })
              : null,
          );
        }),
      );
      this.accountsBox.replaceChildren(h('p', { class: 'ui-mod__accounts-title', text: tr('Contas detectadas:') }), list);
    }

    if (this.focusPlugin) {
      const row = this.rows.get(this.focusPlugin);
      row?.scrollIntoView({ block: 'nearest' });
    }
  }

  private onUninstallClick(): void {
    if (!this.confirmUninstall) {
      this.confirmUninstall = true;
      this.syncControls();
      return;
    }
    this.confirmUninstall = false;
    void this.runAction('uninstall');
  }

  private async runAction(action: 'install' | 'update' | 'uninstall'): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.confirmUninstall = false;
    this.syncControls();
    setHidden(this.resultBox, false);
    this.resultBox.className = 'ui-mod__result';
    const busyText =
      action === 'install'
        ? tr('Instalando plugins no Claude Code…')
        : action === 'update'
          ? tr('Atualizando plugins no Claude Code…')
          : tr('Removendo plugins do Claude Code…');
    this.resultBox.replaceChildren(h('p', { text: busyText }));

    const body: Record<string, unknown> = {};
    if (action === 'install') {
      body.permissions = this.checkboxes.get('habblaud-permissoes')?.checked ?? true;
      body.messages = this.checkboxes.get('habblaud-mensagens')?.checked ?? false;
    }
    const cmd = this.claudeInput.value.trim() || this.customCmd;
    if (cmd) body.claudeCmd = cmd;

    try {
      const res = await fetch(`/api/mod/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as ModActionResponse;
      if (!res.ok) {
        this.resultBox.className = 'ui-mod__result is-error';
        this.resultBox.replaceChildren(h('p', { text: data.error ?? tr('A operação falhou.') }));
        return;
      }
      if (data.status) this.applyStatus(data.status);
      this.renderResult(data);
      this.ctx.invalidate();
    } catch {
      this.resultBox.className = 'ui-mod__result is-error';
      this.resultBox.replaceChildren(h('p', { text: tr('Não foi possível falar com o servidor local do Habblaud.') }));
    } finally {
      this.busy = false;
      this.syncControls();
    }
  }

  private renderResult(data: ModActionResponse): void {
    this.resultBox.className = `ui-mod__result ${data.ok ? 'is-ok' : 'is-error'}`;
    const nodes: HTMLElement[] = [];
    if (data.error) {
      nodes.push(h('p', { class: 'ui-mod__result-err', text: data.error }));
    }
    for (const acc of data.accounts) {
      const items = acc.steps.map((st) => {
        const prefix = st.kind === 'done' ? '✓ ' : st.kind === 'unchanged' ? '= ' : st.kind === 'warn' ? '! ' : '✗ ';
        return h('li', { class: `is-${st.kind}`, text: `${prefix}${st.text}` });
      });
      nodes.push(h('div', { class: 'ui-mod__result-acc' }, h('strong', { text: acc.label }), h('ul', {}, ...items)));
    }
    if (data.reloadNeeded) {
      nodes.push(
        h(
          'p',
          { class: 'ui-mod__reload' },
          tr('Pronto! Nas sessões do Claude Code que já estão abertas, rode '),
          h('code', { text: '/reload-plugins' }),
          tr(' (ou reabra a sessão).'),
        ),
      );
    }
    this.resultBox.replaceChildren(...nodes);
  }

  private syncControls(): void {
    const s = this.status;
    const canInstall = !this.busy && !!s?.claudeSupported && (s.accounts.length > 0);
    this.installBtn.disabled = !canInstall;
    this.claudeCheckBtn.disabled = this.busy;
    this.claudeInput.disabled = this.busy;

    setHidden(this.updateBtn, !s?.anyOutdated);
    this.updateBtn.disabled = this.busy || !s?.claudeSupported;

    setHidden(this.uninstallBtn, !s?.anyInstalled);
    this.uninstallBtn.disabled = this.busy || !s?.claudeFound;
    setText(this.uninstallBtn, this.confirmUninstall ? tr('Confirmar desinstalação') : tr('Desinstalar'));
  }
}
