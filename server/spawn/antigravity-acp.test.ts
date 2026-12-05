// Cliente ACP do Antigravity (`agy acp` sobre stdio JSON-RPC): initialize -> session/new|resume -> session/prompt
// -> session/request_permission (allow, deny do usuário, recusa automática sem handler) -> session/close.
// Binário falso em Node; nunca executa o `agy` real. Dados sintéticos.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { tempDir } from '../test/fixtures';
import { pickAllowOption, pickRejectOption, runAgyAcp, type AgyAcpPermissionPrompt } from './antigravity-acp';

setQuiet(true);

const FAKE_RUNS = process.platform !== 'win32';
const CONV = '1c9227f0-4e21-47c5-a6d8-61dc05651539';
const MISSING = '00000000-0000-4000-8000-000000000000';

// Servidor ACP falso que imita o `agy acp` (1.5.22).
const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const logFile = process.env.FAKE_ACP_LOG;
const record = (entry) => logFile && fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
record({ kind: 'spawn', args, cwd: process.cwd() });
if (args[0] !== 'acp' || args.some((a) => a.startsWith('--dangerously') || a.startsWith('--mode') || a.startsWith('--model') || a.startsWith('--settings'))) {
  process.stderr.write('argumentos inesperados\\n');
  process.exit(2);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePromptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ kind: 'in', msg });
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Fake ACP', version: '1.5.22' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${CONV}' } });
    return;
  }
  if (msg.method === 'session/resume') {
    if (msg.params?.sessionId === '${MISSING}') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'conversation not found' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === 'session/set_mode') {
    const malformed = process.env.FAKE_ACP_MODE_RESULT;
    if (malformed) {
      const fields = malformed === 'missing' ? {} : { result: JSON.parse(malformed) };
      send({ jsonrpc: '2.0', id: msg.id, ...fields });
      return;
    }
    const response = msg.params.modeId === 'plan'
      ? { error: { code: -32602, message: 'mode unavailable' } }
      : { result: {} };
    send({ jsonrpc: '2.0', id: msg.id, ...response });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text === 'erro') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'model overloaded' } });
      return;
    }
    if (text === 'cancelado') {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      return;
    }
    if (text === 'lento') {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 10000);
      return;
    }
    if (text.startsWith('perm:')) {
      activePromptId = msg.id;
      // Também testa método desconhecido do servidor -> cliente (-32601).
      send({ jsonrpc: '2.0', id: 'srv-unknown', method: 'fs/read_text_file', params: {} });
      send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId: 'call_1',
            name: 'run_command',
            args: { CommandLine: 'gh pr merge 10', WaitMsBeforeAsync: 5000, toolSummary: 'Merge PR' },
            title: 'gh pr merge 10',
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always', name: 'Always', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.id === 'perm-1' && activePromptId !== null) {
    const promptId = activePromptId;
    activePromptId = null;
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
});
rl.on('close', () => process.exit(0));
`;

let tmp: ReturnType<typeof tempDir>;
let bin: string;
let logFile: string;

beforeEach(() => {
  tmp = tempDir();
  bin = join(tmp.dir, 'agy');
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  logFile = join(tmp.dir, 'acp.log');
});
afterEach(() => tmp.cleanup());

const logs = (): Array<{ kind: string; args?: string[]; cwd?: string; msg?: Record<string, unknown> }> =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

describe('seleção de opções ACP', () => {
  it('pickAllowOption e pickRejectOption priorizam allow_once/reject_once e aceitam optionId preferido', () => {
    const opts = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'deny', kind: 'reject_once' },
    ];
    expect(pickAllowOption(opts)).toBe('allow');
    expect(pickAllowOption(opts, 'always')).toBe('always');
    expect(pickAllowOption(opts, 'inexistente')).toBe('allow');
    expect(pickRejectOption(opts)).toBe('deny');
  });
});

describe('runAgyAcp (servidor ACP falso)', () => {
  it.runIf(FAKE_RUNS)('conversa nova com permissão aprovada no escritório envia optionId escolhido e fecha a sessão', async () => {
    const seen: AgyAcpPermissionPrompt[] = [];
    const r = runAgyAcp(
      bin,
      { cwd: tmp.dir, prompt: 'perm:allow' },
      {
        env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile },
        requestPermission: async (req) => {
          seen.push(req);
          return { decision: 'allow', optionId: 'always' };
        },
      },
    );
    expect(await r.started).toEqual({ ok: true, id: CONV });
    expect(await r.finished).toEqual({ ok: true, denied: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sessionId: CONV, tool: 'run_command', title: 'gh pr merge 10' });

    const all = logs();
    expect(all[0]).toEqual({ kind: 'spawn', args: ['acp'], cwd: tmp.dir });
    const permReply = all.find((e) => e.kind === 'in' && e.msg?.id === 'perm-1')?.msg;
    expect(permReply).toEqual({ jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'selected', optionId: 'always' } } });
    const unknownReply = all.find((e) => e.kind === 'in' && e.msg?.id === 'srv-unknown')?.msg;
    expect(unknownReply).toMatchObject({ id: 'srv-unknown', error: { code: -32601 } });
    expect(all.some((e) => e.kind === 'in' && e.msg?.method === 'session/close')).toBe(true);
  });

  it.runIf(FAKE_RUNS)('recusa do usuário responde deny sem adicionar a denied[]; sem handler recusa e registra em denied[]', async () => {
    const byUser = runAgyAcp(
      bin,
      { cwd: tmp.dir, prompt: 'perm:deny-user' },
      {
        env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile },
        requestPermission: async () => ({ decision: 'deny', byUser: true }),
      },
    );
    expect(await byUser.finished).toEqual({ ok: true, denied: [] });

    const noHandler = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'perm:no-handler' }, { env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile } });
    expect(await noHandler.finished).toEqual({ ok: true, denied: ['gh pr merge 10'] });
  });

  it.runIf(FAKE_RUNS)('retomada (session/resume), conversa inexistente, erro RPC, cancelamento e prazo esgotado', async () => {
    const ok = runAgyAcp(bin, { conversation: CONV, cwd: tmp.dir, prompt: 'oi' }, { env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile } });
    expect(await ok.started).toEqual({ ok: true, id: CONV });
    expect(await ok.finished).toEqual({ ok: true, denied: [] });

    const missing = runAgyAcp(bin, { conversation: MISSING, cwd: tmp.dir, prompt: 'oi' }, { env: { PATH: process.env.PATH } });
    expect(await missing.started).toEqual({ ok: false, error: 'conversation not found' });
    expect(await missing.finished).toEqual({ ok: false, error: 'conversation not found', denied: [] });

    const rpcErr = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'erro' }, { env: { PATH: process.env.PATH } });
    expect(await rpcErr.started).toEqual({ ok: true, id: CONV });
    expect(await rpcErr.finished).toEqual({ ok: false, error: 'model overloaded', denied: [] });

    const cancelled = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'cancelado' }, { env: { PATH: process.env.PATH } });
    expect(await cancelled.finished).toEqual({ ok: false, error: 'o turno do Antigravity foi cancelado', denied: [] });

    const slow = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'lento' }, { env: { PATH: process.env.PATH }, timeoutMs: 300 });
    expect(await slow.started).toEqual({ ok: true, id: CONV });
    expect(await slow.finished).toMatchObject({ ok: false, error: expect.stringMatching(/^o agy não terminou o turno em/) });
  });

  it.runIf(FAKE_RUNS)('valida id, pasta, prompt vazio e NUL antes de subir o processo', async () => {
    expect(await runAgyAcp(bin, { conversation: '../x', cwd: tmp.dir, prompt: 'oi' }).started).toEqual({
      ok: false,
      error: 'id de conversa do Antigravity inválido',
    });
    expect(await runAgyAcp(bin, { cwd: join(tmp.dir, 'nao-existe'), prompt: 'oi' }).started).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^a pasta da conversa não existe mais/),
    });
    expect(await runAgyAcp(bin, { cwd: tmp.dir, prompt: '   ' }).started).toEqual({
      ok: false,
      error: 'o Antigravity precisa de um pedido',
    });
    expect(await runAgyAcp(bin, { cwd: tmp.dir, prompt: 'a\u0000b' }).started).toEqual({
      ok: false,
      error: 'a mensagem tem caracteres que não dá para mandar ao Antigravity',
    });
    expect(logs()).toHaveLength(0);
  });
});

describe.skipIf(!FAKE_RUNS)('modo ACP', () => {
  it.each([undefined, CONV])('configura o modo antes do prompt (conversa: %s)', async (conversation) => {
    const run = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'oi', conversation, mode: 'auto' }, {
      env: { ...process.env, FAKE_ACP_LOG: logFile },
    });
    expect(await run.started).toEqual({ ok: true, id: CONV });
    expect(await run.finished).toMatchObject({ ok: true });
    const requests = logs().map((entry) => entry.msg).filter((msg) => msg?.method);
    expect(requests.map((msg) => msg?.method)).toEqual([
      'initialize', conversation ? 'session/resume' : 'session/new', 'session/set_mode', 'session/prompt', 'session/close',
    ]);
    expect(requests[2]?.params).toEqual({ sessionId: CONV, modeId: 'auto' });
  });

  it.each(['missing', 'null', '[]', 'true'])('rejeita a confirmação de modo inválida (%s) antes do prompt', async (result) => {
    const run = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'oi', mode: 'plan' }, {
      env: { ...process.env, FAKE_ACP_LOG: logFile, FAKE_ACP_MODE_RESULT: result },
    });
    expect(await run.started).toEqual({ ok: false, error: 'o Antigravity não confirmou o modo de execução escolhido' });
    expect(await run.finished).toMatchObject({ ok: false });
    expect(logs().map((entry) => entry.msg?.method).filter(Boolean)).toEqual([
      'initialize', 'session/new', 'session/set_mode', 'session/close',
    ]);
  });

  it('encerra a sessão sem enviar o prompt se o modo for recusado', async () => {
    const run = runAgyAcp(bin, { cwd: tmp.dir, prompt: 'oi', mode: 'plan' }, {
      env: { ...process.env, FAKE_ACP_LOG: logFile },
    });
    expect(await run.started).toMatchObject({ ok: false, error: 'mode unavailable' });
    expect(await run.finished).toMatchObject({ ok: false });
    expect(logs().map((entry) => entry.msg?.method)).not.toContain('session/prompt');
  });
});
