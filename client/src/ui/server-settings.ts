// Configurações › Servidor (issue #117): modal com as variáveis HABBLAUD_* que o servidor usa, o valor em uso e de onde
// veio. Fala com GET /api/server-settings (só a página local; server/settings/view.ts). Nesta versão é somente leitura:
// cada linha tem o botão de copiar a linha da variável, para colar no .env ou no ambiente.
import { tr } from '../../../shared/i18n';
import type { ServerSettingsResponse } from '../../../shared/server-settings';
import { copyText, h, iconButton, setHidden, setText } from './dom';
import { ICONS } from './icons';
import type { UiContext } from './context';
import { serverSettingSections, serverSettingsIntro, type ServerSettingRow } from './server-settings-model';

export class ServerSettingsDialog {
  readonly el: HTMLDialogElement;
  private intro: HTMLElement;
  private statusBox: HTMLElement;
  private search: HTMLInputElement;
  private list: HTMLElement;
  private data: ServerSettingsResponse | null = null;

  constructor(private ctx: UiContext) {
    const close = iconButton(ICONS.close, tr('Fechar'), () => this.el.close(), 'ui-icon-btn--sm');
    this.intro = h('p', { class: 'ui-srv__intro' });
    this.statusBox = h('div', { class: 'ui-srv__status', role: 'status', attrs: { 'aria-live': 'polite' } });
    this.search = h('input', {
      class: 'ui-srv__search',
      type: 'search',
      attrs: { placeholder: tr('Filtrar por nome ou descrição'), 'aria-label': tr('Filtrar as configurações do servidor'), autocomplete: 'off', spellcheck: 'false' },
    });
    this.search.addEventListener('input', () => this.renderList());
    this.list = h('div', { class: 'ui-srv__list' });
    this.el = h(
      'dialog',
      { class: 'ui-dialog ui-srv', attrs: { 'aria-labelledby': 'ui-srv-title' } },
      h('div', { class: 'ui-dialog__head' }, h('h2', { text: tr('Configurações do servidor'), attrs: { id: 'ui-srv-title' } }), close),
      h('div', { class: 'ui-dialog__body ui-srv__body' }, this.intro, this.search, this.statusBox, this.list),
    );
    this.el.addEventListener('click', (e) => {
      if (e.target === this.el) this.el.close();
    });
  }

  get isOpen(): boolean {
    return this.el.open;
  }

  open(): void {
    if (!this.el.open) this.el.showModal();
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    setHidden(this.statusBox, false);
    this.statusBox.className = 'ui-srv__status';
    setText(this.statusBox, tr('Consultando o servidor…'));
    try {
      const res = await fetch('/api/server-settings', { credentials: 'same-origin', cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as ServerSettingsResponse & { error?: string | { message?: string } };
      if (!res.ok) {
        const err = typeof body.error === 'string' ? body.error : body.error?.message;
        throw new Error(err ?? tr('erro {0}', [res.status]));
      }
      this.data = body;
      setHidden(this.statusBox, true);
    } catch (err) {
      this.data = null;
      this.statusBox.className = 'ui-srv__status is-error';
      setText(this.statusBox, err instanceof Error && err.message ? err.message : tr('Não foi possível falar com o servidor local do Habblaud.'));
    }
    this.renderList();
  }

  private renderList(): void {
    const data = this.data;
    setText(this.intro, data ? serverSettingsIntro(data.docker) : '');
    setHidden(this.intro, !data);
    setHidden(this.search, !data);
    if (!data) {
      this.list.replaceChildren();
      return;
    }
    const sections = serverSettingSections(data, this.search.value);
    if (!sections.length) {
      this.list.replaceChildren(h('p', { class: 'ui-srv__empty', text: tr('Nenhuma configuração com esse filtro.') }));
      return;
    }
    this.list.replaceChildren(
      ...sections.map((s) => h('section', { class: 'ui-srv__group' }, h('h3', { text: s.title }), ...s.rows.map((r) => this.row(r)))),
    );
  }

  private row(r: ServerSettingRow): HTMLElement {
    const copy = iconButton(ICONS.copy, tr('Copiar a linha de {0}', [r.name]), () => {
      void copyText(r.line).then((ok) => this.ctx.announce(ok ? tr('Copiado: {0}', [r.line]) : tr('Não foi possível copiar.')));
    }, 'ui-icon-btn--sm');
    const source = r.source === 'env' ? tr('definida') : tr('padrão');
    return h(
      'div',
      { class: 'ui-srv__row' },
      h(
        'div',
        { class: 'ui-srv__text' },
        h(
          'div',
          { class: 'ui-srv__head' },
          h('code', { class: 'ui-srv__name', text: r.name }),
          h('span', { class: `ui-srv__src is-${r.source}`, text: source, attrs: { title: r.source === 'env' ? tr('Valor da variável de ambiente') : tr('A variável não está definida: vale o padrão') } }),
        ),
        h('span', { class: `ui-srv__value${r.literal ? ' is-literal' : ''}${r.secret ? ' is-secret' : ''}`, text: r.value }),
        h('span', { class: 'ui-srv__desc', text: r.desc }),
      ),
      copy,
    );
  }
}
