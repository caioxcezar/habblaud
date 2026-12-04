// Valores aceitos pelos caminhos de lançamento do escritório.
export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan'] as const;
export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-request', 'never'] as const;
export type CodexApprovalPolicy = (typeof CODEX_APPROVAL_POLICIES)[number];

export function isCodexApprovalPolicy(value: unknown): value is CodexApprovalPolicy {
  return (CODEX_APPROVAL_POLICIES as readonly unknown[]).includes(value);
}

/** Inclui políticas observadas que o escritório não oferece no seletor. */
export function codexPolicyName(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length && value.length <= 60) return value;
  if (value && typeof value === 'object' && 'granular' in value) return 'granular';
}
