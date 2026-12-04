import { tr } from '../../../shared/i18n';
import { h } from './dom';
import { permissionLabel } from './format';
import { codexApprovalLabel } from './provider';

export function permissionChoices(provider: 'claude' | 'codex', choices: readonly string[], launching = true): HTMLOptionElement[] {
  const label = provider === 'codex' ? codexApprovalLabel : permissionLabel;
  return [
    h('option', {
      attrs: { value: '', disabled: !launching, selected: true },
      text: launching ? tr('Usar configurações do provedor') : tr('Selecione uma política'),
    }),
    ...choices.map((value) => h('option', { attrs: { value }, text: label(value) })),
  ];
}
