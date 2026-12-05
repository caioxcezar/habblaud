// De qual ferramenta é cada coisa (Claude Code, Codex ou Antigravity) e os textos que mudam com ela. Puro (sem DOM):
// testado em ui/provider.test.ts. No protocolo, `provider` ausente quer dizer Claude Code (shared/types.ts); aqui tudo
// cai nisso.
//
// Identidade visual das ferramentas externas (Codex, Antigravity): o chip da conta fica "vazado" (fundo escuro, borda
// e letra na cor da conta, cantos em degrau) e, onde há espaço, um selo de texto com o nome da ferramenta.
import type { AccountInfo, OfficeSnapshot, Provider } from '../../../shared/types';
import { shortcutHint } from './model';
import { tr } from '../../../shared/i18n';

/** Nome de cada ferramenta como aparece nos textos. */
export const PROVIDER_NAME: Record<Provider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** Rótulo curto da etiqueta no canvas (como o "SUB"). */
export const PROVIDER_CANVAS_BADGE: Partial<Record<Provider, string>> = {
  codex: 'CODEX',
  antigravity: 'AGY',
};

/** Ferramenta de um agente, conta, sessão ou pedido (ausente = Claude Code). */
export function providerOf(x: { provider?: Provider } | null | undefined): Provider {
  return x?.provider ?? 'claude';
}

export function isCodex(x: { provider?: Provider } | null | undefined): boolean {
  return x?.provider === 'codex';
}

export function isAntigravity(x: { provider?: Provider } | null | undefined): boolean {
  return x?.provider === 'antigravity';
}

export function isExternalProvider(x: { provider?: Provider } | null | undefined): boolean {
  return providerOf(x) !== 'claude';
}

/** O id de conta tem cara de pasta do Codex (".codex", ".codex-trabalho", ".codex~2", "demo:.codex")? */
export function looksLikeCodexId(id: string): boolean {
  return /(?:^|[:/\\])\.?codex(?:[-_.~]|$)/i.test(id);
}

/** O id de conta tem cara de pasta do Antigravity ("antigravity", "antigravity-cli", "antigravity~2")? */
export function looksLikeAntigravityId(id: string): boolean {
  return /(?:^|[:/\\])\.?antigravity(?:[-_.~]|$)/i.test(id);
}

/** Ferramenta da conta: a do snapshot; sem ela, a dica de quem chamou ou o jeito do id. */
export function accountProvider(account: Pick<AccountInfo, 'provider'> | undefined, fallbackId = '', hint?: Provider): Provider {
  if (account) return providerOf(account);
  if (hint) return hint;
  if (looksLikeCodexId(fallbackId)) return 'codex';
  if (looksLikeAntigravityId(fallbackId)) return 'antigravity';
  return 'claude';
}

const FALLBACK_SHORT: Record<Provider, string> = { claude: '?', codex: 'X', antigravity: 'A' };

/**
 * Letra do chip de uma conta que não está no snapshot: a primeira letra depois do prefixo da pasta
 * (".claude-conta2" -> "C", ".codex-trabalho" -> "T", "antigravity-cli" -> "C").
 */
export function fallbackShort(id: string, provider: Provider = accountProvider(undefined, id)): string {
  const rest = id
    .replace(/^.*:/, '')
    .replace(/~\d+$/, '')
    .replace(/^\.?(?:claude|codex|antigravity)(?=[-_.]|$)[-_.]?/i, '');
  const letter = /[\p{L}\p{N}]/u.exec(rest)?.[0];
  if (letter) return letter.toUpperCase();
  return FALLBACK_SHORT[provider];
}

/** O selo de ferramenta ao lado do nome da conta (não repete quando o nome já cita a ferramenta). */
export function showsProviderTag(provider: Provider, accountName = ''): boolean {
  if (provider === 'claude') return false;
  return !new RegExp(provider, 'i').test(accountName);
}

/** Dica do selo de ferramenta (title). */
export function providerTagTitle(provider: Provider): string {
  if (provider === 'codex') return tr('Agente do Codex (OpenAI)');
  if (provider === 'antigravity') return tr('Agente do Antigravity (Google)');
  return PROVIDER_NAME[provider];
}

/** Rótulo do chip da conta (dica e leitores de tela): "Conta C (dev@x.com)", "Codex · plano Team". */
export function accountChipLabel(account: Pick<AccountInfo, 'name' | 'email' | 'plan' | 'provider'> | undefined, fallbackId: string, provider: Provider): string {
  const tool = PROVIDER_NAME[provider];
  if (!account) return fallbackId ? `${fallbackId}${provider !== 'claude' ? ` · ${tool}` : ''}` : tr('Conta desconhecida');
  if (provider === 'claude') return `${account.name}${account.email ? ` (${account.email})` : ''}`;
  const tag = showsProviderTag(provider, account.name) ? ` · ${tool}` : '';
  return `${account.name}${tag}${account.plan ? tr(' · plano {0}', [account.plan]) : ''}`;
}

/**
 * Texto do escritório vazio. Os atalhos ("atalhos c ou d") são só das contas do Claude Code, que vêm de aliases do
 * shell; outras ferramentas entram quando há conta delas.
 */
export function emptyOfficeHint(accounts: readonly Pick<AccountInfo, 'short' | 'provider'>[]): string {
  const keys = shortcutHint(accounts.filter((a) => !isExternalProvider(a)));
  const hasCodex = accounts.some(isCodex);
  const hasAgy = accounts.some(isAntigravity);
  if (hasCodex && hasAgy) return tr('Abra o Claude Code{0}, o Codex ou o Antigravity em qualquer projeto e veja seu agente chegar.', [keys ? ` (${keys})` : '']);
  if (hasCodex) return tr('Abra o Claude Code{0} ou o Codex em qualquer projeto e veja seu agente chegar.', [keys ? ` (${keys})` : '']);
  if (hasAgy) return tr('Abra o Claude Code{0} ou o Antigravity em qualquer projeto e veja seu agente chegar.', [keys ? ` (${keys})` : '']);
  return tr('Abra o Claude Code em qualquer projeto{0} e veja seu agente chegar.', [keys ? ` (${keys})` : '']);
}

/** Algum pedido de permissão do Codex esperando: o prazo é curto e o cartão conta os segundos (relógio de 1 s). */
export function hasCodexPermission(snap: Pick<OfficeSnapshot, 'agents'> | null): boolean {
  return !!snap?.agents.some((a) => a.permission && isCodex(a.permission) && a.status !== 'offline' && a.status !== 'done');
}

/** Como ver o Codex ao vivo e aprovar pelo escritório (gaveta de um agente do Codex e ajuda). */
export const CODEX_LIVE_HINT = tr('Para ver o Codex ao vivo e aprovar pelo escritório: `npm run codex:install` e aprove os hooks em `/hooks` no Codex.');

/** Como ver o Antigravity ao vivo com status instantâneo (gaveta de um agente do Antigravity e ajuda). */
export const ANTIGRAVITY_LIVE_HINT = tr('Para ver o Antigravity ao vivo com pasta e status instantâneos: `npm run antigravity:install`.');

/** Políticas de aprovação do Codex (`approval_policy`), quando o servidor as manda no lugar do modo de permissão. */
const CODEX_APPROVALS: Record<string, string> = {
  untrusted: tr('Pergunta antes de quase tudo'),
  'on-request': tr('Pergunta quando precisa'),
  'on-failure': tr('Pergunta quando um comando falha'),
  never: tr('Nunca pergunta'),
  'full-access': tr('Acesso total (sem sandbox nem aprovações)'),
};

/** Aprovação de um agente do Codex em português (valor desconhecido passa como veio). */
export function codexApprovalLabel(policy: string | undefined): string {
  if (!policy) return '—';
  return CODEX_APPROVALS[policy] ?? policy;
}
