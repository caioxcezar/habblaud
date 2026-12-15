// Servidor do Habblaud: observa as sessões abertas do Claude Code (todas as contas),
// mantém o modelo do escritório e transmite via SSE. Sem dependências de runtime.
//   npm run dev    -> tsx server/index.ts --dev (Vite em middleware mode, HMR no mesmo servidor)
//   npm start      -> node dist/server/index.js (serve dist/client)
import http from 'node:http';
import { CODEX_FULL_ACCESS, isAgyAcpMode, isCodexPermissionChoice } from '../shared/permission-options';
import type { AgentInfo } from '../shared/types';
import { join } from 'node:path';
import { codexDirsRefused, isDefaultDir } from './accounts/detect';
import { AccountsService } from './accounts/service';
import { isLoopbackBind, isTruthy, loadConfig, messagesOffReason, terminalOffReason, worldSocketUrl } from './config';
import { createApiHandler, sendJson } from './http/app';
import { createRequestGuard, isLoopbackHost } from './http/guard';
import { createRemoteFallback } from './http/fallback';
import { createLocalViewer } from './http/privacy';
import { createRemoteGate, isRemoteRequest, loadSecret, RemoteSessions, startRemoteListener, type RemoteListener } from './http/remote';
import { Hub } from './http/sse';
import { createStaticHandler } from './http/static';
import { TerminalStreams } from './http/terminal';
import { createTimelineHandler } from './http/timeline';
import { TIMELINE_DIR, TimelineRecorder } from './history/timeline';
import { DayStatsService } from './history/daystats';
import { describeStateMigration, legacyEnvWarning, migrateLegacyStateDir } from './legacy';
import { errMsg, log } from './log';
import { NameStore } from './model/names';
import { Office } from './model/office';
import { RoomAliases } from './model/room-aliases';
import { createPtyRoutes } from './http/pty';
import { claudeBinFrom, isExecutableFile, loadPty, nodePtyProblem, PtyManager, type ScreenFactory, type SpawnPty } from './pty/manager';
import { loadHeadlessScreen } from './pty/screen';
import { openMainAgent, SessionHistory } from './sources/history';
import { HistorySet, SourceSet } from './sources/source';
import { createPermissionRoutes } from './permissions/http';
import { createAgyPermissionBridge } from './permissions/antigravity';
import { createCodexPermissionBridge } from './permissions/codex-turn';
import { PermissionRegistry } from './permissions/registry';
import { codexAccountOf } from './codex/http';
import { createAgyPromptRunner, type AgyPromptJob } from './messages/antigravity';
import { createAgyLauncher, createAgyStartRunner, runManagedAgyTurn } from './spawn/antigravity';
import { createCodexQueueRunner, findCodexBin } from './messages/codex';
import { createMessageRoutes } from './messages/http';
import { MessageRegistry } from './messages/registry';
import { createModRoutes } from './mod/http';
import { ModService } from './mod/service';
import { hasBundledMod } from './mod/stage';
import type { CodexLive } from './sources/codex/live';
import { ClaudeWatcher } from './sources/watcher';
import { discoverCodexDirs } from './sources/codex/accounts';
import { CodexHistory } from './sources/codex/history';
import { CodexSource } from './sources/codex/source';
import { discoverAntigravityDirs } from './sources/antigravity/accounts';
import { AntigravityHistory } from './sources/antigravity/history';
import { AntigravitySource } from './sources/antigravity/source';
import { AgyUsagePoller, findAgyBin, usagePollSeconds } from './sources/antigravity/usage-cli';
import { createBuildReader, readBuildInfo } from './build';
import { UpdateChecker } from './updates/checker';
import { getLocale, tr } from '../shared/i18n';
import type { WorldLocale } from '../shared/world/protocol';
import { createCliRunner, createOpener, SpawnService } from './spawn/spawn';
import { createCodexExecRunner, createCodexLauncher, managedApprovalSnapshot, runManagedCodexTurn, type CodexExecRunner } from './spawn/codex';
import { CodexExecBridge } from './spawn/codex-bridge';
import { HeadlessHost, type HeldConversation } from './spawn/headless';
import type { HeadlessOutcome } from './spawn/headless-run';
import { runnableClaudeBin } from './claude-bin';
import { AttachmentStore } from './spawn/attachments';
import { recentFolders } from './spawn/folders';
import { isDemoId } from '../shared/timeline';
import { DictationService } from './dictation/dictation';
import { createWhisperTranscriber, findWhisper } from './dictation/whisper';
import { DeliveryIndex } from './deliveries/deliveries';
import { FileFetcher } from './deliveries/fetcher';
import { WorldClient } from './world/client';
import { createWorldRoutes } from './world/http';
import { WorldService } from './world/service';
import { WorldSettingsStore } from './world/settings';
import { OwnerSocial } from './world/social';
import { BuildingTokens } from './world/tokens';
import { BuildingUplink } from './world/uplink';
import { WorldViewer } from './world/viewer';
import { ServerSettingsStore } from './settings/store';
import { serverSettingsView } from './settings/view';

const config = loadConfig();
const startedAt = Date.now();

// Nome antigo (CodeTown, até a 0.3.2): leva ~/.codetown para ~/.habblaud antes de ler qualquer estado e avisa
// das variáveis CODETOWN_* que não valem mais. No Docker, quem migra é o docker:up.
if (!config.inDocker) {
  const r = migrateLegacyStateDir(config.home);
  const msg = describeStateMigration(r);
  if (msg) (r.error ? log.warn : log.info)(msg);
}
const legacyEnv = legacyEnvWarning(Object.keys(process.env));
if (legacyEnv) log.warn(legacyEnv);

const serverSettings = new ServerSettingsStore(join(config.dataDir, 'settings.json'));
const names = new NameStore(join(config.dataDir, 'names.json'));
names.load();
// Nomes de sala escolhidos pelo usuário (botão direito > Renomear).
const roomAliases = new RoomAliases(join(config.dataDir, 'rooms.json'));
roomAliases.load();

// Office, contas e fontes de agentes se referenciam (avisos de mudança / fontes): ligação tardia.
const late: { office?: Office; agents?: SourceSet; permissions?: PermissionRegistry; messages?: MessageRegistry; ptys?: PtyManager; ptyOff?: string } = {};
// Versão nova: consulta a release mais recente no GitHub a cada 6 h (HABBLAUD_UPDATE_CHECK=0 desliga).
const updates = new UpdateChecker({
  current: config.version,
  repo: config.repo,
  enabled: config.updateCheck,
  file: join(config.dataDir, 'updates.json'),
  onChange: () => late.office?.markDirty(),
});
updates.load();
// Habblaud World (server/world/): a conta e o personagem neste computador. Ligado por padrão (server.habblaud.com, ou
// HABBLAUD_WORLD_URL); nada sai do computador antes de a pessoa criar a conta e entrar. HABBLAUD_WORLD=0 esconde tudo
// (rotas 404 e nada na interface); uma HABBLAUD_WORLD_URL recusada deixa o recurso desligado.
const worldStore = new WorldSettingsStore(join(config.dataDir, 'world.json'));
if (config.world.enabled && config.world.url) worldStore.load();
// O social leve do dono (world/social.ts): likes do dia, "enquanto você estava fora", batidas na porta e bloqueados.
const worldSocial = config.world.enabled ? new OwnerSocial({ session: () => worldStore.get()?.deviceId, onChange: () => late.office?.markDirty() }) : undefined;
const world = config.world.enabled
  ? new WorldService({
      config: config.world,
      terminal: config.terminal,
      store: worldStore,
      client: config.world.url ? new WorldClient({ baseUrl: config.world.url, version: config.version }) : undefined,
      onChange: () => late.office?.markDirty(),
      social: worldSocial,
    })
  : undefined;
const accounts = new AccountsService({
  dirs: config.claudeDirs,
  home: config.home,
  env: process.env,
  usageDir: config.usageDir,
  onChange: () => late.office?.markDirty(),
});
const modService =
  !config.inDocker && config.terminal && hasBundledMod(config.rootDir)
    ? new ModService({
        rootDir: config.rootDir,
        version: config.version,
        home: config.home,
        env: process.env,
        log,
      })
    : undefined;
const office = new Office({
  names,
  roomAlias: (path) => roomAliases.get(path),
  roomTitles: config.roomTitles,
  version: config.version,
  // No modo dev o Vite serve o cliente direto do código-fonte: não há build para comparar.
  build: config.dev ? undefined : createBuildReader(config.rootDir),
  startedAt,
  accounts: (sessions) => accounts.list(sessions),
  sources: () => late.agents?.sources() ?? [],
  accountName: (id) => accounts.find(id)?.detected.name,
  terminal: config.terminal,
  modInstall: !!modService,
  permissions: () => late.permissions?.snapshot() ?? new Map(),
  approval: approvalState,
  fresh: (a) => late.messages?.freshState(a) ?? {},
  messages: config.messages ? () => late.messages?.reachable() ?? new Set() : undefined,
  ptys: () => (late.ptys ? { status: late.ptys.status(), list: late.ptys.list() } : { status: { enabled: false, reason: late.ptyOff ?? tr('desligado') }, list: [] }),
  updates: () => updates.status(),
  world: () => world?.meta() ?? { enabled: false, configured: false, state: 'off' },
});
// Fontes de agentes, uma por ferramenta (sources/source.ts): a do Claude Code e, depois dela, a do Codex (quando há
// pastas do Codex; HABBLAUD_CODEX=0 desliga), com o histórico dela no HistorySet abaixo e as contas registradas por
// ela mesma (accounts.setProviderAccounts). `codex` também recebe os eventos dos hooks do Codex (CodexLive).
const claude = new ClaudeWatcher({ accounts, office, inDocker: config.inDocker });
const agents = new SourceSet([claude]);
const codexDirs = config.codex ? discoverCodexDirs(process.env, config.home) : [];
// Conversas sem tela começadas pelo Novo agente (spawn/headless.ts): ficam no escritório entre um turno e outro, para
// receber as instruções seguintes. Erro do turno do pedido inicial vira atividade no agente (o das mensagens, o
// registro de mensagens conta). Um turno curto pode terminar antes de a fonte ler o rollout pela primeira vez.
const spawnNotices = new Map<string, { c: Readonly<HeldConversation>; o: HeadlessOutcome; at: number }>();
const headless = new HeadlessHost({
  holdMs: (serverSettings.holdMin ?? config.holdMin) * 60_000,
  onFinished: (c, o, kind) => {
    if (c.provider === 'antigravity') antigravity?.finishTurn(c.id);
    if (kind !== 'spawn') return;
    office.markDirty();
    if (!o.ok || o.denied.length) spawnNotices.set(`${c.provider}:${c.id}`, { c, o, at: Date.now() });
  },
});
function publishSpawnNotices(): void {
  if (!spawnNotices.size) return;
  const agentList = office.list();
  for (const [key, { c, o, at }] of spawnNotices) {
    if (!headless.holds(c.provider, c.id, c.home)) {
      spawnNotices.delete(key);
      continue;
    }
    const agentId = agentList.find((a) => a.kind === 'main' && a.provider === c.provider && a.sessionId === c.id)?.id;
    if (!agentId) continue;
    spawnNotices.delete(key);
    if (o.denied.length) {
      const text = c.provider === 'codex' ? tr('Precisou de permissão: continue no Codex') : tr('Precisou de permissão: continue no Antigravity');
      office.addActivity(agentId, { id: `${agentId}#spawn:denied`, kind: 'error', icon: '⛔', text, detail: o.denied.join(', '), at, error: true }, false);
    }
    if (!o.ok) {
      office.addActivity(agentId, { id: `${agentId}#spawn:error`, kind: 'error', icon: '⚠️', text: tr('O turno pelo Habblaud falhou'), ...(o.error ? { detail: o.error } : {}), at, error: true }, false);
    }
  }
}
const codex = codexDirs.length
  ? new CodexSource({
      accounts,
      office,
      dirs: codexDirs,
      env: process.env,
      home: config.home,
      held: (configDir) => headless.heldIds('codex', configDir),
      expiredTurnAt: (configDir, id) => headless.expiredTurnAt('codex', id, configDir),
    })
  : undefined;
if (codex) agents.add(codex);
const antigravityDirs = config.antigravity ? discoverAntigravityDirs(process.env, config.home) : [];
const antigravity = antigravityDirs.length
  ? new AntigravitySource({
      accounts,
      office,
      dirs: antigravityDirs,
      inDocker: config.inDocker,
      env: process.env,
      home: config.home,
      usageFile: join(config.usageDir, 'antigravity-quota.json'),
      prefixCacheDir: join(config.dataDir, 'antigravity-prefix'),
      held: (configDir) => headless.heldList('antigravity', configDir),
      expiredTurnAt: (configDir, id) => headless.expiredTurnAt('antigravity', id, configDir),
    })
  : undefined;
if (antigravity) agents.add(antigravity);
// Uso do Antigravity sem o agy aberto: roda `agy -p /usage` (local, 0 tokens) e grava o mesmo arquivo do statusline.
const agyBin = antigravity && !config.inDocker ? findAgyBin(process.env, config.home) : undefined;
const agyPollS = usagePollSeconds(process.env);
const agyUsage = agyBin && agyPollS > 0 ? new AgyUsagePoller({ bin: agyBin, file: join(config.usageDir, 'antigravity-quota.json'), pollMs: agyPollS * 1_000 }) : undefined;
// Eventos dos hooks do Codex (POST /api/codex/events, mod/habblaud-codex/hook.mjs): vão para a fonte do Codex ao vivo
// (CodexLive); sem ela (nenhuma pasta do Codex ou HABBLAUD_CODEX=0) a rota responde {ok: false}.
const codexLive: CodexLive | undefined = codex;
late.office = office;
late.agents = agents;
// Quem vê e-mail, organização e caminhos das contas e fontes (http/privacy.ts): conexão do loopback no Node; no Docker,
// a porta publicada só no próprio computador; nunca a porta remota. O cabeçalho Host não entra nessa conta.
const fullView = createLocalViewer({ inDocker: config.inDocker, dockerBindLoopback: isLoopbackBind(process.env.HABBLAUD_BIND), isRemote: isRemoteRequest });
// Página que pode responder pelo escritório: Host local na porta local; na remota, só com permissions liberado.
const hub = new Hub(office, {
  canAnswer: (req) => (isRemoteRequest(req) ? !!config.remote?.allow.has('permissions') : isLoopbackHost(req.headers.host)),
  fullView,
});
// "Meu dia": amostra o escritório a cada segundo e persiste em <dataDir>/stats/ (ver history/daystats.ts).
const stats = new DayStatsService({ dir: join(config.dataDir, 'stats'), snapshot: () => hub.current() });
stats.load();
// O prédio no Habblaud World (world/uplink.ts): só com o servidor do mundo aceito. Conecta sozinho com a conta aprovada, o
// personagem criado, a trava do terminal e sem pausa; o pacote sai só da projeção (shared/world/projection.ts).
const worldTokens = new BuildingTokens({ stats });
const worldUplink =
  world && config.world.url
    ? new BuildingUplink({
        url: worldSocketUrl(config.world.url),
        version: config.version,
        build: () => {
          const b = readBuildInfo(config.rootDir);
          return { commit: b.commit, dirty: b.dirty };
        },
        locale: () => getLocale() as WorldLocale,
        store: worldStore,
        canAct: () => config.terminal,
        agents: () => office.list(),
        subscribe: (cb) => office.onChange(cb),
        booting: () => office.isBooting(),
        tokens: () => worldTokens.read(),
        lastFile: join(config.dataDir, 'world-last-uplink.json'),
        onGoodbye: (reason) => world.goodbye(reason),
        onLeft: () => world.leftElsewhere(),
        onChange: () => office.markDirty(),
      })
    : undefined;
if (world && worldUplink) world.attachUplink(worldUplink);
// A cena Mundo (world/viewer.ts): a cidade pela mesma conexão do prédio, só com a cena aberta no navegador.
const worldViewer = worldUplink ? new WorldViewer() : undefined;
if (worldUplink && worldViewer) {
  worldViewer.attach(worldUplink);
  worldUplink.attachCity(worldViewer);
}
if (worldUplink && worldSocial) {
  worldSocial.attach(worldUplink);
  worldUplink.attachOwner(worldSocial);
}
// Terminal: só existe com bind local (ver terminalOffReason em config.ts).
// Cada agente com o parser da ferramenta dele (o do Claude Code por padrão).
const terminals = config.terminal
  ? new TerminalStreams({ office, transcriptPathOf: (id) => agents.transcriptPathOf(id), parserFor: (id) => agents.parserFor(id) })
  : undefined;
// Histórico do terminal (sessões recentes, abertas ou encerradas, de todas as ferramentas): mesma trava.
const history = config.terminal
  ? new HistorySet([new SessionHistory({ accounts: () => accounts.entries(), openAgentOf: (acc, sid) => openMainAgent(office.list(), acc, sid) })])
  : undefined;
if (history && codex) history.add(new CodexHistory({ accounts: () => accounts.entriesOf('codex'), openAgentOf: (acc, sid) => openMainAgent(office.list(), acc, sid) }));
if (history && antigravity) history.add(new AntigravityHistory({ accounts: () => accounts.entriesOf('antigravity'), openAgentOf: (acc, sid) => openMainAgent(office.list(), acc, sid) }));
// Entregas: o fim de cada pedido, lido dos transcripts do histórico (mesma trava do terminal). Os arquivos entregues
// são lidos aqui (Node, ou pasta de conta montada no Docker) ou pelo auxiliar do host.
const deliveries = history
  ? new DeliveryIndex({
      sessions: () => history.list(),
      resolve: (account, sessionId) => {
        const r = history.resolve(account, sessionId);
        return 'path' in r ? r : undefined;
      },
      isBusy: (id) => {
        const st = office.list().find((a) => a.id === id)?.status;
        return st === 'working' || st === 'waiting' || st === 'shell';
      },
      agentName: (id) => office.list().find((a) => a.id === id)?.name,
    })
  : undefined;
const deliveryFiles = deliveries
  ? new FileFetcher({
      direct: !config.inDocker,
      mapHostPath: (p) => {
        for (const e of accounts.entries()) {
          const host = e.detected.configDir.replace(/\/+$/, '');
          if (host && p.startsWith(`${host}/`)) return `${e.dir.replace(/\/+$/, '')}${p.slice(host.length)}`;
        }
        return undefined;
      },
    })
  : undefined;
// Linha do tempo do timelapse: grava cada snapshot novo (com throttle) em <dataDir>/timeline.
const timelineDir = join(config.dataDir, TIMELINE_DIR);
const timeline = config.timeline ? new TimelineRecorder({ dir: timelineDir }) : undefined;
if (timeline) hub.onSnapshot((snap) => timeline.ingest(snap));
// Responder pelo escritório (hook PermissionRequest): age sobre as sessões, então segue a mesma trava.
const permissions = config.terminal
  ? new PermissionRegistry({
      office,
      viewers: () => hub.localSize,
      answerLater: () => !!config.remote?.allow.has('permissions'),
      // Só o Claude Code: a busca da resposta dada no terminal lê o formato do transcript dele.
      transcriptPathOf: (id) => claude.transcriptPathOf(id),
      // Pedidos do hook do Codex: a conta pela pasta CODEX_HOME que ele manda.
      codexAccount: (account, codexHome) => codexAccountOf(accounts.entriesOf('codex'), account, codexHome),
      demoDecide: (id, d) => office.decideDemoPermission(id, d),
      demoDetail: (id) => office.demoPermission(id),
    })
  : undefined;
late.permissions = permissions;
// Mensagens pelo escritório (plugin habblaud-mensagens): entram na sessão como se você as tivesse digitado, então
// seguem a mesma trava (e HABBLAUD_MENSAGENS=0 desliga só elas). Ao Codex vão por `codex queue` (messages/codex.ts):
// fora do Docker o próprio servidor roda o comando (HABBLAUD_CODEX_BIN ou `codex` do PATH); no Docker, o auxiliar do
// host (npm run codex:bridge).
const codexBin = config.messages && !config.inDocker ? findCodexBin(process.env) : undefined;
// Ao Antigravity vão por `agy acp` (messages/antigravity.ts), só no modo Node e só com a conversa fechada;
// HABBLAUD_ANTIGRAVITY_MENSAGENS=0 desliga só elas. Com permissões ligadas, `session/request_permission` vai ao escritório.
const agyMessagesFlag = process.env.HABBLAUD_ANTIGRAVITY_MENSAGENS?.trim();
const agyMessagesOff = !!agyMessagesFlag && !isTruthy(agyMessagesFlag);
const agyRequestPermission =
  permissions && antigravity ? createAgyPermissionBridge({ permissions, refresh: () => antigravity.poll() }) : undefined;
const agyPrompt =
  config.messages && !agyMessagesOff && antigravity && agyBin
    ? createAgyPromptRunner(agyBin, { requestPermission: agyRequestPermission })
    : undefined;
// Terminal interativo e Novo agente: os dois rodam o Claude Code neste computador, então pedem a mesma liberação,
// HABBLAUD_PTY=1 (aceita os mesmos valores do HABBLAUD_TERMINAL).
const ptyFlag = process.env.HABBLAUD_PTY?.trim();
const ptyOptIn = isTruthy(ptyFlag);
// Novo agente pelo escritório (sessão do Claude Code em segundo plano, ou a tela do app do Claude preenchida): a
// liberação acima mais a trava das mensagens. No Docker, quem roda é o auxiliar do host (npm run codex:bridge).
const spawnOn = config.messages && ptyOptIn;
const attachments = spawnOn ? new AttachmentStore() : undefined;
const spawnBin = config.inDocker ? undefined : runnableClaudeBin(process.env);
// Codex no Novo agente (issue #36): app-server neste computador, na conta principal do Codex (a primeira pasta
// achada: CODEX_HOME ou ~/.codex). Precisa da fonte do Codex e de um binário local ou no auxiliar do host. Com as
// permissões ligadas (o terminal interativo), os pedidos de aprovação vão ao escritório (issue #116); sem elas, e no
// auxiliar do host (Docker), o Habblaud continua recusando sozinho.
const codexRequestApproval = permissions && codex ? createCodexPermissionBridge({ permissions, refresh: () => codex.poll() }) : undefined;
const codexExec: CodexExecRunner | undefined =
  spawnOn && codexBin && codex ? createCodexExecRunner(codexBin, { requestApproval: codexRequestApproval }) : undefined;
const codexExecBridge = spawnOn && config.inDocker && codex ? new CodexExecBridge() : undefined;
const runHostCodex = codexExecBridge?.run.bind(codexExecBridge);
const runCodex = codexExec ?? runHostCodex;
const codexHome = () => codex?.accountEntries()[0]?.detected.configDir;
const codexLauncher = runCodex
  ? createCodexLauncher({ run: runCodex, codexHome, host: headless })
  : undefined;
// Antigravity no Novo agente (issue #37 / ACP, issue #111): `agy acp` neste computador, numa conversa nova do
// Antigravity CLI, com aprovações encaminhadas ao escritório.
const agyCliDir = antigravity?.cliConfigDir();
const agyStart = spawnOn && agyBin && agyPrompt && agyCliDir
  ? createAgyStartRunner(agyBin, { requestPermission: agyRequestPermission })
  : undefined;
const agyLauncher =
  agyStart
    ? createAgyLauncher({ run: agyStart, home: () => antigravity?.cliConfigDir(), host: headless })
    : undefined;
const spawn = spawnOn
  ? new SpawnService(
      config.inDocker
        ? {
            attachments,
            hostCodex: codexExecBridge && codexLauncher
              ? {
                  available: () => !!codexHome() && codexExecBridge.available(),
                  supportsPermissionChoice: () => codexExecBridge.supportsPermissionChoice(),
                  supportsFullAccess: () => codexExecBridge.supportsFullAccess(),
                  launch: codexLauncher,
                }
              : undefined,
          }
        : {
            opener: createOpener(),
            cli: spawnBin ? createCliRunner(spawnBin) : undefined,
            attachments,
            launchers: { ...(codexLauncher ? { codex: codexLauncher } : {}), ...(agyLauncher ? { antigravity: agyLauncher } : {}) },
          },
    )
  : undefined;
// Ditado: no Docker quem transcreve é o auxiliar do host; no Node, o servidor, se achar o Whisper local.
const whisper = config.messages && !config.inDocker ? findWhisper() : undefined;
const dictation = config.messages
  ? new DictationService(whisper && !('missing' in whisper) ? { transcriber: createWhisperTranscriber(whisper) } : {})
  : undefined;
function heldAgent(a: AgentInfo): Readonly<HeldConversation> | undefined {
  if (a.provider !== 'codex' && a.provider !== 'antigravity') return undefined;
  const held = headless.get(a.provider, a.sessionId);
  const home = accounts.entriesOf(a.provider).find((e) => e.id === a.account)?.detected.configDir;
  return held && held.home === home ? held : undefined;
}

function codexPolicyControlsAvailable(): boolean {
  return !!codexExec || !!codexExecBridge?.supportsPermissionChoice();
}

function codexFullAccessAvailable(): boolean {
  return !!codexExec || !!codexExecBridge?.supportsFullAccess();
}

function setApprovalPolicy(body: unknown): boolean {
  const request = body as { agentId?: unknown; sessionId?: unknown; approvalChoice?: unknown } | null;
  const choice = request?.approvalChoice;
  if (typeof request?.agentId !== 'string') return false;
  const a = office.get(request.agentId);
  if (!a || a.kind !== 'main' || a.sessionId !== request.sessionId) return false;
  const held = heldAgent(a);
  if (a.provider === 'antigravity' && held?.agyMode && isAgyAcpMode(choice)) {
    held.agyMode.desired = choice;
  } else if (a.provider === 'codex' && held?.approval && codexPolicyControlsAvailable() &&
    (choice === null || isCodexPermissionChoice(choice)) &&
    ((choice !== null && choice !== CODEX_FULL_ACCESS) || codexFullAccessAvailable())) {
    held.approval.desired = choice;
  } else {
    return false;
  }
  office.markDirty();
  return true;
}

function approvalState(a: AgentInfo, observedAt: number | undefined) {
  if (a.kind !== 'main') return;
  const held = heldAgent(a);
  if (a.provider === 'antigravity' && held?.agyMode) {
    const { active, desired } = held.agyMode;
    return { permissionMode: active, approvalChoice: desired, approvalPending: active !== desired };
  }
  const state = a.provider === 'codex' ? held?.approval : undefined;
  if (!state) return;
  return managedApprovalSnapshot(state, observedAt, codexPolicyControlsAvailable(), codexFullAccessAvailable());
}

const messages = config.messages
  ? new MessageRegistry({
      office,
      demoAgent: (id) => office.demoAgent(id),
      demoDeliver: (id, text) => office.deliverDemoMessage(id, text),
      fresh: {
        available: (a) => {
          const held = heldAgent(a);
          if (!held) return false;
          return held.provider === 'codex'
            ? !!runCodex && (!codexExecBridge || codexExecBridge.available())
            : !!agyStart && (held.running || !!antigravity?.closedConversation(a.id, (pid) => headless.isOwnPid(pid) || !!agyPrompt?.isOwn(pid)));
        },
        busy: (a) => !!heldAgent(a)?.running ||
          (a.provider === 'codex' && a.status !== 'idle' && !!codex?.threadOf(a.id)?.locked),
        run: (a, text) => {
          const held = heldAgent(a)!;
          if (held.provider === 'codex') {
            return runManagedCodexTurn(runCodex!, { cwd: held.cwd, codexHome: held.home, text }, held.approval, () => office.markDirty());
          }
          return runManagedAgyTurn(
            (mode) => agyStart!({ cwd: held.cwd, prompt: text, mode: mode ?? 'default' }),
            held.agyMode,
            () => office.markDirty(),
          );
        },
        commit: (a, run, next) => {
          const held = heldAgent(a);
          if (!held || office.get(a.id)?.sessionId !== a.sessionId) throw new Error(tr('a conversa do agente mudou (/clear ou /resume) antes da entrega'));
          const provider = held.provider;
          if (provider === 'codex') codex!.replaceThread(a.account, a.id, a.sessionId, next);
          else antigravity!.replaceConversation(a.account, a.id, a.sessionId, next, held.cwd);
          headless.track(provider, next, held, run, 'message');
          headless.release(provider, a.sessionId);
          office.replaceSession(a.id, next, `${a.account}:${next}`);
        },
      },
      codex: {
        run: codexBin ? createCodexQueueRunner(codexBin) : undefined,
        homeOf: (account) => accounts.entriesOf('codex').find((e) => e.id === account)?.detected.configDir,
        exec: runCodex
          ? {
              target: (agentId) => {
                const a = office.get(agentId);
                const held = a && heldAgent(a);
                if (held?.provider !== 'codex') return undefined;
                if (held.running) return 'busy';
                if (codexExecBridge && !codexExecBridge.available()) return 'unavailable';
                return { thread: held.id, cwd: held.cwd, codexHome: held.home };
              },
              run: (job) => {
                const held = headless.get('codex', job.thread!)!;
                const run = runManagedCodexTurn(runCodex, job, held.approval, () => office.markDirty());
                return headless.track('codex', held.id, held, run, 'message');
              },
            }
          : undefined,
      },
      antigravity:
        agyPrompt && antigravity
          ? {
              // Turno numa conversa do Novo agente: o host a segura por mais um prazo de ociosidade depois dele.
              run: Object.assign(
                (job: AgyPromptJob) => {
                  const held = headless.get('antigravity', job.conversation);
                  const run = runManagedAgyTurn((mode) => agyPrompt({ ...job, mode }), held?.agyMode, () => office.markDirty());
                  void run.finished.finally(() => antigravity.finishTurn(job.conversation));
                  return held ? headless.track('antigravity', job.conversation, { cwd: held.cwd, home: held.home }, run, 'message') : run;
                },
                { isOwn: agyPrompt.isOwn },
              ),
              // Os `agy acp` do Novo agente também são do Habblaud (não contam como conversa aberta).
              target: (id) => antigravity.closedConversation(id, (pid) => agyPrompt.isOwn(pid) || headless.isOwnPid(pid)),
              busy: (id) => {
                const conv = office.get(id)?.sessionId;
                return !!conv && headless.busy('antigravity', conv);
              },
            }
          : undefined,
    })
  : undefined;
late.messages = messages;

// Terminal interativo (abrir/assumir sessões e encerrar agentes): opt-in com HABBLAUD_PTY=1, só com bind local, fora
// do Docker, com node-pty e o executável do claude no PATH.
const claudeBinSetting = process.env.HABBLAUD_CLAUDE_BIN?.trim();
const claudeBin = claudeBinFrom();
const ptyPrereqReason = (): string | undefined => {
  if (config.inDocker) return tr('indisponível no Docker (rode com npm start)');
  if (!config.terminal) return tr('mesma trava do terminal ({0})', [terminalOffReason(process.env, config.host, config.inDocker)]);
  if (!claudeBin) return claudeBinSetting ? tr('HABBLAUD_CLAUDE_BIN não encontrado no PATH ({0})', [claudeBinSetting]) : tr('executável "claude" não encontrado no PATH (defina HABBLAUD_CLAUDE_BIN)');
  if (!isExecutableFile(claudeBin)) return tr('o executável do Claude Code não roda: {0} (confira o HABBLAUD_CLAUDE_BIN)', [claudeBin]);
  return undefined;
};
let spawnPty: SpawnPty | null = null;
let ptyScreen: ScreenFactory | undefined;
let ptyOff: string | undefined;
let ptyAvailability: { available: boolean; reason?: string };
if (!ptyOptIn) {
  ptyOff = ptyFlag ? tr('desligado por HABBLAUD_PTY={0}', [ptyFlag]) : tr('desligado (ligue com HABBLAUD_PTY=1)');
  const unavail = ptyPrereqReason() ?? nodePtyProblem();
  ptyAvailability = unavail ? { available: false, reason: unavail } : { available: true };
} else {
  const prereq = ptyPrereqReason();
  if (prereq) {
    ptyOff = prereq;
    ptyAvailability = { available: false, reason: prereq };
  } else {
    const loaded = await loadPty();
    spawnPty = loaded.spawn;
    ptyOff = loaded.reason;
    ptyAvailability = spawnPty ? { available: true } : { available: false, reason: loaded.reason };
    if (spawnPty) {
      const screen = await loadHeadlessScreen();
      ptyScreen = screen.create ?? undefined;
      if (screen.reason) log.warn(tr('Terminal interativo sem a tela completa ({0}): ao reconectar, modos como a colagem entre colchetes podem se perder.', [screen.reason]));
    }
  }
}
const ptys = spawnPty
  ? new PtyManager({
      spawn: spawnPty,
      claudeBin: claudeBin ?? 'claude',
      accounts: () => accounts.entries().map((a) => ({ id: a.id, dir: a.dir, isDefault: isDefaultDir(a.dir, config.home) })),
      agent: (id) => {
        const a = office.get(id);
        return a && { id: a.id, kind: a.kind, account: a.account, sessionId: a.sessionId, cwd: office.roomPath(a.roomId) };
      },
      onChange: () => office.markDirty(),
      createScreen: ptyScreen,
    })
  : undefined;
late.ptys = ptys;
late.ptyOff = ptyOff;

if (config.demo) office.setDemo(true);
// As fontes síncronas (a do Claude Code) terminam o boot aqui, antes de o hub começar a transmitir.
void agents.start();
agyUsage?.start();
accounts.start();
hub.start();
if (timeline) {
  timeline.start();
  timeline.ingest(hub.current());
}
permissions?.start();
messages?.start();
stats.start();
updates.start();
worldUplink?.start();
if (modService) {
  void modService.autoUpdateOnBoot().catch((err) => log.warn(tr('Falha ao conferir atualização dos plugins: {0}', [errMsg(err)])));
}
const ticker = setInterval(() => {
  try {
    office.tick();
    publishSpawnNotices();
  } catch (err) {
    log.warnOnce(`tick:${errMsg(err)}`, tr('Falha no relógio do escritório: {0}', [errMsg(err)]));
  }
}, 250);

const api = createApiHandler({
  renameRoom: (id, name) => {
    const path = office.roomPath(id);
    if (!path) return undefined;
    roomAliases.set(path, name);
    office.refreshRoomNames();
    return office.roomName(id);
  },
  office,
  hub,
  accounts,
  sources: () => agents.sources(),
  version: config.version,
  inDocker: config.inDocker,
  terminal: config.terminal,
  terminals,
  sessions: history,
  timeline: createTimelineHandler({ dir: timelineDir, recording: !!timeline }),
  permissions: permissions ? createPermissionRoutes(permissions) : undefined,
  messages: messages ? createMessageRoutes(messages) : undefined,
  pty: ptys ? createPtyRoutes(ptys) : undefined,
  ptyAvailability,
  spawn,
  codexExecBridge,
  setApprovalPolicy,
  attachments,
  dictation,
  deliveries,
  files: deliveryFiles,
  spawnFolders: async () => {
    const snap = hub.current();
    const last = new Map<string, number>();
    for (const a of snap.agents) last.set(a.roomId, Math.max(last.get(a.roomId) ?? 0, a.lastEventAt ?? 0));
    const rooms = snap.rooms.filter((r) => !isDemoId(r.id)).map((r) => ({ path: r.path, lastAt: last.get(r.id) ?? 0 }));
    return recentFolders(history ? await history.list().catch(() => []) : [], rooms);
  },
  codexLive,
  antigravityLive: antigravity,
  stats,
  updates,
  remote: config.remote ? { is: isRemoteRequest, allows: (f) => config.remote!.allow.has(f) } : undefined,
  fullView,
  world: world ? createWorldRoutes(world, worldViewer, worldSocial) : undefined,
  modInstall: modService ? createModRoutes(modService) : undefined,
  serverSettings: () => serverSettingsView(config, process.env, serverSettings.holdMin),
  setHoldMin: (value) => {
    serverSettings.setHoldMin(value);
    headless.setHoldMs((serverSettings.holdMin ?? config.holdMin) * 60_000);
    hub.serverSettingsChanged();
    for (const source of [codex, antigravity]) {
      try {
        source?.poll();
      } catch (err) {
        log.warn(tr('Falha ao atualizar as conversas do Novo agente ({0}).', [errMsg(err)]));
      }
    }
  },
});

const server = http.createServer();
let closeVite: (() => Promise<void>) | undefined;

function parseUrl(req: http.IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

/** Quem atende o que não é /api: o Vite (dev) ou os arquivos de dist/client (produção). */
let fallback: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void;
if (config.dev) {
  // Import dinâmico: o bundle de produção nunca carrega o Vite.
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: join(config.rootDir, 'vite.config.ts'),
    server: { middlewareMode: true, ws: { server } },
    appType: 'spa',
  });
  closeVite = () => vite.close();
  fallback = (req, res) => vite.middlewares(req, res);
} else {
  const serveStatic = createStaticHandler(join(config.rootDir, 'dist', 'client'));
  fallback = (req, res, url) => serveStatic(req, res, url.pathname);
}

// Host/Origin/Content-Type: barra DNS rebinding e CSRF antes de qualquer rota (inclusive o Vite).
const guard = createRequestGuard({ allowedHosts: config.allowedHosts, looseLoopbackOrigin: config.dev });

server.on('request', (req, res) => {
  const url = parseUrl(req);
  try {
    if (guard(req, res)) return;
    if (!api(req, res, url)) fallback(req, res, url);
  } catch (err) {
    log.warn(tr('Erro ao responder {0} {1}: {2}', [req.method, url.pathname, errMsg(err)]));
    if (!res.headersSent) sendJson(res, 500, { error: tr('erro interno') });
    else res.destroy();
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') log.error(tr('A porta {0} já está em uso (defina HABBLAUD_PORT para usar outra).', [config.port]));
  else log.error(tr('Erro no servidor HTTP: {0}', [errMsg(err)]));
  process.exit(1);
});

/**
 * Porta remota (celular na rede local): o mesmo app, mas toda requisição passa pelo login (http/remote.ts) antes da
 * API. A porta principal segue só local; quem separa as duas é a porta em que a conexão chegou.
 */
let remoteListener: RemoteListener | undefined;
if (config.remote) {
  const remote = config.remote;
  const gate = createRemoteGate({
    config: remote,
    sessions: new RemoteSessions(loadSecret(join(config.dataDir, 'remote-secret')), remote, Date.now, join(config.dataDir, 'remote-revoked.json')),
    secure: !!remote.tls,
    caFile: remote.tls?.caFile,
  });
  // No dev, o Vite (código-fonte) só vale na porta remota com HABBLAUD_DEV_EXPOSE; sem ela, só o build de produção.
  const remoteFallback = createRemoteFallback({
    dev: config.dev,
    devExpose: config.devExpose,
    local: fallback,
    distDir: join(config.rootDir, 'dist', 'client'),
  });
  if (config.dev && !config.devExpose) {
    log.info(tr('   Acesso remoto (dev): a porta remota serve só o build de produção (dist/client), sem o Vite; HABBLAUD_DEV_EXPOSE=1 libera.'));
  }
  remoteListener = startRemoteListener(
    remote,
    (req, res) => {
      const url = parseUrl(req);
      try {
        if (guard(req, res)) return;
        if (gate(req, res, url)) return;
        if (!api(req, res, url)) remoteFallback(req, res, url);
      } catch (err) {
        log.warn(tr('Erro ao responder (remoto) {0} {1}: {2}', [req.method, url.pathname, errMsg(err)]));
        if (!res.headersSent) sendJson(res, 500, { error: tr('erro interno') });
        else res.destroy();
      }
    },
    log,
    config.allowedHosts,
  );
  remoteListener.server.once('listening', () => {
    const allow = [...remote.allow].join(', ') || tr('só ver');
    const where = config.inDocker ? tr('publicada pelo HABBLAUD_REMOTE_BIND') : remote.host;
    const scheme = remote.tls ? 'HTTPS' : tr('HTTP SEM criptografia (HABBLAUD_REMOTE_INSECURE_HTTP)');
    log.info(tr('   Acesso remoto: ligado na porta {0} ({1}), {2}, com login; libera: {3}.', [remote.port, where, scheme, allow]));
    if (remote.allow.has('spawn') && !spawn) log.warn(tr('   Acesso remoto: "spawn" liberado, mas o Novo agente está desligado (ligue com HABBLAUD_PTY=1).'));
  });
} else if (config.remoteWarning) {
  log.warn(`   ${config.remoteWarning}.`);
}
if (config.devWarning) log.warn(`   ${config.devWarning}.`);

server.listen(config.port, config.host, () => {
  const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  log.info(tr('🏢 Habblaud {0}{1}{2} em http://{3}:{4}', [config.version, config.dev ? ' (dev)' : '', config.inDocker ? ' (docker)' : '', host, config.port]));
  const list = accounts.entries();
  if (!list.length) log.warn(tr('Nenhuma pasta do Claude Code encontrada (defina HABBLAUD_CLAUDE_DIRS).'));
  for (const dir of codexDirsRefused(process.env, config.home)) {
    log.warn(tr('{0} é uma pasta do Codex, não do Claude Code: fica fora das contas do Claude Code.', [dir]));
  }
  for (const a of list) {
    const src = agents.sources().find((s) => s.label === a.id);
    const usage = accounts.usageView(a.id).status;
    log.info(tr('   Conta {0} ({1}): {2} sessão(ões) aberta(s) · uso: {3} · {4}', [a.detected.short, a.id, src?.sessions ?? 0, usage, a.dir]));
  }
  if (codex) {
    const codexAccounts = codex.accountEntries();
    const open = codex.sources().reduce((n, s) => n + s.sessions, 0);
    log.info(tr('   Codex: {0} conta(s), {1} sessão(ões) aberta(s).', [codexAccounts.length, open]));
    for (const a of codexAccounts) {
      log.info(tr('   Conta {0} do Codex ({1}): uso: {2} · {3}', [a.detected.short, a.id, accounts.usageView(a.id).status, a.detected.configDir]));
    }
  } else {
    log.info(tr('   Codex: {0}.', [config.codex ? tr('nenhuma pasta do Codex encontrada (defina HABBLAUD_CODEX_DIRS)') : tr('desligado (HABBLAUD_CODEX=0)')]));
  }
  if (antigravity) {
    const agyAccounts = accounts.entriesOf('antigravity');
    const open = antigravity.sources().reduce((n, s) => n + s.sessions, 0);
    log.info(tr('   Antigravity: {0} conta(s), {1} sessão(ões) aberta(s).', [agyAccounts.length, open]));
    for (const a of agyAccounts) {
      log.info(tr('   Conta {0} do Antigravity ({1}): {2}', [a.detected.short, a.id, a.detected.configDir]));
    }
    log.info(
      agyUsage
        ? tr('   Uso do Antigravity: lido do /usage do agy a cada {0} min ({1}).', [Math.round(agyPollS / 60), agyBin!])
        : agyBin
          ? tr('   Uso do Antigravity: leitura do /usage desligada (HABBLAUD_AGY_USAGE_POLL=0); só pelo statusline.')
          : tr('   Uso do Antigravity: agy não encontrado (agy no PATH ou HABBLAUD_AGY_BIN); só pelo statusline.'),
    );
    if (config.messages) {
      log.info(
        agyPrompt
          ? tr('   Mensagens ao Antigravity: pelo agy acp, só para conversas fechadas ({0}).', [agyBin!])
          : agyMessagesOff
            ? tr('   Mensagens ao Antigravity: desligadas (HABBLAUD_ANTIGRAVITY_MENSAGENS={0}).', [agyMessagesFlag!])
            : tr('   Mensagens ao Antigravity: indisponíveis (agy não encontrado ou Habblaud no Docker).'),
      );
    }
  } else {
    log.info(tr('   Antigravity: {0}.', [config.antigravity ? tr('nenhuma pasta do Antigravity encontrada (defina HABBLAUD_ANTIGRAVITY_DIRS)') : tr('desligado (HABBLAUD_ANTIGRAVITY=0)')]));
  }
  if (office.isDemo()) log.info(tr('   Modo demonstração ligado (agentes simulados misturados aos reais).'));
  if (config.terminal) log.info(tr('   Terminal: ligado (acesso só local).'));
  else log.info(tr('   Terminal: desligado ({0}).', [terminalOffReason(process.env, config.host, config.inDocker)]));
  log.info(ptys ? tr('   Terminal interativo: ligado ({0}).', [claudeBin]) : tr('   Terminal interativo: {0}.', [ptyOff ?? tr('desligado')]));
  log.info(
    !spawn
      ? tr('   Novo agente: desligado ({0}).', [!ptyOptIn ? tr('ligue com HABBLAUD_PTY=1') : tr('mesma trava das mensagens')])
      : config.inDocker
        ? tr('   Novo agente: ligado, pelo auxiliar do host (deixe npm run codex:bridge rodando no computador).')
        : spawnBin
          ? tr('   Novo agente: ligado ({0} --bg; pasta ainda não confiável abre no app do Claude).', [spawnBin])
          : tr('   Novo agente: ligado, só pelo app do Claude (claude não encontrado no PATH).'),
  );
  if (codexExec && codexBin) log.info(tr('   Novo agente do Codex: ligado ({0} app-server).', [codexBin]));
  if (agyLauncher) log.info(tr('   Novo agente do Antigravity: ligado ({0} acp; aprovações e mensagens pelo escritório).', [agyBin!]));
  log.info(timeline ? tr('   Linha do tempo (timelapse): gravando em {0}.', [timelineDir]) : tr('   Linha do tempo (timelapse): gravação desligada (HABBLAUD_TIMELINE).'));
  log.info(tr('   Responder pelo escritório: {0}.', [config.terminal ? tr('ligado (precisa do mod: npm run mod:install; ou do hook antigo: npm run hooks:install)') : tr('desligado (mesma trava do terminal)')]));
  log.info(
    config.messages
      ? tr('   Mensagens pelo escritório: ligadas (precisa do plugin habblaud-mensagens: npm run mod:install).')
      : tr('   Mensagens pelo escritório: desligadas ({0}).', [messagesOffReason(process.env, config.host, config.inDocker)]),
  );
  if (config.messages) {
    log.info(
      codexBin
        ? tr('   Mensagens ao Codex: pelo codex queue ({0}).', [codexBin])
        : config.inDocker
          ? tr('   Mensagens ao Codex: pelo auxiliar do host (deixe npm run codex:bridge rodando no Mac).')
          : tr('   Mensagens ao Codex: sem o binário do Codex (codex no PATH ou HABBLAUD_CODEX_BIN); o auxiliar npm run codex:bridge também serve.'),
    );
  }
  if (config.world.warning) log.warn(`   ${config.world.warning}.`);
  log.info(
    !world
      ? tr('   Habblaud World: escondido (HABBLAUD_WORLD=0).')
      : !config.world.url
        ? tr('   Habblaud World: desligado (HABBLAUD_WORLD_URL recusada).')
        : tr('   Habblaud World: {0}, conta neste computador: {1}{2}.', [
            config.world.defaultUrl ? tr('{0} (padrão)', [config.world.url]) : config.world.url,
            world.state(),
            config.terminal ? '' : tr(' (só leitura: a trava do terminal está desligada)'),
          ]),
  );
  log.info(
    updates.enabled
      ? tr('   Versão nova: verificando as releases de github.com/{0} a cada 6 h.', [config.repo])
      : tr('   Versão nova: verificação desligada ({0}).', [config.repo ? 'HABBLAUD_UPDATE_CHECK' : tr('package.json sem repositório no GitHub')]),
  );
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(tr('Encerrando ({0})…', [signal]));
  clearInterval(ticker);
  stats.stop();
  agents.stop();
  agyUsage?.stop();
  accounts.stop();
  hub.stop();
  terminals?.stop();
  timeline?.stop();
  permissions?.stop();
  messages?.stop();
  ptys?.stopAll();
  updates.stop();
  worldViewer?.stop();
  const lastUplinkWrite = worldUplink?.stop();
  world?.stop();
  names.flush();
  void closeVite?.();
  remoteListener?.close();
  server.close(() => void Promise.resolve(lastUplinkWrite).then(() => process.exit(0)));
  setTimeout(() => process.exit(0), 1_500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
