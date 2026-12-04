// Configurações › Servidor (issue #117): mostra as variáveis HABBLAUD_* em uso e suas origens via GET /api/server-settings.
// O modal local edita HABBLAUD_HOLD_MIN via PUT /api/server-settings/:nome. Nas linhas somente leitura, o botão copia
// a atribuição da variável para uso no .env ou no ambiente.
import { tr } from '../../../shared/i18n';
import { HOLD_SETTING, type ServerSettingsResponse } from '../../../shared/server-settings';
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
  private refreshId = 0;
  private saving = false;
  private refreshAfterSave = false;
  private holdDraft = false;
  private holdForm = this.createHoldEditor();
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
    if (!this.el.open) {
      this.holdDraft = false;
      this.renderList();
      this.el.showModal();
    }
    this.refreshIfOpen();
  }

  refreshIfOpen(): void {
    if (!this.isOpen) return;
    if (this.saving) this.refreshAfterSave = true;
    else void this.refresh();
  }

  private async request(init?: RequestInit): Promise<ServerSettingsResponse> {
    const path = init ? `/api/server-settings/${HOLD_SETTING.name}` : '/api/server-settings';
    const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
    const body = (await res.json().catch(() => ({}))) as ServerSettingsResponse & { error?: string | { message?: string } };
    if (!res.ok) {
      const err = typeof body.error === 'string' ? body.error : body.error?.message;
      throw new Error(err ?? tr('erro {0}', [res.status]));
    }
    return body;
  }

  private showError(err: unknown): void {
    setHidden(this.statusBox, false);
    this.statusBox.className = 'ui-srv__status is-error';
    setText(this.statusBox, err instanceof Error && err.message ? err.message : tr('Não foi possível falar com o servidor local do Habblaud.'));
  }

  private async refresh(): Promise<void> {
    const id = ++this.refreshId;
    setHidden(this.statusBox, false);
    this.statusBox.className = 'ui-srv__status';
    setText(this.statusBox, tr('Consultando o servidor…'));
    try {
      const data = await this.request();
      if (id !== this.refreshId) return;
      this.data = data;
      setHidden(this.statusBox, true);
    } catch (err) {
      if (id !== this.refreshId) return;
      this.showError(err);
      return;
    }
    this.renderList(true);
  }

  private async save(value: number | null, form: HTMLFieldSetElement): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    ++this.refreshId;
    form.disabled = true;
    setHidden(this.statusBox, true);
    try {
      this.data = await this.request({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      this.holdDraft = false;
      this.renderList(true);
      this.ctx.announce(tr('Configuração do servidor salva.'));
    } catch (err) {
      this.showError(err);
    } finally {
      this.saving = false;
      form.disabled = false;
      if (this.refreshAfterSave) {
        this.refreshAfterSave = false;
        this.refreshIfOpen();
      }
    }
  }

  private createHoldEditor() {
    const input = h('input', {
      class: 'ui-srv__search ui-srv__minutes',
      type: 'number',
      attrs: { min: HOLD_SETTING.min, max: HOLD_SETTING.max, step: 1, required: true, 'aria-label': tr('Tempo de ociosidade em minutos') },
    });
    input.addEventListener('input', () => { this.holdDraft = true; });
    const reset = h('button', {
      class: 'ui-btn ui-btn--sm',
      type: 'button',
      text: tr('Voltar ao padrão'),
      on: { click: () => void this.save(null, fields) },
    });
    const fields = h('fieldset', { class: 'ui-srv__edit' },
      input,
      h('button', { class: 'ui-btn ui-btn--sm ui-btn--primary', type: 'submit', text: tr('Salvar') }),
      reset,
    );
    const form = h('form', { on: { submit: (event) => {
      event.preventDefault();
      void this.save(input.valueAsNumber, fields);
    } } }, fields);
    return { input, reset, form };
  }

  private renderList(keepEditor = false): void {
    const data = this.data;
    setText(this.intro, data ? serverSettingsIntro(data.docker) : '');
    setHidden(this.intro, !data);
    setHidden(this.search, !data);
    if (!data) {
      this.list.replaceChildren();
      return;
    }
    const { form } = this.holdForm;
    const active = document.activeElement;
    const focusedControl = active instanceof HTMLElement && form.contains(active) ? active : null;
    const keepHold = keepEditor && this.list.contains(form) && (this.holdDraft || focusedControl !== null);
    const sections = serverSettingSections(data, this.search.value, keepHold);
    if (!sections.length) {
      this.list.replaceChildren(h('p', { class: 'ui-srv__empty', text: tr('Nenhuma configuração com esse filtro.') }));
      return;
    }
    this.list.replaceChildren(
      ...sections.map((s) => h('section', { class: 'ui-srv__group' }, h('h3', { text: s.title }), ...s.rows.map((r) => this.row(r)))),
    );
    if (focusedControl && this.list.contains(focusedControl)) focusedControl.focus({ preventScroll: true });
  }

  private row(r: ServerSettingRow): HTMLElement {
    const copy = iconButton(ICONS.copy, tr('Copiar a linha de {0}', [r.name]), () => {
      void copyText(r.line).then((ok) => this.ctx.announce(ok ? tr('Copiado: {0}', [r.line]) : tr('Não foi possível copiar.')));
    }, 'ui-icon-btn--sm');
    const { input, reset, form } = this.holdForm;
    if (r.editable) {
      if (!this.holdDraft) input.value = r.value;
      reset.disabled = r.source !== 'saved';
    }
    const source = r.source === 'saved' ? tr('salvo pelo escritório') : r.source === 'env' ? tr('definida') : tr('padrão');
    const sourceTitle = r.source === 'saved' ? source : r.source === 'env'
      ? tr('Valor da variável de ambiente') : tr('A variável não está definida: vale o padrão');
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
          h('span', { class: 'ui-srv__src', text: r.editable ? tr('Vale na hora') : tr('Após reiniciar') }),
          h('span', { class: `ui-srv__src is-${r.source}`, text: source, attrs: { title: sourceTitle } }),
        ),
        h('span', {
          class: `ui-srv__value${r.literal && !r.editable ? ' is-literal' : ''}${r.secret ? ' is-secret' : ''}`,
          text: r.editable ? tr('Valor em uso: {0}', [r.value]) : r.value,
        }),
        h('span', { class: 'ui-srv__desc', text: r.desc }),
        r.editable ? form : null,
      ),
      r.editable ? null : copy,
    );
  }
}
