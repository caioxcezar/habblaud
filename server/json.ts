// Leitura defensiva de JSON vindo de fora (hooks, transcripts): objeto e texto não vazio, sem lançar.

export type Rec = Record<string, unknown>;

/** O valor, se for um objeto (não array nem null); senão undefined. */
export function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

/** O texto sem espaços nas pontas, se for uma string não vazia; senão undefined. */
export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}
