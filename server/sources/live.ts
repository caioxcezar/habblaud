// Eventos de hooks ao vivo para fontes externas (Codex, Antigravity...): o script de hook envia o JSON recebido no
// stdin para /api/<provedor>/events e a rota repassa aqui.

export interface HookEventMeta {
  /** PID do processo da sessão no host (quando o hook conseguiu identificá-lo com segurança). */
  pid?: number;
}

export interface HookLive {
  /**
   * Aplica um evento de hook recebido ao escritório. `account` = conta resolvida pelo caminho do diretório da
   * ferramenta (ou o rótulo enviado pelo hook; ausente = deduzida do `transcript_path` / `transcriptPath` ou da
   * sessão). Devolve false para evento desconhecido ou sessão que não casa com nenhuma conta da fonte.
   */
  applyHookEvent(account: string | undefined, input: Record<string, unknown>, meta?: HookEventMeta): boolean;
}
