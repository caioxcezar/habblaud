// Novo agente do Codex: binário de teste que fala o protocolo local do app-server.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { tempDir } from '../test/fixtures';
import { approvalPrompt, createCodexExecRunner, createCodexLauncher, patchOf, runManagedCodexTurn, type CodexApprovalHandler, type CodexApprovalPrompt, type CodexExecJob } from './codex';
import { HeadlessHost, HOLD_MS, type ManagedApproval } from './headless';
import type { HeadlessOutcome, HeadlessRun } from './headless-run';

setQuiet(true);

const FAKE_RUNS = process.platform !== 'win32';
const NEW = '01a233b3-1efe-7493-b0c9-111c0c0cd18b';
const OLD = '019f0000-0000-7000-8000-000000000001';

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = (data) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(data) + '\\n');
log({ args, cwd: process.cwd(), home: process.env.CODEX_HOME });
if (args[0] === 'queue') process.exit(0);
const read = require('node:readline').createInterface({ input: process.stdin });
const out = (data) => process.stdout.write(JSON.stringify(data) + '\\n');
let thread;
let approvals = new Set([11, 12, 13, 14, 15]);
read.on('line', (line) => {
  const r = JSON.parse(line);
  log(r);
  if (r.method === 'initialize') {
    if (!process.env.MUTE) out({ id: r.id, result: {} });
  } else if (r.method === 'thread/start' || r.method === 'thread/resume') {
    thread = r.params.threadId ?? '${NEW}';
    if (process.env.RESUME_ERROR && r.method === 'thread/resume') {
      out({ id: r.id, error: { code: -32600, message: process.env.RESUME_ERROR } });
      return;
    }
    const sandboxOverride = r.params.ephemeral ? process.env.BASELINE_SANDBOX : process.env.RESUMED_SANDBOX;
    const sandbox = sandboxOverride ? JSON.parse(sandboxOverride)
      : { type: process.env.EFFECTIVE_SANDBOX || (r.params.sandbox ? 'dangerFullAccess' : 'readOnly') };
    out({ id: r.id, result: { thread: { id: thread }, approvalsReviewer: process.env.REVIEWER || 'user',
      approvalPolicy: process.env.EFFECTIVE_POLICY || r.params.approvalPolicy, sandbox } });
  } else if (r.method === 'turn/start') {
    const text = r.params.input[0].text;
    out({ id: r.id, result: { turn: { id: 'turn-1' } } });
    if (text === 'limite') {
      complete('failed', { message: 'You have hit your usage limit.' });
    } else if (text === 'reconecta') {
      out({ method: 'error', params: { threadId: thread, willRetry: true } });
      complete('completed');
    } else if (text === 'aprovação') {
      out({ id: 11, method: 'item/commandExecution/requestApproval', params: { threadId: thread } });
      out({ id: 12, method: 'item/fileChange/requestApproval', params: { threadId: thread } });
      out({ id: 13, method: 'item/permissions/requestApproval', params: { threadId: thread } });
      out({ id: 14, method: 'mcpServer/elicitation/request', params: { threadId: thread } });
      out({ id: 15, method: 'newTool/requestApproval', params: { threadId: thread } });
    } else if (text === 'pede') {
      approvals = new Set([11, 12, 13, 14]);
      out({ method: 'item/started', params: { threadId: thread, item: { type: 'fileChange', id: 'item-2', changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '-a\\n+b' }] } } });
      out({ id: 11, method: 'item/commandExecution/requestApproval', params: { threadId: thread, itemId: 'item-1', command: 'npm publish', reason: 'publicar o pacote' } });
      out({ id: 12, method: 'item/fileChange/requestApproval', params: { threadId: thread, itemId: 'item-2' } });
      out({ id: 13, method: 'item/permissions/requestApproval', params: { threadId: thread, itemId: 'item-3', cwd: '/p', permissions: { network: { enabled: true } } } });
      out({ id: 14, method: 'mcpServer/elicitation/request', params: { threadId: thread, serverName: 'x' } });
    } else if (text === 'pede e trava') {
      out({ id: 11, method: 'item/commandExecution/requestApproval', params: { threadId: thread, itemId: 'item-1', command: 'npm publish' } });
    } else if (text !== 'lento') {
      complete('completed');
    }
  } else if (approvals.delete(r.id) && !approvals.size) {
    complete('completed');
  }
});
function complete(status, error) {
  out({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'turn-1', status, error } } });
}
`;

let tmp: ReturnType<typeof tempDir>;
let bin: string;
let log: string;
beforeEach(() => {
  tmp = tempDir();
  mkdirSync(join(tmp.dir, '.git'));
  bin = join(tmp.dir, 'codex');
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  log = join(tmp.dir, 'chamadas.log');
});
afterEach(() => tmp.cleanup());

const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
const runner = (opts: { startTimeoutMs?: number; timeoutMs?: number; env?: NodeJS.ProcessEnv; requestApproval?: CodexApprovalHandler } = {}) =>
  createCodexExecRunner(bin, { ...opts, env: { PATH: process.env.PATH, FAKE_CODEX_LOG: log, ...opts.env } });
const job = (over: Partial<CodexExecJob> = {}): CodexExecJob => ({ codexHome: join(tmp.dir, 'home'), cwd: tmp.dir, text: 'faça X', ...over });

describe('app-server do Codex (binário de teste)', () => {
  it.runIf(FAKE_RUNS)('começa na pasta e na conta pedidas; texto vai no JSON, sem opções do CLI', async () => {
    const text = '--dangerously-bypass-approvals-and-sandbox';
    const r = runner()(job({ text }));
    expect(await r.started).toEqual({ ok: true, id: NEW });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls()).toEqual([
      { args: ['app-server', '--listen', 'stdio://'], cwd: tmp.dir, home: join(tmp.dir, 'home') },
      { id: 1, method: 'initialize', params: expect.any(Object) },
      { method: 'initialized' },
      { id: 2, method: 'thread/start', params: { approvalsReviewer: 'user', cwd: tmp.dir, threadSource: 'habblaud' } },
      { id: 3, method: 'turn/start', params: { approvalsReviewer: 'user', threadId: NEW, input: [{ type: 'text', text, text_elements: [] }] } },
    ]);
  });

  it.runIf(FAKE_RUNS)('confirma a política antes do primeiro turno e ao retomar, sem alterar o sandbox', async () => {
    for (const thread of [undefined, OLD]) {
      const r = runner()(job({ thread, approvalPolicy: 'on-request' }));
      expect(await r.started).toEqual({ ok: true, id: thread ?? NEW, approvalPolicy: 'on-request' });
      expect(await r.finished).toEqual({ ok: true, denied: [] });
    }
    const requests = calls().filter((c) => c.id === 2);
    expect(requests.map((c) => c.method)).toEqual(['thread/start', 'thread/resume']);
    for (const c of requests) {
      expect(c.params).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'user' });
      expect(c.params).not.toHaveProperty('sandbox');
    }
  });

  it.runIf(FAKE_RUNS)('confirma acesso total antes de enviar o prompt de uma conversa nova ou retomada', async () => {
    for (const thread of [undefined, OLD]) {
      const r = runner()(job({ thread, fullAccess: true }));
      expect(await r.started).toEqual({ ok: true, id: thread ?? NEW, approvalPolicy: 'full-access' });
      expect(await r.finished).toEqual({ ok: true, denied: [] });
    }
    const requests = calls().filter((request) => request.id === 2);
    expect(requests.map((request) => request.method)).toEqual(['thread/start', 'thread/resume']);
    for (const request of requests) {
      expect(request.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    }
  });

  it.runIf(FAKE_RUNS).each([{ EFFECTIVE_POLICY: 'on-request' }, { EFFECTIVE_SANDBOX: 'readOnly' }])(
    'não envia o prompt quando o Codex não confirma o acesso total (%j)',
    async (env) => {
      const r = runner({ env })(job({ fullAccess: true }));
      expect(await r.started).toMatchObject({ ok: false });
      expect(await r.finished).toMatchObject({ ok: false });
      expect(calls().map((request) => request.method)).not.toContain('turn/start');
    },
  );

  it.runIf(FAKE_RUNS)('usa a política efetiva informada pelo provedor quando a escolha está vazia', async () => {
    const r = runner({ env: { EFFECTIVE_POLICY: 'untrusted' } })(job());
    expect(await r.started).toEqual({ ok: true, id: NEW, approvalPolicy: 'untrusted' });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls().find((c) => c.id === 2)?.params).not.toHaveProperty('approvalPolicy');
  });

  it.runIf(FAKE_RUNS)('a mudança durante o turno fica pendente e o próximo turno usa a escolha', async () => {
    const state: ManagedApproval = { applied: 'untrusted', desired: 'untrusted' };
    const inFlight = runManagedCodexTurn(runner(), job({ thread: OLD }), state, () => {});
    state.desired = 'on-request';
    expect(await inFlight.started).toMatchObject({ ok: true, approvalPolicy: 'untrusted' });
    expect(await inFlight.finished).toMatchObject({ ok: true });
    expect(state).toEqual({ applied: 'untrusted', desired: 'on-request', effective: { policy: 'untrusted', turnRequestedAt: expect.any(Number) } });

    const next = runManagedCodexTurn(runner(), job({ thread: OLD }), state, () => {});
    expect(await next.started).toMatchObject({ ok: true, approvalPolicy: 'on-request' });
    expect(await next.finished).toMatchObject({ ok: true });
    expect(state).toEqual({ applied: 'on-request', desired: 'on-request', effective: { policy: 'on-request', turnRequestedAt: expect.any(Number) } });
  });

  it.runIf(FAKE_RUNS)('ao sair do acesso total retoma sem sobrescrever o sandbox da conta', async () => {
    const state: ManagedApproval = { applied: 'full-access', desired: 'full-access' };
    const inFlight = runManagedCodexTurn(runner(), job({ thread: OLD }), state, () => {});
    state.desired = null;
    expect(await inFlight.started).toMatchObject({ ok: true, approvalPolicy: 'full-access' });
    await inFlight.finished;
    expect(state.applied).toBe('full-access');

    const restore = runManagedCodexTurn(runner({ env: { EFFECTIVE_POLICY: 'on-request' } }), job({ thread: OLD }), state, () => {});
    expect(await restore.started).toMatchObject({ ok: true, approvalPolicy: 'on-request' });
    await restore.finished;
    expect(state.applied).toBeNull();
    const resumes = calls().filter((request) => request.method === 'thread/resume');
    expect(resumes[0].params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(resumes[1].params).not.toHaveProperty('sandbox');
    expect(resumes[1].params).toHaveProperty('approvalPolicy', 'on-request');
    expect(calls().find((request) => request.id === 4)?.params).toMatchObject({ ephemeral: true });
  });

  it.runIf(FAKE_RUNS).each([{ networkAccess: true }, { writableRoots: ['/extra'] }])(
    'bloqueia o prompt se a retomada alterar as restrições do mesmo tipo de sandbox (%j)',
    async (changed) => {
      const baseline = { type: 'workspaceWrite', networkAccess: false, writableRoots: [] };
      const state: ManagedApproval = { applied: 'full-access', desired: null };
      const run = runManagedCodexTurn(runner({ env: {
        EFFECTIVE_POLICY: 'on-request',
        BASELINE_SANDBOX: JSON.stringify(baseline),
        RESUMED_SANDBOX: JSON.stringify({ ...baseline, ...changed }),
      } }), job({ thread: OLD }), state, () => {});
      expect(await run.started).toEqual({ ok: false, error: 'o Codex não confirmou as permissões configuradas para a conta' });
      expect(await run.finished).toMatchObject({ ok: false });
      expect(state.applied).toBe('full-access');
      expect(calls().map((request) => request.method).filter(Boolean)).toEqual(['initialize', 'initialized', 'thread/start', 'thread/resume']);
    },
  );

  it.runIf(FAKE_RUNS)('se a política for recusada, a instrução não chega ao turno nem à fila', async () => {
    const refused = runner({ env: { EFFECTIVE_POLICY: 'on-request' } })(job({ approvalPolicy: 'never' }));
    expect(await refused.started).toMatchObject({ ok: false, error: expect.stringContaining('política de aprovação') });
    await refused.finished;
    const locked = runner({ env: { RESUME_ERROR: `thread ${OLD} already has an active writer` } })(
      job({ thread: OLD, approvalPolicy: 'on-request' }),
    );
    expect(await locked.started).toMatchObject({ ok: false });
    await locked.finished;
    expect(calls()).not.toContainEqual(expect.objectContaining({ method: 'turn/start' }));
    expect(calls()).not.toContainEqual(expect.objectContaining({ args: expect.arrayContaining(['queue']) }));
  });

  it.runIf(FAKE_RUNS)('retoma o mesmo thread; falha do turno (limite de uso) conta no fim', async () => {
    const r = runner()(job({ thread: OLD, text: 'limite' }));
    expect(await r.started).toEqual({ ok: true, id: OLD });
    expect(await r.finished).toEqual({ ok: false, error: 'You have hit your usage limit.', denied: [] });
    expect(calls()).toContainEqual({
      id: 2, method: 'thread/resume', params: { threadId: OLD, cwd: tmp.dir, excludeTurns: true, approvalsReviewer: 'user' },
    });
    expect(calls()).not.toContainEqual(expect.objectContaining({ args: expect.arrayContaining(['queue']) }));
  });

  it.runIf(FAKE_RUNS)('só enfileira quando a retomada do mesmo thread é recusada por um escritor ativo', async () => {
    const r = runner({ env: { RESUME_ERROR: `thread ${OLD} already has an active writer` } })(job({ thread: OLD, text: '-segunda instrução' }));
    expect(await r.started).toEqual({ ok: true, id: OLD });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(calls().filter((c) => c.args?.[0] === 'queue')).toEqual([
      { args: ['queue', `--thread=${OLD}`, '--message=-segunda instrução'], cwd: process.cwd(), home: join(tmp.dir, 'home') },
    ]);
    expect(calls()).not.toContainEqual(expect.objectContaining({ method: 'turn/start' }));
  });

  it.runIf(FAKE_RUNS)('mantém a falha quando o app-server recusa a retomada por outro motivo', async () => {
    const error = 'thread not found';
    const r = runner({ env: { RESUME_ERROR: error } })(job({ thread: OLD }));
    expect(await r.started).toEqual({ ok: false, error });
    expect(await r.finished).toEqual({ ok: false, error, denied: [] });
    expect(calls()).not.toContainEqual(expect.objectContaining({ args: expect.arrayContaining(['queue']) }));
  });

  it.runIf(FAKE_RUNS)('erro transitório seguido de turno concluído conta como sucesso', async () => {
    const r = runner()(job({ text: 'reconecta' }));
    expect(await r.finished).toEqual({ ok: true, denied: [] });
  });

  it.runIf(FAKE_RUNS)('recusa aprovações, devolve permissões vazias e rejeita pedidos desconhecidos', async () => {
    const r = runner()(job({ text: 'aprovação' }));
    expect(await r.finished).toEqual({ ok: true, denied: ['Comando', 'Alteração de arquivos', 'Permissões', 'Ferramenta MCP'] });
    expect(calls().slice(-5)).toEqual([
      { id: 11, result: { decision: 'decline' } },
      { id: 12, result: { decision: 'decline' } },
      { id: 13, result: { permissions: {}, scope: 'turn' } },
      { id: 14, result: { action: 'decline' } },
      { id: 15, error: { code: -32601, message: 'método não permitido' } },
    ]);
  });

  it.runIf(FAKE_RUNS)('com o escritório: comando, arquivos e permissões esperam a decisão; o formulário MCP é recusado', async () => {
    const asked: CodexApprovalPrompt[] = [];
    const requestApproval: CodexApprovalHandler = async (req) => {
      asked.push(req);
      if (req.tool === 'Bash') return { decision: 'allow', forSession: true };
      if (req.tool === 'apply_patch') return { decision: 'allow' };
      return { decision: 'deny' };
    };
    const r = runner({ requestApproval })(job({ text: 'pede' }));
    const done = await r.finished;
    expect(done.ok).toBe(true);
    expect([...done.denied].sort()).toEqual(['Ferramenta MCP', 'Permissões']);
    expect(asked).toEqual([
      { thread: NEW, codexHome: join(tmp.dir, 'home'), cwd: tmp.dir, tool: 'Bash', input: { command: 'npm publish', description: 'publicar o pacote' } },
      { thread: NEW, codexHome: join(tmp.dir, 'home'), cwd: tmp.dir, tool: 'apply_patch', input: { command: '*** Begin Patch\n*** Update File: src/a.ts\n-a\n+b\n*** End Patch' } },
      { thread: NEW, codexHome: join(tmp.dir, 'home'), cwd: tmp.dir, tool: 'request_permissions', input: { permissions: { network: { enabled: true } } } },
    ]);
    const replies = calls().filter((c) => [11, 12, 13, 14].includes(c.id) && !c.method);
    expect(replies).toEqual(expect.arrayContaining([
      { id: 11, result: { decision: 'acceptForSession' } },
      { id: 12, result: { decision: 'accept' } },
      { id: 13, result: { permissions: {}, scope: 'turn' } },
      { id: 14, result: { action: 'decline' } },
    ]));
    expect(replies).toHaveLength(4);
  });

  it.runIf(FAKE_RUNS)('com o escritório: aprovar permissões devolve as pedidas; recusa ou falha da ponte recusa com ⛔', async () => {
    const allow = runner({ requestApproval: async (req) => (req.tool === 'request_permissions' ? { decision: 'allow', forSession: true } : { decision: 'deny' }) })(job({ text: 'pede' }));
    const allowed = await allow.finished;
    expect(allowed.ok).toBe(true);
    expect([...allowed.denied].sort()).toEqual(['Alteração de arquivos', 'Comando', 'Ferramenta MCP']);
    expect(calls()).toContainEqual({ id: 13, result: { permissions: { network: { enabled: true } }, scope: 'session' } });

    const broken = runner({ requestApproval: () => Promise.reject(new Error('falhou')) })(job({ text: 'pede' }));
    expect([...(await broken.finished).denied].sort()).toEqual(['Alteração de arquivos', 'Comando', 'Ferramenta MCP', 'Permissões']);
  });

  it.runIf(FAKE_RUNS)('turno que acaba com o pedido aberto descarta o pedido sem responder', async () => {
    let signal: AbortSignal | undefined;
    const r = runner({ timeoutMs: 600, requestApproval: (_req, s) => { signal = s; return new Promise(() => {}); } })(job({ text: 'pede e trava' }));
    expect(await r.finished).toMatchObject({ ok: false, error: 'o codex não terminou o turno em 0 min' });
    expect(signal?.aborted).toBe(true);
    expect(calls()).not.toContainEqual(expect.objectContaining({ id: 11, result: expect.anything() }));
  });

  it.runIf(FAKE_RUNS)('não abre um turno se o servidor não desativar a revisão automática', async () => {
    const r = runner({ env: { REVIEWER: 'auto_review' } })(job({ thread: OLD, text: 'aprovação' }));
    expect(await r.started).toEqual({ ok: false, error: 'o Codex não confirmou que as aprovações serão encaminhadas ao Habblaud' });
    expect((await r.finished).ok).toBe(false);
    expect(calls()).not.toContainEqual(expect.objectContaining({ method: 'turn/start' }));
  });

  it.runIf(FAKE_RUNS)('prazos: sem início a tempo, e turno longo demais', async () => {
    const mute = runner({ startTimeoutMs: 300, env: { MUTE: '1' } })(job());
    expect(await mute.started).toEqual({ ok: false, error: 'o codex não começou a conversa em 0 s' });
    const slow = runner({ timeoutMs: 600 })(job({ text: 'lento' }));
    expect(await slow.started).toEqual({ ok: true, id: NEW });
    expect(await slow.finished).toEqual({ ok: false, error: 'o codex não terminou o turno em 0 min', denied: [] });
  });

  it('valida id, pasta da conta, pedido e repositório antes de rodar', async () => {
    expect(await runner()(job({ thread: 'invalid' })).started).toEqual({ ok: false, error: 'id de thread do Codex inválido' });
    expect(await runner()(job({ codexHome: 'relativa' })).started).toEqual({ ok: false, error: 'pasta da conta do Codex inválida' });
    expect(await runner()(job({ text: '  ' })).started).toEqual({ ok: false, error: 'o Codex precisa de um pedido' });
    const outside = tempDir();
    try {
      expect(await runner()(job({ cwd: outside.dir })).started).toEqual({ ok: false, error: 'escolha uma pasta dentro de um repositório Git para o Codex' });
    } finally {
      outside.cleanup();
    }
    const missing = createCodexExecRunner(join(tmp.dir, 'nao-existe'))(job());
    expect(await missing.started).toEqual({ ok: false, error: `não consegui rodar o codex (${join(tmp.dir, 'nao-existe')})` });
    expect(calls()).toEqual([]);
  });
});

describe('pedidos de aprovação do app-server no formato do hook', () => {
  const none = new Map<string, unknown>();
  it('comando, acesso à rede, patch, pasta inteira e permissões; o resto fica de fora', () => {
    expect(approvalPrompt('item/commandExecution/requestApproval', { command: 'ls' }, none)).toEqual({ tool: 'Bash', input: { command: 'ls' } });
    expect(approvalPrompt('item/commandExecution/requestApproval', { command: 'curl x', networkApprovalContext: { host: 'example.com', protocol: 'https' } }, none))
      .toEqual({ tool: 'Bash', input: { command: 'curl x', description: 'network-access example.com' } });
    const changes = new Map<string, unknown>([['i', [{ path: 'novo.ts', kind: { type: 'add' }, diff: '+x\n' }, { path: 'velho.ts', kind: { type: 'delete' }, diff: '' }]]]);
    expect(approvalPrompt('item/fileChange/requestApproval', { itemId: 'i' }, changes))
      .toEqual({ tool: 'apply_patch', input: { command: '*** Begin Patch\n*** Add File: novo.ts\n+x\n*** Delete File: velho.ts\n*** End Patch' } });
    expect(approvalPrompt('item/fileChange/requestApproval', { itemId: 'desconhecido' }, changes)).toEqual({ tool: 'apply_patch', input: { command: '' } });
    expect(approvalPrompt('item/fileChange/requestApproval', { itemId: 'i', grantRoot: '/p', reason: 'gerar build' }, changes))
      .toEqual({ tool: 'request_permissions', input: { reason: 'gerar build', permissions: { fileSystem: { write: ['/p'] } } } });
    expect(approvalPrompt('mcpServer/elicitation/request', {}, none)).toBeUndefined();
    expect(approvalPrompt('newTool/requestApproval', {}, none)).toBeUndefined();
    expect(patchOf('x')).toBe('');
  });
});

/** Um turno controlado pelo teste. */
function fakeRun(): { run: HeadlessRun; end: (o: HeadlessOutcome) => void } {
  let end!: (o: HeadlessOutcome) => void;
  const finished = new Promise<HeadlessOutcome>((r) => (end = r));
  return { run: { started: Promise.resolve({ ok: true, id: NEW }), finished }, end };
}

describe('HeadlessHost', () => {
  it('ocupado durante o turno; no escritório por HOLD_MS depois; conta confere; aviso no fim', async () => {
    let clock = 1_000;
    const ended: Array<{ id: string; ok: boolean; kind: string }> = [];
    const host = new HeadlessHost({ now: () => clock, onFinished: (c, o, kind) => ended.push({ id: c.id, ok: o.ok, kind }) });
    expect(host.holds('codex', NEW)).toBe(false);
    const t = fakeRun();
    host.track('codex', NEW, { cwd: '/p', home: '/h' }, t.run, 'spawn');
    expect([host.holds('codex', NEW, '/h'), host.holds('codex', NEW, '/outra'), host.busy('codex', NEW)]).toEqual([true, false, true]);
    clock += 10 * HOLD_MS; // turno longo: continua segurando enquanto roda
    expect(host.holds('codex', NEW)).toBe(true);
    t.end({ ok: false, error: 'x', denied: [] });
    await t.run.finished;
    await Promise.resolve();
    expect(ended).toEqual([{ id: NEW, ok: false, kind: 'spawn' }]);
    expect([host.busy('codex', NEW), host.holds('codex', NEW)]).toEqual([false, true]);
    expect(host.get('codex', NEW)).toMatchObject({ cwd: '/p', home: '/h' });
    clock += HOLD_MS - 1;
    expect(host.holds('codex', NEW)).toBe(true);
    clock += 1;
    expect(host.holds('codex', NEW)).toBe(false);
    expect(host.get('codex', NEW)).toBeUndefined();
  });

  it('recalcula o prazo de conversas ociosas do Codex e do Antigravity a partir do fim do turno', async () => {
    let clock = 0;
    const host = new HeadlessHost({ now: () => clock, holdMs: 60_000 });
    const providers = ['codex', 'antigravity'] as const;
    for (const provider of providers) {
      const turn = fakeRun();
      host.track(provider, NEW, { cwd: '/p', home: '/h' }, turn.run, 'spawn');
      turn.end({ ok: true, denied: [] });
      await turn.run.finished;
    }
    const running = fakeRun();
    host.track('codex', 'running', { cwd: '/p', home: '/h' }, running.run, 'spawn');
    clock = 59_000;
    host.setHoldMs(120_000);
    clock = 90_000;
    for (const provider of providers) expect(host.holds(provider, NEW)).toBe(true);
    host.setHoldMs(60_000);
    for (const provider of providers) expect(host.holds(provider, NEW)).toBe(false);
    expect(host.holds('codex', 'running')).toBe(true);
    running.end({ ok: true, denied: [] });
    await running.run.finished;
    clock += 60_000;
    expect(host.holds('codex', 'running')).toBe(false);
  });
});

describe('lançador do Codex', () => {
  it.runIf(FAKE_RUNS)('começa o thread na conta e o entrega ao host; sem conta não roda', async () => {
    const host = new HeadlessHost();
    const launch = createCodexLauncher({ run: runner(), codexHome: () => join(tmp.dir, 'home'), host });
    expect(await launch({ folder: tmp.dir, prompt: 'faça X' })).toEqual({ ok: true, how: 'cli' });
    expect(host.holds('codex', NEW, join(tmp.dir, 'home'))).toBe(true);
    const none = createCodexLauncher({ run: runner(), codexHome: () => undefined, host });
    expect(await none({ folder: tmp.dir, prompt: 'x' })).toEqual({ ok: false, error: 'nenhuma conta do Codex encontrada neste computador' });
  });
});
