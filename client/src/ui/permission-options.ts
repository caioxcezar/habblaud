import { CODEX_FULL_ACCESS } from '../../../shared/permission-options';
import { tr } from '../../../shared/i18n';
import { h } from './dom';
import { permissionLabel } from './format';
import { codexApprovalLabel } from './provider';

export function permissionChoices(provider: 'claude' | 'codex' | 'antigravity', choices: readonly string[], allowProviderSettings = true): HTMLOptionElement[] {
  if (provider === 'antigravity') return choices.map((value) => h('option', { attrs: { value }, text: value }));
  const label = provider === 'codex' ? codexApprovalLabel : permissionLabel;
  return [
    h('option', {
      attrs: { value: '', disabled: !allowProviderSettings, selected: true },
      text: allowProviderSettings ? tr('Usar configurações do provedor') : tr('Selecione uma política'),
    }),
    ...choices.map((value) => h('option', { attrs: { value }, text: label(value) })),
  ];
}

export function confirmPermissionChoice(select: HTMLSelectElement, previous: string): boolean {
  if (select.value !== CODEX_FULL_ACCESS || previous === CODEX_FULL_ACCESS) return true;
  if (window.confirm(tr('O Codex pode executar comandos com as permissões da conta no computador que o executa. Se o Habblaud estiver no Docker, os comandos rodam no host. O sandbox e os pedidos de aprovação do Codex ficam desativados para este modo. Ativar acesso total?'))) return true;
  select.value = previous;
  return false;
}
