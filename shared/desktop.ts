// Textos do aplicativo desktop (src-tauri/): menu e dica da bandeja, notificações, tela de carregamento e erros.
// O Rust não chama tr(), então os textos ficam aqui (e no `npm run i18n:check`) e `npm run desktop:strings` grava
// todos os idiomas em src-tauri/locales.json, que o binário embute. Um teste confere que o arquivo está em dia.
// Lacunas {0}, {1}... são preenchidas no Rust (src-tauri/src/i18n.rs).
import { getLocale, LOCALES, setLocale, tr, type Locale } from './i18n';

/** Arquivo gerado, relativo à raiz do repositório. */
export const DESKTOP_LOCALES_FILE = 'src-tauri/locales.json';

/** Os textos no idioma ativo, por id (o id é o que o Rust usa). */
export function desktopStrings(): Record<string, string> {
  return {
    menuOpen: tr('Abrir escritório'),
    menuConnecting: tr('Conectando…'),
    menuAutostart: tr('Iniciar com o sistema'),
    menuInteractiveTerminal: tr('Terminal interativo'),
    menuInteractiveTerminalEnv: tr('Terminal interativo (HABBLAUD_PTY)'),
    menuInteractiveTerminalExternal: tr('Terminal interativo (servidor externo)'),
    menuInteractiveTerminalUnavailable: tr('Terminal interativo (indisponível)'),
    dialogInteractiveTerminalTitle: tr('Ligar terminal interativo?'),
    dialogInteractiveTerminalBody: tr(
      'Com o terminal interativo ligado, qualquer programa nesta máquina que fale com http://127.0.0.1:{0} — inclusive um agente executando comandos — poderá abrir sessões de agentes em qualquer pasta, digitar comandos (inclusive comandos de shell) e encerrar ou assumir sessões locais. Em computadores compartilhados ou com agentes sem supervisão, deixe desligado. O servidor local será reiniciado.',
    ),
    dialogInteractiveTerminalConfirm: tr('Ligar e reiniciar'),
    dialogInteractiveTerminalCancel: tr('Cancelar'),
    logInteractiveTerminalUnavailable: tr('Terminal interativo indisponível: {0}'),
    logWebviewReloading: tr('A visualização do escritório encerrou inesperadamente ({0}); recarregando…'),
    logWebviewCrashLimit: tr('A visualização do escritório encerrou várias vezes seguidas ({0}); recarga automática pausada.'),
    menuRestart: tr('Reiniciar servidor'),
    menuRestartExternal: tr('Reiniciar servidor (servidor externo)'),
    menuQuit: tr('Sair do Habblaud'),
    statusServerDown: tr('Servidor fora do ar'),
    statusEmpty: tr('Escritório vazio'),
    statusWaitingOne: tr('✋ {0} ({1}) precisa de você'),
    statusWaitingMany: tr('✋ {0} agentes precisam de você'),
    statusWorkingOne: tr('{0} trabalhando · {1} agente'),
    statusWorkingMany: tr('{0} trabalhando · {1} agentes'),
    statusIdleOne: tr('{0} agente à toa'),
    statusIdleMany: tr('{0} agentes à toa'),
    notifyAttention: tr('{0} precisa da sua atenção.'),
    notifyWaitingFor: tr('{0} precisa de você: {1}'),
    splashOpening: tr('Abrindo o escritório…'),
    errorDistMissing: tr('Não encontrei dist/server/index.js. Rode `npm run build` antes de abrir o aplicativo.'),
    errorNodeMissing: tr('Executável `node` não encontrado (instale Node.js 22+ ou defina HABBLAUD_NODE_BIN).'),
    errorSpawn: tr('Falha ao iniciar o servidor ({0}): {1}'),
    errorExited: tr('O servidor do Habblaud encerrou durante a inicialização (código {0}).'),
    errorTimeout: tr('O servidor do Habblaud não respondeu em {0} após {1} s.'),
    errorInit: tr('Falha ao iniciar o aplicativo Habblaud'),
  };
}

/** Todos os idiomas: { "pt-BR": {...}, "en": {...}, ... }, como vai para src-tauri/locales.json. */
export function desktopLocales(): Record<Locale, Record<string, string>> {
  const before = getLocale();
  const out = {} as Record<Locale, Record<string, string>>;
  try {
    for (const { id } of LOCALES) {
      setLocale(id);
      out[id] = desktopStrings();
    }
  } finally {
    setLocale(before);
  }
  return out;
}

/** O conteúdo exato de src-tauri/locales.json. */
export function desktopLocalesJson(): string {
  return `${JSON.stringify(desktopLocales(), null, 2)}\n`;
}
