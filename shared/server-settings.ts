// Catálogo das variáveis de ambiente que o servidor do Habblaud lê (issue #117): o modal Configurações › Servidor mostra
// cada uma com o valor em uso e de onde veio. A lista é única para o servidor (GET /api/server-settings,
// server/settings/view.ts) e para a página (client/src/ui/server-settings.ts); um teste confere que toda variável lida
// pelo código do servidor está aqui ou em SERVER_INTERNAL_VARS. Só as entradas com `editable` podem ser alteradas
// pelo escritório.
//
// Descrições e padrões são funções para o texto sair no idioma em uso quando o modal é exibido.
import { tr } from './i18n';

export const HOLD_SETTING = { name: 'HABBLAUD_HOLD_MIN', min: 1, max: 1440, fallback: 120 } as const;

export function isHoldMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= HOLD_SETTING.min && value <= HOLD_SETTING.max;
}

export type ServerSettingGroup = 'network' | 'sessions' | 'remote' | 'sources' | 'spawn' | 'programs' | 'data' | 'world';

export interface ServerSettingDef {
  name: string;
  group: ServerSettingGroup;
  /** O que a variável faz. */
  desc: () => string;
  /** O padrão, em palavras, quando a variável não está definida e o servidor não manda o valor em uso. */
  def: () => string;
  /** Segredo: o valor nunca sai do servidor; a página só sabe se está definido. */
  secret?: true;
  editable?: true;
}

/** Ordem e títulos dos grupos no modal. */
export const SERVER_SETTING_GROUPS: readonly { id: ServerSettingGroup; title: () => string }[] = [
  { id: 'network', title: () => tr('Rede e acesso') },
  { id: 'sessions', title: () => tr('Terminal, mensagens e ações nas sessões') },
  { id: 'remote', title: () => tr('Acesso pelo celular') },
  { id: 'sources', title: () => tr('Fontes e contas') },
  { id: 'spawn', title: () => tr('Novo agente') },
  { id: 'programs', title: () => tr('Programas') },
  { id: 'data', title: () => tr('Dados e geral') },
  { id: 'world', title: () => tr('Habblaud World') },
];

const on = () => tr('ligado');
const off = () => tr('desligado');
const auto = () => tr('detecção automática');
const none = () => '—';

export const SERVER_SETTINGS: readonly ServerSettingDef[] = [
  // Rede e acesso
  { name: 'HABBLAUD_PORT', group: 'network', desc: () => tr('Porta HTTP (no Docker, a porta publicada no computador).'), def: () => '4747' },
  {
    name: 'HABBLAUD_HOST',
    group: 'network',
    desc: () => tr('Endereço de escuta no modo Node. Fora de 127.0.0.1/localhost, o terminal e tudo o que age nas sessões ficam desligados.'),
    def: () => '127.0.0.1',
  },
  {
    name: 'HABBLAUD_BIND',
    group: 'network',
    desc: () => tr('Só no Docker (no .env): onde a porta é publicada. 0.0.0.0 abre para a rede local e desliga o terminal.'),
    def: () => '127.0.0.1',
  },
  { name: 'HABBLAUD_ALLOWED_HOSTS', group: 'network', desc: () => tr('Nomes extras aceitos no endereço (ex.: meu-mac.local), além de localhost e IPs.'), def: none },
  {
    name: 'HABBLAUD_DEV_EXPOSE',
    group: 'network',
    desc: () => tr('Só no npm run dev: 1 deixa o modo dev escutar num HABBLAUD_HOST fora do loopback.'),
    def: off,
  },
  // Terminal, mensagens e ações nas sessões
  {
    name: 'HABBLAUD_TERMINAL',
    group: 'sessions',
    desc: () => tr('0 desliga o terminal, responder e mandar mensagens pelo escritório e o editor de personagens. Com a porta exposta, já ficam desligados.'),
    def: () => tr('ligado (só com acesso local)'),
  },
  {
    name: 'HABBLAUD_PTY',
    group: 'sessions',
    desc: () => tr('1 liga o terminal interativo (abrir, assumir e encerrar sessões do Claude Code) e o Novo agente.'),
    def: off,
  },
  { name: 'HABBLAUD_MENSAGENS', group: 'sessions', desc: () => tr('0 desliga só as mensagens pelo escritório.'), def: () => tr('ligado (com o terminal)') },
  {
    name: 'HABBLAUD_ANTIGRAVITY_MENSAGENS',
    group: 'sessions',
    desc: () => tr('0 desliga só as mensagens às conversas do agy.'),
    def: () => tr('ligado (com as mensagens)'),
  },
  // Acesso pelo celular
  {
    name: 'HABBLAUD_REMOTE_ALLOW',
    group: 'remote',
    desc: () => tr('O que o celular com login pode fazer: permissions, messages, terminal, spawn (separados por vírgula) ou none.'),
    def: () => 'permissions',
  },
  { name: 'HABBLAUD_REMOTE_USER', group: 'remote', desc: () => tr('Usuário do login do celular (escrito pelo npm run remote:setup).'), def: none },
  {
    name: 'HABBLAUD_REMOTE_PASSWORD_HASH',
    group: 'remote',
    desc: () => tr('Hash da senha do login do celular (escrito pelo npm run remote:setup).'),
    def: none,
    secret: true,
  },
  {
    name: 'HABBLAUD_REMOTE_PASSWORD',
    group: 'remote',
    desc: () => tr('Senha em texto puro: não é aceita (o acesso remoto fica desligado). Use npm run remote:setup.'),
    def: none,
    secret: true,
  },
  { name: 'HABBLAUD_REMOTE_PORT', group: 'remote', desc: () => tr('Porta do acesso pelo celular no modo Node.'), def: () => '4748' },
  { name: 'HABBLAUD_REMOTE_HOST', group: 'remote', desc: () => tr('Endereço de escuta do acesso pelo celular no modo Node.'), def: () => '0.0.0.0' },
  { name: 'HABBLAUD_REMOTE_TLS_DIR', group: 'remote', desc: () => tr('Pasta do certificado HTTPS do acesso pelo celular.'), def: () => '~/.habblaud/remote-tls/server' },
  {
    name: 'HABBLAUD_REMOTE_INSECURE_HTTP',
    group: 'remote',
    desc: () => tr('1 força HTTP sem criptografia no acesso pelo celular (senha e cookie às claras na rede).'),
    def: off,
  },
  // Fontes e contas
  { name: 'HABBLAUD_CLAUDE_DIRS', group: 'sources', desc: () => tr('Pastas das contas do Claude Code, separadas por vírgula.'), def: auto },
  {
    name: 'HABBLAUD_ACCOUNTS',
    group: 'sources',
    desc: () => tr('JSON para mudar nome, letra ou cor das contas, casando pelo nome da pasta da conta.'),
    def: none,
  },
  { name: 'HABBLAUD_CODEX', group: 'sources', desc: () => tr('0 desliga o Codex no escritório.'), def: on },
  { name: 'HABBLAUD_CODEX_DIRS', group: 'sources', desc: () => tr('Pastas do Codex, separadas por vírgula (em vez de ~/.codex* e CODEX_HOME).'), def: auto },
  { name: 'HABBLAUD_ANTIGRAVITY', group: 'sources', desc: () => tr('0 desliga o Antigravity no escritório.'), def: on },
  {
    name: 'HABBLAUD_ANTIGRAVITY_DIRS',
    group: 'sources',
    desc: () => tr('Pastas do Antigravity, separadas por vírgula; uma conta por pasta.'),
    def: auto,
  },
  {
    name: 'HABBLAUD_ANTIGRAVITY_TIMEOUT',
    group: 'sources',
    desc: () => tr('Segundos sem atividade até a sessão do Antigravity sair do escritório quando não há trava de presença nem PID visível (mínimo 60).'),
    def: () => '1800',
  },
  { name: 'HABBLAUD_USAGE_DIR', group: 'sources', desc: () => tr('Onde o mod (ou o statusline) grava o uso.'), def: () => '~/.habblaud/usage' },
  {
    name: 'HABBLAUD_AGY_USAGE_POLL',
    group: 'sources',
    desc: () => tr('De quantos em quantos segundos o servidor lê o /usage do agy (mínimo 60); 0 desliga.'),
    def: () => '300',
  },
  // Novo agente
  {
    name: HOLD_SETTING.name,
    group: 'spawn',
    desc: () => tr('Tempo em minutos que as conversas do Novo agente (Codex e Antigravity) ficam no escritório depois do último turno.'),
    def: () => String(HOLD_SETTING.fallback),
    editable: true,
  },
  {
    name: 'HABBLAUD_ATTACHMENTS_DIR',
    group: 'spawn',
    desc: () => tr('Onde ficam os anexos enviados pelo Novo agente.'),
    def: () => '~/.habblaud/attachments',
  },
  // Programas
  {
    name: 'HABBLAUD_CLAUDE_BIN',
    group: 'programs',
    desc: () => tr('O executável do Claude Code usado pelo terminal interativo e pelo Novo agente.'),
    def: () => tr('claude do PATH'),
  },
  {
    name: 'HABBLAUD_CODEX_BIN',
    group: 'programs',
    desc: () => tr('O executável do Codex que entrega as mensagens e roda o Novo agente.'),
    def: () => tr('codex do PATH'),
  },
  {
    name: 'HABBLAUD_AGY_BIN',
    group: 'programs',
    desc: () => tr('O executável do agy usado para ler o /usage, entregar mensagens e rodar o Novo agente.'),
    def: () => tr('agy do PATH ou do instalador oficial'),
  },
  { name: 'HABBLAUD_WHISPER_BIN', group: 'programs', desc: () => tr('O whisper-cli usado pelo ditado.'), def: auto },
  { name: 'HABBLAUD_WHISPER_MODEL', group: 'programs', desc: () => tr('O modelo do Whisper usado pelo ditado.'), def: auto },
  { name: 'HABBLAUD_FFMPEG_BIN', group: 'programs', desc: () => tr('O ffmpeg usado pelo ditado.'), def: auto },
  { name: 'HABBLAUD_DICTATION_LANGS', group: 'programs', desc: () => tr('Idiomas do ditado, separados por vírgula.'), def: () => 'pt,en' },
  // Dados e geral
  {
    name: 'HABBLAUD_DATA_DIR',
    group: 'data',
    desc: () => tr('Onde o Habblaud guarda os próprios dados (nomes, linha do tempo, Meu dia).'),
    def: () => '~/.habblaud',
  },
  { name: 'HABBLAUD_MOD_DIR', group: 'data', desc: () => tr('Onde fica a cópia estável dos plugins do Claude Code.'), def: auto },
  { name: 'HABBLAUD_TIMELINE', group: 'data', desc: () => tr('0 desliga a gravação da linha do tempo (timelapse).'), def: on },
  { name: 'HABBLAUD_UPDATE_CHECK', group: 'data', desc: () => tr('0 desliga a busca de versão nova no GitHub.'), def: on },
  {
    name: 'HABBLAUD_LANG',
    group: 'data',
    desc: () => tr('Idioma dos textos montados pelo servidor (atividades, avisos, logs): pt-BR, en, es ou fr.'),
    def: () => tr('idioma do sistema'),
  },
  { name: 'HABBLAUD_DEMO', group: 'data', desc: () => tr('1 liga o modo demonstração ao iniciar.'), def: off },
  {
    name: 'HABBLAUD_ROOM_TITLES',
    group: 'data',
    desc: () => tr('1 usa o título da sessão do agente principal como nome da sala em vez do nome da pasta.'),
    def: off,
  },
  { name: 'HABBLAUD_IN_DOCKER', group: 'data', desc: () => tr('Diz ao servidor que ele roda num container (a imagem do Docker já define).'), def: auto },
  // Habblaud World
  {
    name: 'HABBLAUD_WORLD',
    group: 'world',
    desc: () => tr('0 desliga tudo do Habblaud World (rotas e interface): nada sai do computador.'),
    def: on,
  },
  { name: 'HABBLAUD_WORLD_URL', group: 'world', desc: () => tr('Endereço do servidor do mundo, só https:// ou wss:// (sem caminho).'), def: () => 'https://server.habblaud.com' },
  {
    name: 'HABBLAUD_WORLD_DEV',
    group: 'world',
    desc: () => tr('1 aceita um servidor do mundo local sem TLS (127.0.0.1 ou host.docker.internal).'),
    def: off,
  },
];

/**
 * Variáveis lidas pelo servidor que ficam fora do modal: testes, build, os hooks dos plugins (que leem o próprio
 * ambiente, não o do servidor), o app desktop e o que os scripts passam ao processo filho.
 */
export const SERVER_INTERNAL_VARS: readonly string[] = [
  'HABBLAUD_LANG_TEST',
  'HABBLAUD_TEST_ACL_PATH',
  'HABBLAUD_ACL_PATH',
  'HABBLAUD_ACL_OPERATION',
  'HABBLAUD_ACL_DESTINATION',
  'HABBLAUD_BUILD_COMMIT',
  'HABBLAUD_BUILD_DIRTY',
  'HABBLAUD_HOOK_DEBUG',
  'HABBLAUD_PERMISSION_TIMEOUT',
  'HABBLAUD_CODEX_PERMISSION_TIMEOUT',
  'HABBLAUD_SPAWN_URL',
  'HABBLAUD_NODE_BIN',
];

/** De onde veio o valor em uso. */
export type ServerSettingSource = 'env' | 'default' | 'saved';

/** Uma variável como o servidor a vê agora (GET /api/server-settings). */
export interface ServerSettingValue {
  name: string;
  source: ServerSettingSource;
  /** O valor em uso: o da variável (mascarado) ou, sem ela, o que o servidor calculou. Nunca vem para um segredo. */
  value?: string;
  /** Só para os segredos: a variável está definida. */
  set?: boolean;
}

export interface ServerSettingsResponse {
  /** O servidor roda no Docker (as variáveis vão no .env). */
  docker: boolean;
  settings: ServerSettingValue[];
}

export function serverSettingDef(name: string): ServerSettingDef | undefined {
  return SERVER_SETTINGS.find((d) => d.name === name);
}
