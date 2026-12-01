import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModSummary, OfficeSnapshot, PermissionRequestInfo, UpdateStatus } from '../../shared/types';
import { AccountsService } from '../accounts/service';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office, type OfficeDeps } from '../model/office';
import { tempDir } from '../test/fixtures';
import { createApiHandler, type ApiDeps } from './app';
import { createRequestGuard, hostAllowed, hostnameOf, isLoopbackHost, originAllowed, parseAllowedHosts } from './guard';
import { Hub } from './sse';
import { createStaticHandler, IMMUTABLE, REVALIDATE } from './static';
import { createWorldRoutes } from '../world/http';
import { WorldService } from '../world/service';
import { WorldSettingsStore } from '../world/settings';
import type { BuildingUplink } from '../world/uplink';

setQuiet(true);

interface Env {
  base: string;
  office: Office;
  close: () => Promise<void>;
}

async function start(extra: Partial<ApiDeps> = {}, officeExtra: Partial<OfficeDeps> = {}): Promise<Env & { cleanup: () => void }> {
  const tmp = tempDir();
  const dir = join(tmp.dir, '.claude');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  const dist = join(tmp.dir, 'dist');
  mkdirSync(join(dist, 'assets', 'brand'), { recursive: true });
  mkdirSync(join(dist, 'bundle'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Habblaud</title>');
  writeFileSync(join(dist, 'bundle', 'main-abc12345.js'), 'console.log(1)');
  writeFileSync(join(dist, 'assets', 'brand', 'logo-mark.png'), 'png');
  writeFileSync(join(dist, 'assets', 'manifest.json'), '{}');
  const late: { office?: Office } = {};
  const accounts = new AccountsService({ dirs: [dir], home: tmp.dir, env: {}, onChange: () => late.office?.markDirty() });
  const office = new Office({
    names: new NameStore(null),
    version: '9.9.9',
    startedAt: Date.now(),
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: () => undefined,
    ...officeExtra,
  });
  late.office = office;
  const hub = new Hub(office, { throttleMs: 10 });
  hub.start();
  const api = createApiHandler({ office, hub, accounts, sources: () => [], version: '9.9.9', inDocker: false, ...extra });
  const serveStatic = createStaticHandler(dist);
  const guard = createRequestGuard({ allowedHosts: new Set(['habblaud.lan']) });
  const server = http.createServer((req, res) => {
    if (guard(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://x');
    if (!api(req, res, url)) serveStatic(req, res, url.pathname);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  office.addMain({ id: '.claude:1', account: '.claude', sessionId: 's1', cwd: '/p/loja', role: 'Agente principal', startedAt: Date.now(), status: 'working' });
  return {
    base: `http://127.0.0.1:${port}`,
    office,
    close: () =>
      new Promise((ok) => {
        hub.stop();
        server.closeAllConnections();
        server.close(() => ok());
      }),
    cleanup: tmp.cleanup,
  };
}

async function snapshotOf(base: string): Promise<OfficeSnapshot> {
  return (await (await fetch(`${base}/api/snapshot`)).json()) as OfficeSnapshot;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** Requisição crua (o fetch não deixa trocar o cabeçalho Host). */
function raw(base: string, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  const u = new URL(base);
  return new Promise((ok, fail) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', fail);
    req.end(opts.body);
  });
}

describe('API HTTP', () => {
  let env: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => {
    env = await start();
  });
  afterEach(async () => {
    await env.close();
    env.cleanup();
  });

  it('GET /api/snapshot', async () => {
    const res = await fetch(`${env.base}/api/snapshot`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const snap = (await res.json()) as OfficeSnapshot;
    expect(snap.rev).toBeGreaterThan(0);
    expect(snap.agents.map((a) => a.id)).toEqual(['.claude:1']);
    expect(snap.accounts[0]).toMatchObject({ id: '.claude', sessions: 1 });
    expect(snap.meta.version).toBe('9.9.9');
  });

  it('GET /api/stream envia retry, snapshot e feed; depois as mudanças', async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${env.base}/api/stream`, { signal: ctrl.signal });
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = '';
    const readUntil = async (re: RegExp) => {
      while (!re.test(text)) text += dec.decode((await reader.read()).value, { stream: true });
    };
    await readUntil(/event: feed\n/);
    expect(text).toMatch(/^retry: 2000\n\nevent: snapshot\ndata: \{/);
    env.office.addActivity('.claude:1', { id: 'act-x', at: Date.now(), kind: 'read', icon: '📖', text: 'Lendo a.ts' }, true);
    await readUntil(/"id":"act-x"/);
    expect(text).toContain('event: feed\ndata: [{"id":"act-x"');
    ctrl.abort();
  });

  it('GET /api/agents/:id e /api/health', async () => {
    const ok = await fetch(`${env.base}/api/agents/${encodeURIComponent('.claude:1')}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ agent: { id: '.claude:1' }, history: [] });
    expect((await fetch(`${env.base}/api/agents/nao-existe`)).status).toBe(404);
    const health = await (await fetch(`${env.base}/api/health`)).json();
    expect(health).toMatchObject({ ok: true, version: '9.9.9', demo: false, docker: false, terminal: false, pty: false, ptyAvailable: false, accounts: [{ id: '.claude', usageStatus: 'disabled' }] });
    expect((health as { ptyReason?: string }).ptyReason).toBeUndefined();
  });

  it('GET /api/health informa disponibilidade e motivo do terminal interativo', async () => {
    const avail = await start({ ptyAvailability: { available: true } });
    try {
      const h = (await (await fetch(`${avail.base}/api/health`)).json()) as { pty: boolean; ptyAvailable: boolean; ptyReason?: string };
      expect(h).toMatchObject({ pty: false, ptyAvailable: true });
      expect(h.ptyReason).toBeUndefined();
    } finally {
      await avail.close();
      avail.cleanup();
    }

    const unavail = await start({ ptyAvailability: { available: false, reason: 'node-pty não instalado' } });
    try {
      const h = (await (await fetch(`${unavail.base}/api/health`)).json()) as { pty: boolean; ptyAvailable: boolean; ptyReason?: string };
      expect(h).toMatchObject({ pty: false, ptyAvailable: false, ptyReason: 'node-pty não instalado' });
    } finally {
      await unavail.close();
      unavail.cleanup();
    }
  });

  it('GET /api/updates e POST /api/updates/check sem verificador: desligado', async () => {
    expect(await (await fetch(`${env.base}/api/updates`)).json()).toEqual({ version: '9.9.9', state: 'off', available: false });
    const check = await fetch(`${env.base}/api/updates/check`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(await check.json()).toMatchObject({ state: 'off' });
    expect((await fetch(`${env.base}/api/updates/check`)).status).toBe(405);
    expect(((await (await fetch(`${env.base}/api/health`)).json()) as { updates: unknown }).updates).toEqual({ state: 'off', available: false });
  });

  it('com verificador: GET devolve o status e o POST pede uma verificação manual', async () => {
    const status: UpdateStatus = { state: 'ok', repo: 'dono/nome', checkedAt: 1, latest: '10.0.0', url: 'https://github.com/dono/nome/releases/tag/v10.0.0', available: true };
    const calls: { manual?: boolean }[] = [];
    const other = await start({ updates: { status: () => status, check: async (o) => (calls.push(o), status) } });
    try {
      expect(await (await fetch(`${other.base}/api/updates`)).json()).toEqual({ version: '9.9.9', ...status });
      const res = await fetch(`${other.base}/api/updates/check`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
      expect(await res.json()).toMatchObject({ latest: '10.0.0', available: true });
      expect(calls).toEqual([{ manual: true }]);
      expect(((await (await fetch(`${other.base}/api/health`)).json()) as { updates: unknown }).updates).toEqual({ state: 'ok', latest: '10.0.0', available: true });
    } finally {
      await other.close();
      other.cleanup();
    }
  });

  it('terminal desligado: 403 JSON e meta.terminal false', async () => {
    const res = await fetch(`${env.base}/api/agents/${encodeURIComponent('.claude:1')}/terminal`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/desligado/);
    expect((await snapshotOf(env.base)).meta.terminal).toBe(false);
  });

  it('personagem: PUT e DELETE desligados sem o terminal (403)', async () => {
    const res = await fetch(`${env.base}/api/agents/${encodeURIComponent('.claude:1')}/character`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'Ana', seed: 1, parts: {} }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/desligado/);
    const del = await fetch(`${env.base}/api/agents/${encodeURIComponent('.claude:1')}/character`, { method: 'DELETE', headers: JSON_HEADERS, body: '{}' });
    expect(del.status).toBe(403);
    expect(((await del.json()) as { error: string }).error).toMatch(/desligado/);
  });

  it('POST /api/demo liga e desliga', async () => {
    const on = await fetch(`${env.base}/api/demo`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ enabled: true }) });
    expect(await on.json()).toEqual({ ok: true, demo: true });
    expect((await snapshotOf(env.base)).meta.demo).toBe(true);
    expect((await fetch(`${env.base}/api/demo`, { method: 'POST', headers: JSON_HEADERS, body: '{"enabled":1}' })).status).toBe(400);
    expect((await fetch(`${env.base}/api/demo`, { method: 'POST', headers: JSON_HEADERS, body: '{' })).status).toBe(400);
    expect((await fetch(`${env.base}/api/demo`)).status).toBe(405);
  });

  it('DNS rebinding: Host de outro domínio é recusado em qualquer rota', async () => {
    const port = new URL(env.base).port;
    for (const path of ['/api/snapshot', '/api/stream', '/', '/bundle/main-abc12345.js']) {
      const r = await raw(env.base, path, { headers: { Host: `attacker.example:${port}` } });
      expect(r.status).toBe(403);
      expect(r.body).not.toContain('"agents"');
    }
    expect((await raw(env.base, '/api/health', { headers: { Host: `localhost:${port}` } })).status).toBe(200);
    expect((await raw(env.base, '/api/health', { headers: { Host: `[::1]:${port}` } })).status).toBe(200);
    expect((await raw(env.base, '/api/health', { headers: { Host: `192.168.0.10:${port}` } })).status).toBe(200);
    expect((await raw(env.base, '/api/health', { headers: { Host: `habblaud.lan:${port}` } })).status).toBe(200);
  });

  it('CSRF: POST exige JSON e origem local', async () => {
    const demoOn = JSON.stringify({ enabled: true });
    // Formulário/fetch "simples" de outro site: text/plain, sem preflight.
    const plain = await fetch(`${env.base}/api/demo`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: demoOn });
    expect(plain.status).toBe(415);
    const form = await raw(env.base, '/api/demo', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'enabled=true' });
    expect(form.status).toBe(415);
    const cross = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Origin: 'http://attacker.example' }, body: demoOn });
    expect(cross.status).toBe(403);
    expect((await snapshotOf(env.base)).meta.demo).toBe(false);
    const port = new URL(env.base).port;
    const otherPort = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `localhost:${port}`, Origin: 'http://localhost:1' }, body: demoOn });
    expect(otherPort.status).toBe(403);
    expect((await snapshotOf(env.base)).meta.demo).toBe(false);
    const otherIpPort = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `127.0.0.1:${port}`, Origin: 'http://127.0.0.1:1' }, body: demoOn });
    expect(otherIpPort.status).toBe(403);
    expect((await snapshotOf(env.base)).meta.demo).toBe(false);
    const same = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `localhost:${port}`, Origin: `http://localhost:${port}` }, body: demoOn });
    expect(same.status).toBe(200);
    const sameLoopbackIp = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }, body: demoOn });
    expect(sameLoopbackIp.status).toBe(200);
    const allowedOrigin = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `localhost:${port}`, Origin: 'http://habblaud.lan:9999' }, body: demoOn });
    expect(allowedOrigin.status).toBe(200);
    const noOrigin = await raw(env.base, '/api/demo', { method: 'POST', headers: { ...JSON_HEADERS, Host: `localhost:${port}` }, body: demoOn });
    expect(noOrigin.status).toBe(200);
  });

  it('respostas JSON com nosniff e CORP same-origin; sem CORS', async () => {
    const res = await fetch(`${env.base}/api/snapshot`, { headers: { Origin: 'http://attacker.example' } });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rotas desconhecidas: 404 JSON (inclusive o antigo POST /api/usage, que não existe mais)', async () => {
    const res = await fetch(`${env.base}/api/nada`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'rota desconhecida' });
    const usage = await fetch(`${env.base}/api/usage`, { method: 'POST', headers: JSON_HEADERS, body: '{"accounts":[]}' });
    expect(usage.status).toBe(404);
  });

  it('estáticos: SPA fallback, immutable só no /bundle (hash) e revalidação no resto', async () => {
    const page = await fetch(`${env.base}/sala/qualquer`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>Habblaud</title>');
    expect(page.headers.get('cache-control')).toBe(REVALIDATE);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const bundle = await fetch(`${env.base}/bundle/main-abc12345.js`);
    expect(bundle.headers.get('cache-control')).toBe(IMMUTABLE);
    expect(bundle.headers.get('content-type')).toMatch(/javascript/);
    // client/public: nome fixo, pode mudar a cada build.
    for (const path of ['/assets/brand/logo-mark.png', '/assets/manifest.json']) {
      const res = await fetch(`${env.base}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(REVALIDATE);
      const etag = res.headers.get('etag')!;
      expect(etag).toMatch(/^W\/"/);
      expect(res.headers.get('last-modified')).toBeTruthy();
      const again = await fetch(`${env.base}${path}`, { headers: { 'If-None-Match': etag } });
      expect(again.status).toBe(304);
      const since = await fetch(`${env.base}${path}`, { headers: { 'If-Modified-Since': res.headers.get('last-modified')! } });
      expect(since.status).toBe(304);
      const stale = await fetch(`${env.base}${path}`, { headers: { 'If-None-Match': 'W/"outro"' } });
      expect(stale.status).toBe(200);
    }
    expect((await fetch(`${env.base}/assets/nao-existe.js`)).status).toBe(404);
    expect((await fetch(`${env.base}/bundle/nao-existe.js`)).status).toBe(404);
    // Tentativa de sair da pasta cai no index.html, nunca em arquivos de fora.
    const escape = await fetch(`${env.base}/..%2F..%2Fetc%2Fpasswd`);
    expect(await escape.text()).toContain('<title>Habblaud</title>');
  });
});

describe('personagem do projeto (PUT/DELETE /api/agents/:id/character)', () => {
  let env: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => {
    env = await start({ terminal: true });
  });
  afterEach(async () => {
    await env.close();
    env.cleanup();
  });

  const url = (id = '.claude:1') => `${env.base}/api/agents/${encodeURIComponent(id)}/character`;
  const put = (body: unknown, id?: string) => fetch(url(id), { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
  const agentOf = async (id = '.claude:1') => (await snapshotOf(env.base)).agents.find((a) => a.id === id)!;

  it('PUT grava e o snapshot traz nome, seed, peças e custom; DELETE volta ao sorteio', async () => {
    const before = await agentOf();
    const res = await put({ name: '  Ana   Backend ', seed: 7, parts: { hairStyle: 'bob', skin: '#5A3623' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await vi.waitFor(async () =>
      expect(await agentOf()).toMatchObject({ name: 'Ana Backend', seed: 7, parts: { skin: '#5a3623', hairStyle: 'bob' }, custom: true }),
    );
    const del = await fetch(url(), { method: 'DELETE', headers: JSON_HEADERS, body: '{}' });
    expect(del.status).toBe(200);
    await vi.waitFor(async () => expect(await agentOf()).toMatchObject({ name: before.name, seed: before.seed }));
    expect((await agentOf()).custom).toBeUndefined();
  });

  it('400 para nome, seed ou peças inválidos', async () => {
    for (const body of [
      { name: '', seed: 1, parts: {} },
      { name: 'a'.repeat(25), seed: 1, parts: {} },
      { name: 'Ana', seed: -1, parts: {} },
      { name: 'Ana', seed: 1, parts: { skin: 'red' } },
      { name: 'Ana', seed: 1, parts: { lanyard: '#ffffff' } },
      { name: 'Ana', seed: 1 },
      { name: 'Ana', seed: 1, parts: null },
    ]) {
      const res = await put(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('404 para subagente e agente desconhecido; 409 para nome de quem está no escritório', async () => {
    env.office.addSub({ id: 's1:x', parentId: '.claude:1', sessionId: 's1', role: 'Explore', background: false, startedAt: Date.now() });
    expect((await put({ name: 'Ana', seed: 1, parts: {} }, 's1:x')).status).toBe(404);
    expect((await put({ name: 'Ana', seed: 1, parts: {} }, 'nao-existe')).status).toBe(404);
    for (const id of ['s1:x', 'nao-existe']) expect((await fetch(url(id), { method: 'DELETE', headers: JSON_HEADERS, body: '{}' })).status).toBe(404);
    env.office.addMain({ id: '.claude:2', account: '.claude', sessionId: 's2', cwd: '/p/web', role: 'Agente principal', startedAt: Date.now(), status: 'working' });
    const other = env.office.get('.claude:2')!.name;
    const res = await put({ name: other, seed: 1, parts: {} });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(`${other} já está no escritório em web`);
  });

  it('403 com Host que não é local (mesmo liberado em HABBLAUD_ALLOWED_HOSTS); 405 para GET', async () => {
    const port = new URL(env.base).port;
    const r = await raw(env.base, `/api/agents/${encodeURIComponent('.claude:1')}/character`, {
      method: 'PUT',
      headers: { ...JSON_HEADERS, Host: `habblaud.lan:${port}` },
      body: JSON.stringify({ name: 'Ana', seed: 1, parts: {} }),
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatch(/próprio computador/);
    const get = await fetch(url());
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('PUT, DELETE');
  });
});

describe('GET /api/mod/summary (mod do Claude Code)', () => {
  let env: Awaited<ReturnType<typeof start>>;
  const perms = new Map<string, PermissionRequestInfo>();
  const summary = async (query = ''): Promise<ModSummary> => (await (await fetch(`${env.base}/api/mod/summary${query}`)).json()) as ModSummary;

  beforeEach(async () => {
    perms.clear();
    env = await start({}, { permissions: () => perms });
    const now = Date.now();
    // .claude:1 (sessão s1, /p/loja, trabalhando) vem do start(); um subagente dela espera em segundo plano.
    env.office.addSub({ id: 's1:a1', parentId: '.claude:1', sessionId: 's1', role: 'Explore', background: true, startedAt: now });
    env.office.setStatus('s1:a1', 'waiting', 'aprovar uma permissão');
    // Outra sessão da mesma conta, esperando há mais tempo, e uma da outra conta com o mesmo id de sessão.
    env.office.addMain({ id: '.claude:2', account: '.claude', sessionId: 's2', cwd: '/p/app', role: 'Agente principal', startedAt: now, status: 'waiting', waitingFor: 'responder no terminal' });
    env.office.addMain({ id: '.claude-conta2:3', account: '.claude-conta2', sessionId: 's1', cwd: '/p/site', role: 'Agente principal', startedAt: now, status: 'idle' });
  });
  afterEach(async () => {
    await env.close();
    env.cleanup();
  });

  it('sem parâmetros: o escritório inteiro (presentes, trabalhando, quem espera do mais antigo ao mais novo)', async () => {
    const s = await summary();
    expect(s).toMatchObject({ version: '9.9.9', agents: 4, working: 1 });
    expect(s.waiting.map((w) => w.id).sort()).toEqual(['.claude:2', 's1:a1']);
    const app = s.waiting.find((w) => w.id === '.claude:2')!;
    expect(app).toEqual({ id: '.claude:2', name: app.name, room: 'app', account: '.claude', waitingFor: 'responder no terminal', since: app.since, answerable: false });
    expect(typeof app.since).toBe('number');
    expect(s.waiting.map((w) => w.since)).toEqual([...s.waiting.map((w) => w.since!)].sort((a, b) => a - b));
  });

  it('?account&session: tira a própria sessão (principal e subagentes); a mesma sessão em outra conta fica', async () => {
    const s = await summary('?account=.claude&session=s1');
    expect(s).toMatchObject({ agents: 2, working: 0 });
    expect(s.waiting.map((w) => w.id)).toEqual(['.claude:2']);
    // Só a sessão (sem conta) também basta; só a conta não exclui nada.
    expect((await summary('?session=s1')).agents).toBe(1);
    expect((await summary('?account=.claude')).agents).toBe(4);
  });

  it('answerable = há pedido de permissão para responder pelo escritório', async () => {
    perms.set('.claude:2', { id: 'p1', tool: 'Bash', title: 'Bash(npm test)', text: 'Rodando os testes', icon: '🧪', createdAt: Date.now(), expiresAt: Date.now() + 300_000 });
    env.office.markDirty();
    const s = await summary('?account=.claude&session=s1');
    expect(s.waiting).toMatchObject([{ id: '.claude:2', answerable: true, waitingFor: 'responder no terminal' }]);
  });

  it('agentes do demo ficam de fora (mesmo esperando); quem encerrou também', async () => {
    await fetch(`${env.base}/api/demo`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ enabled: true }) });
    const snap = await snapshotOf(env.base);
    expect(snap.agents.some((a) => a.id.startsWith('demo:'))).toBe(true);
    env.office.closeMain('.claude-conta2:3');
    const s = await summary();
    expect(s.agents).toBe(3);
    expect(s.waiting.every((w) => !w.id.startsWith('demo:'))).toBe(true);
  });

  it('só GET/HEAD (405 com Allow)', async () => {
    const res = await fetch(`${env.base}/api/mod/summary`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET');
    expect((await fetch(`${env.base}/api/mod/summary`, { method: 'HEAD' })).status).toBe(200);
  });
});

describe('guarda de Host/Origin', () => {
  const allowed = parseAllowedHosts(' Meu-Mac.local:4747 , habblaud.lan ');

  it('hostnameOf e HABBLAUD_ALLOWED_HOSTS', () => {
    expect([...allowed]).toEqual(['meu-mac.local', 'habblaud.lan']);
    expect(hostnameOf('LocalHost:4747')).toBe('localhost');
    expect(hostnameOf('[::1]:4747')).toBe('::1');
    expect(hostnameOf('localhost:1')).toBe('localhost');
    expect(hostnameOf('localhost:65535')).toBe('localhost');
    expect(hostnameOf('localhost:0')).toBeUndefined();
    expect(hostnameOf('localhost:65536')).toBeUndefined();
    expect(hostnameOf('[::1]:65536')).toBeUndefined();
    expect(hostnameOf('a b')).toBeUndefined();
    expect(hostnameOf('[::1]lixo')).toBeUndefined();
  });

  it('Host: IPs, localhost e liberados sim; domínios de fora não', () => {
    expect(hostAllowed(undefined, allowed)).toBe(true);
    for (const h of ['localhost:4747', 'app.localhost', '127.0.0.1:4747', '[::1]:1', '10.0.0.5:4747', 'meu-mac.local:4747']) expect(hostAllowed(h, allowed)).toBe(true);
    for (const h of ['attacker.example:4747', 'localhost.attacker.example', '127.0.0.1.nip.io', '', 'x y']) expect(hostAllowed(h, allowed)).toBe(false);
  });

  it('isLoopbackHost: só localhost, *.localhost, 127.x e ::1 (terminal)', () => {
    for (const h of ['localhost:4747', 'LOCALHOST', 'app.localhost:1', '127.0.0.1:4747', '127.8.9.10', '[::1]:4747']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of [undefined, '', '10.0.0.5:4747', '192.168.0.10', '0.0.0.0:4747', 'habblaud.lan', 'meu-mac.local:4747', '[::]:4747', 'localhost.attacker.example', '127.0.0.1.nip.io', 'x y']) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });

  it('Origin: ausente, mesma origem ou HABBLAUD_ALLOWED_HOSTS; outra porta do localhost só no dev', () => {
    expect(originAllowed(undefined, 'localhost:4747', allowed)).toBe(true);
    expect(originAllowed('http://localhost:4747', 'localhost:4747', allowed)).toBe(true);
    expect(originAllowed('http://127.0.0.1:4747', '127.0.0.1:4747', allowed)).toBe(true); // desktop Tauri / mesma origem
    expect(originAllowed('http://[::1]:4747', '[::1]:4747', allowed)).toBe(true);
    expect(originAllowed('http://localhost:5173', '127.0.0.1:4747', allowed)).toBe(false); // outra porta local
    expect(originAllowed('http://localhost:5173', '127.0.0.1:4747', allowed, true)).toBe(true); // modo dev (Vite)
    expect(originAllowed('http://127.0.0.1:8080', '127.0.0.1:4747', allowed)).toBe(false);
    expect(originAllowed('http://[::1]:8080', '[::1]:4747', allowed)).toBe(false);
    expect(originAllowed('http://[::1]:8080', '[::1]:4747', allowed, true)).toBe(true);
    expect(originAllowed('http://habblaud.lan:9999', 'localhost:4747', allowed)).toBe(true); // nome liberado: porta ignorada
    expect(originAllowed('http://192.168.0.10:4747', '192.168.0.10:4747', allowed)).toBe(true);
    expect(originAllowed('http://attacker.example', 'localhost:4747', allowed)).toBe(false);
    expect(originAllowed('http://1.2.3.4', 'localhost:4747', allowed)).toBe(false);
    expect(originAllowed('null', 'localhost:4747', allowed)).toBe(false);
    expect(originAllowed('file://', 'localhost:4747', allowed)).toBe(false);
  });

  it('createRequestGuard: looseLoopbackOrigin só libera outra porta local no modo dev', () => {
    const run = (guard: ReturnType<typeof createRequestGuard>, headers: Record<string, string>) => {
      let status = 200;
      const req = { method: 'POST', url: '/api/demo', headers } as unknown as http.IncomingMessage;
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end() {},
      } as unknown as http.ServerResponse;
      const rejected = guard(req, res);
      return { rejected, status };
    };
    const prod = createRequestGuard({ allowedHosts: allowed });
    const dev = createRequestGuard({ allowedHosts: allowed, looseLoopbackOrigin: true });
    const viteHeaders = { host: '127.0.0.1:4747', origin: 'http://localhost:5173', 'content-type': 'application/json' };
    expect(run(prod, viteHeaders)).toEqual({ rejected: true, status: 403 });
    expect(run(dev, viteHeaders)).toEqual({ rejected: false, status: 200 });
    expect(run(dev, { host: '127.0.0.1:4747', origin: 'http://attacker.example', 'content-type': 'application/json' })).toEqual({ rejected: true, status: 403 });
  });
});

describe('segurança de /api/world e /api/access no modo Node (peer loopback, #100)', () => {
  const makeHarness = (opts: { inDocker: boolean; terminal: boolean }) => {
    const tmp = tempDir();
    const store = new WorldSettingsStore(null);
    const player = {
      name: 'Tester',
      look: 'm' as const,
      parts: { skin: '#e8b48c', hairStyle: 'bob' as const },
      traits: ['games', 'cafeina'] as ['games', 'cafeina'],
      intro: 'coffee' as const,
      visibility: { mode: 'live' as const, closed: false, hideCountry: false, tokensVisible: true, leaderboard: false, compactions: false },
      updatedAt: '2026-12-02T00:00:00.000Z',
    };
    store.save({
      deviceId: 'dev_1',
      email: 'teste@example.com',
      token: 'tok_teste_1234567890abcdef',
      access: 'approved',
      player,
    });
    const service = new WorldService({
      config: { enabled: true, url: 'https://example.invalid', dev: false },
      client: {
        me: async () => ({
          ok: true,
          status: 200,
          data: { account: { emailMasked: 't***@example.com', access: 'approved' }, player, devices: [] },
        }),
      } as never,
      store,
      terminal: opts.terminal,
    });
    service.attachUplink({
      meta: () => ({ connected: false, stopped: !opts.terminal, floors: 1, agents: 1 }),
      status: () => ({ connected: false, floors: 1, agents: 1 }),
      lastUplink: () => ({ at: 1_700_000_000_000, bytes: 42, uplink: { v: 1, floors: [] } }) as never,
      accountId: () => undefined,
      sync: () => {},
      themeChanged: () => {},
    } as unknown as BuildingUplink);
    const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
    const office = new Office({
      names: new NameStore(null),
      version: '9.9.9',
      startedAt: Date.now(),
      accounts: () => [],
      sources: () => [],
      accountName: () => undefined,
    });
    const hub = new Hub(office, { throttleMs: 10 });
    const api = createApiHandler({
      office,
      hub,
      accounts,
      sources: () => [],
      version: '9.9.9',
      inDocker: opts.inDocker,
      terminal: opts.terminal,
      world: createWorldRoutes(service),
      serverSettings: () => ({ docker: opts.inDocker, settings: [] }),
    });
    const call = (method: string, path: string, headers: Record<string, string>, remoteAddress: string | undefined) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
        const req = new EventEmitter() as EventEmitter & http.IncomingMessage;
        req.method = method;
        req.url = path;
        req.headers = headers;
        req.socket = { remoteAddress, setTimeout() {}, setNoDelay() {} } as unknown as http.IncomingMessage['socket'];
        req.resume = () => req;
        let status = 200;
        let headersSent = false;
        let rawBody = '';
        const res = {
          get headersSent() {
            return headersSent;
          },
          setHeader() {},
          writeHead(s: number) {
            status = s;
            headersSent = true;
            return this;
          },
          write(c: string | Buffer) {
            rawBody += c.toString();
            return true;
          },
          end(c?: string | Buffer) {
            if (c) rawBody += c.toString();
            resolve({ status, body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {} });
            return this;
          },
          destroy() {
            resolve({ status, body: {} });
            return this;
          },
          on() {
            return this;
          },
          once() {
            return this;
          },
          off() {
            return this;
          },
        } as unknown as http.ServerResponse;
        api(req, res, new URL(`http://127.0.0.1${path}`));
        process.nextTick(() => req.emit('end'));
      });
    return {
      call,
      cleanup: () => {
        service.stop();
        hub.stop();
        tmp.cleanup();
      },
    };
  };

  it('modo Node recusa peer não-loopback com Host: 127.0.0.1 em /api/world/* e /api/access', async () => {
    const h = makeHarness({ inDocker: false, terminal: false });
    try {
      for (const addr of ['192.168.1.20', '10.0.0.5', undefined]) {
        const st = await h.call('GET', '/api/world/status', { host: '127.0.0.1:4747' }, addr);
        expect(st.status).toBe(403);
        expect(st.body).toMatchObject({ error: { code: 'local_only' } });

        const lu = await h.call('GET', '/api/world/last-uplink', { host: '127.0.0.1:4747' }, addr);
        expect(lu.status).toBe(403);
        expect(lu.body).toMatchObject({ error: { code: 'local_only' } });

        const acc = await h.call('GET', '/api/access', { host: '127.0.0.1:4747' }, addr);
        expect(acc.status).toBe(200);
        expect(acc.body).toMatchObject({ local: false, world: false });

        const srv = await h.call('GET', '/api/server-settings', { host: '127.0.0.1:4747' }, addr);
        expect(srv.status).toBe(403);
        expect(srv.body).toMatchObject({ error: { code: 'local_only' } });
      }
    } finally {
      h.cleanup();
    }
  });

  it('modo Node continua atendendo peers loopback (127.0.0.1, ::1, ::ffff:127.0.0.1)', async () => {
    const h = makeHarness({ inDocker: false, terminal: true });
    try {
      for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        const st = await h.call('GET', '/api/world/status', { host: 'localhost:4747' }, addr);
        expect(st.status).toBe(200);
        expect(st.body).toMatchObject({ available: true, configured: true, state: 'approved' });

        const lu = await h.call('GET', '/api/world/last-uplink', { host: 'localhost:4747' }, addr);
        expect(lu.status).toBe(200);
        expect(lu.body).toMatchObject({ bytes: 42 });

        const acc = await h.call('GET', '/api/access', { host: 'localhost:4747' }, addr);
        expect(acc.status).toBe(200);
        expect(acc.body).toMatchObject({ local: true, world: true });

        const srv = await h.call('GET', '/api/server-settings', { host: 'localhost:4747' }, addr);
        expect(srv.status).toBe(200);
        expect(srv.body).toMatchObject({ docker: false, settings: [] });
      }
    } finally {
      h.cleanup();
    }
  });

  it('modo Docker preserva o comportamento atual quando o peer é o gateway da rede (#51 no backlog)', async () => {
    const h = makeHarness({ inDocker: true, terminal: false });
    try {
      const st = await h.call('GET', '/api/world/status', { host: '127.0.0.1:4747' }, '172.18.0.1');
      expect(st.status).toBe(200);
      expect(st.body).toMatchObject({ available: false, configured: true, state: 'approved', lastError: 'terminal_off' });

      const acc = await h.call('GET', '/api/access', { host: '127.0.0.1:4747' }, '172.18.0.1');
      expect(acc.status).toBe(200);
      expect(acc.body).toMatchObject({ local: true, world: false });

      const srv = await h.call('GET', '/api/server-settings', { host: '127.0.0.1:4747' }, '172.18.0.1');
      expect(srv.status).toBe(200);
      expect(srv.body).toMatchObject({ docker: true, settings: [] });
    } finally {
      h.cleanup();
    }
  });
});
