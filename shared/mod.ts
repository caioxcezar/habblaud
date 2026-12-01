// Protocolo compartilhado da instalação e gerenciamento dos plugins do Claude Code (mod/) pelo próprio Habblaud.
// Código puro: sem APIs de Node nem de DOM.

export type ModPluginName = 'habblaud' | 'habblaud-permissoes' | 'habblaud-mensagens';

export interface ModPluginStatus {
  /** Nome curto do plugin ("habblaud", "habblaud-permissoes", "habblaud-mensagens"). */
  name: ModPluginName;
  /** Id completo no marketplace ("habblaud@habblaud"...). */
  id: string;
  installed: boolean;
  enabled: boolean;
  version?: string;
  /** Instalado numa versão diferente da versão atual do Habblaud. */
  outdated: boolean;
  errors: string[];
}

export interface ModAccountStatus {
  /** Basename da pasta da conta (ex.: ".claude"). */
  id: string;
  /** Caminho exibível (com ~ quando está no HOME). */
  dir: string;
  /** Rótulo legível (ex.: ".claude (~/.claude)"). */
  label: string;
  /** Marketplace "habblaud" aponta para a pasta estável (ou para o clone atual). */
  marketplaceOk: boolean;
  marketplacePath?: string;
  /** Restos do nome antigo (codetown), se houver. */
  legacy?: string;
  plugins: ModPluginStatus[];
  disableAllHooks: boolean;
  /** Erro ao consultar esta conta pelo CLI. */
  error?: string;
}

export interface ModStatusResponse {
  /** Versão do Habblaud em execução (versão dos plugins empacotados). */
  version: string;
  /** Versão mínima do Claude Code exigida pelos mods. */
  minClaudeVersion: string;
  /** Pasta estável onde os plugins empacotados são copiados para o Claude Code carregar. */
  stableDir: string;
  /** Comando ou caminho do `claude` usado na verificação. */
  claudeCmd: string;
  claudeFound: boolean;
  claudeVersion?: string;
  /** true quando `claudeFound` e `claudeVersion >= minClaudeVersion` (ou versão não reconhecida). */
  claudeSupported: boolean;
  /** Motivo de indisponibilidade (não encontrado, versão antiga, falha do CLI). */
  claudeError?: string;
  accounts: ModAccountStatus[];
  anyInstalled: boolean;
  anyOutdated: boolean;
}

export interface ModActionRequest {
  /** Instalar/manter o plugin habblaud-permissoes (padrão: true). */
  permissions?: boolean;
  /** Instalar/manter o plugin habblaud-mensagens (padrão: false na interface: exige opt-in explícito). */
  messages?: boolean;
  /** Comando ou caminho personalizado do executável `claude`. */
  claudeCmd?: string;
}

export interface ModStepResult {
  kind: 'done' | 'unchanged' | 'warn' | 'error';
  text: string;
}

export interface ModAccountActionResult {
  label: string;
  ok: boolean;
  steps: ModStepResult[];
}

export interface ModActionResponse {
  ok: boolean;
  action: 'install' | 'update' | 'uninstall';
  changed: number;
  /** true quando algum plugin foi instalado, atualizado ou removido e sessões abertas precisam de /reload-plugins. */
  reloadNeeded: boolean;
  accounts: ModAccountActionResult[];
  error?: string;
  status?: ModStatusResponse;
}
