// Valores aceitos pelos caminhos de lançamento do escritório.
export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan'] as const;
export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-request', 'never'] as const;
export type CodexApprovalPolicy = (typeof CODEX_APPROVAL_POLICIES)[number];

export function isCodexApprovalPolicy(value: unknown): value is CodexApprovalPolicy {
  return (CODEX_APPROVAL_POLICIES as readonly unknown[]).includes(value);
}

export const CODEX_FULL_ACCESS = 'full-access';
export type CodexPermissionChoice = CodexApprovalPolicy | typeof CODEX_FULL_ACCESS;

export function isCodexPermissionChoice(value: unknown): value is CodexPermissionChoice {
  return value === CODEX_FULL_ACCESS || isCodexApprovalPolicy(value);
}

/** Inclui políticas observadas que o escritório não oferece no seletor. */
export function codexPolicyName(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length && value.length <= 60) return value;
  if (value && typeof value === 'object' && 'granular' in value) return 'granular';
}

export const AGY_ACP_MODES = ['default', 'accept-edits', 'auto', 'plan'] as const;
export type AgyAcpMode = (typeof AGY_ACP_MODES)[number];

export function isAgyAcpMode(value: unknown): value is AgyAcpMode {
  return (AGY_ACP_MODES as readonly unknown[]).includes(value);
}
