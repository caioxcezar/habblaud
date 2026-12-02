import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountInfo, OfficeSnapshot, SourceInfo } from '../../shared/types';
import { AccountsService } from '../accounts/service';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { tempDir } from '../test/fixtures';
import { createApiHandler } from './app';
import { createLocalViewer, folderName, isLoopbackAddress, redactSnapshot, redactSources } from './privacy';
import { Hub } from './sse';

setQuiet(true);

const ACCOUNT: AccountInfo = {
  id: '.claude',
  short: 'C',
  name: 'Conta C',
  email: 'pessoa@example.com',
  organization: 'Empresa Exemplo',
  plan: 'Max',
  color: '#5cc97b',
  configDir: '/Users/pessoa/.claude',
  sessions: 1,
  usageStatus: 'disabled',
};
const SOURCE: SourceInfo = { label: '.claude', path: '/Users/pessoa/.claude/projects', sessions: 1, ok: true };

/** Requisição falsa: só o que a regra de privacy.ts olha (endereço de quem conecta e cabeçalhos). */
function fakeReq(remoteAddress: string | undefined, host = '127.0.0.1:4747'): http.IncomingMessage {
  return { socket: { remoteAddress }, headers: { host } } as unknown as http.IncomingMessage;
}

describe('privacy: redação do snapshot', () => {
  it('folderName: última pasta, com barra normal ou invertida', () => {
    expect(folderName('/Users/pessoa/.claude')).toBe('.claude');
    expect(folderName('/Users/pessoa/.claude/projects/')).toBe('projects');
    expect(folderName('C:\\Users\\pessoa\\.claude')).toBe('.claude');
    expect(folderName('/claude/.claude/projects')).toBe('projects');
    expect(folderName('')).toBe('');
  });

  it('omite e-mail e organização e reduz configDir e sources[].path, sem mexer no original', () => {
    const snap = { rev: 1, accounts: [ACCOUNT], meta: { sources: [SOURCE], demo: false } } as unknown as OfficeSnapshot;
    const out = redactSnapshot(snap);
    expect(out.accounts[0]).not.toHaveProperty('email');
    expect(out.accounts[0]).not.toHaveProperty('organization');
    expect(out.accounts[0]).toMatchObject({ id: '.claude', name: 'Conta C', plan: 'Max', configDir: '.claude', sessions: 1 });
    expect(out.meta.sources[0]).toEqual({ ...SOURCE, path: 'projects' });
    expect(out.meta.demo).toBe(false);
    expect(JSON.stringify(out)).not.toContain('pessoa');
    // o original segue intacto (o mesmo snapshot vai completo para quem é local)
    expect(snap.accounts[0].email).toBe('pessoa@example.com');
    expect(snap.meta.sources[0].path).toBe('/Users/pessoa/.claude/projects');
  });

  it('redactSources reduz só o caminho', () => {
    expect(redactSources([SOURCE, { ...SOURCE, label: 'x', path: 'C:\\a\\b', ok: false, error: 'falhou' }])).toEqual([
      { ...SOURCE, path: 'projects' },
      { ...SOURCE, label: 'x', path: 'b', ok: false, error: 'falhou' },
    ]);
  });
});

describe('privacy: quem é local', () => {
  it('isLoopbackAddress: 127.x, ::1 e ::ffff:127.x', () => {
    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) expect(isLoopbackAddress(a)).toBe(true);
    for (const a of [undefined, '', '192.168.0.10', '::ffff:10.0.0.2', '172.18.0.1', 'fe80::1']) expect(isLoopbackAddress(a)).toBe(false);
  });

  it('Node: só conexões do loopback; o Host forjado não muda nada', () => {
    const local = createLocalViewer({ inDocker: false, dockerBindLoopback: false });
    expect(local(fakeReq('127.0.0.1'))).toBe(true);
    expect(local(fakeReq('::1', 'localhost:4747'))).toBe(true);
    expect(local(fakeReq('192.168.0.20', '127.0.0.1:4747'))).toBe(false);
    expect(local(fakeReq('192.168.0.20', 'localhost'))).toBe(false);
    // e o contrário: do loopback, mesmo com Host de rede, continua local
    expect(local(fakeReq('127.0.0.1', '192.168.0.5:4747'))).toBe(true);
  });

  it('Docker: vale onde a porta foi publicada (o peer é o gateway da rede)', () => {
    const bound = createLocalViewer({ inDocker: true, dockerBindLoopback: true });
    const exposed = createLocalViewer({ inDocker: true, dockerBindLoopback: false });
    expect(bound(fakeReq('172.18.0.1'))).toBe(true);
    expect(exposed(fakeReq('172.18.0.1'))).toBe(false);
    expect(exposed(fakeReq('172.18.0.1', 'localhost:4747'))).toBe(false);
  });

  it('a porta remota nunca é local, nem do loopback (Tailscale chega pelo loopback)', () => {
    const remote = (req: http.IncomingMessage) => req.headers.host === 'remoto';
    const node = createLocalViewer({ inDocker: false, dockerBindLoopback: false, isRemote: remote });
    const docker = createLocalViewer({ inDocker: true, dockerBindLoopback: true, isRemote: remote });
    expect(node(fakeReq('127.0.0.1', 'remoto'))).toBe(false);
    expect(docker(fakeReq('172.18.0.1', 'remoto'))).toBe(false);
    expect(node(fakeReq('127.0.0.1'))).toBe(true);
  });
});

/**
 * Servidor de verdade (todas as conexões chegam pelo loopback): o "aparelho da rede" é simulado por um cabeçalho de
 * teste na regra fullView. A regra real (endereço de quem conecta) está nos testes de createLocalViewer acima.
 */
describe('privacy: snapshot, stream e health para quem não é local', () => {
  let base = '';
  let office: Office;
  let hub: Hub;
  let server: http.Server;
  let cleanup: () => void;
  const fullView = (req: http.IncomingMessage) => req.headers['x-teste-rede'] !== '1';
  const LAN = { 'x-teste-rede': '1' };

  beforeEach(async () => {
    const tmp = tempDir();
    cleanup = tmp.cleanup;
    const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => undefined });
    office = new Office({
      names: new NameStore(null),
      version: '9.9.9',
      startedAt: Date.now(),
      accounts: () => [ACCOUNT],
      sources: () => [SOURCE],
      accountName: () => undefined,
    });
    hub = new Hub(office, { throttleMs: 10, fullView });
    hub.start();
    const api = createApiHandler({ office, hub, accounts, sources: () => [SOURCE], version: '9.9.9', inDocker: false, fullView });
    server = http.createServer((req, res) => {
      if (!api(req, res, new URL(req.url ?? '/', 'http://x'))) res.end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    hub.stop();
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    cleanup();
  });

  const getJson = async (path: string, headers: Record<string, string> = {}) => (await (await fetch(`${base}${path}`, { headers })).json()) as Record<string, unknown>;

  it('GET /api/snapshot: completo para quem é local, reduzido para o resto', async () => {
    const full = (await getJson('/api/snapshot')) as unknown as OfficeSnapshot;
    expect(full.accounts[0]).toMatchObject({ email: 'pessoa@example.com', organization: 'Empresa Exemplo', configDir: '/Users/pessoa/.claude' });
    expect(full.meta.sources[0].path).toBe('/Users/pessoa/.claude/projects');
    const lan = (await getJson('/api/snapshot', LAN)) as unknown as OfficeSnapshot;
    expect(lan.accounts[0]).not.toHaveProperty('email');
    expect(lan.accounts[0]).not.toHaveProperty('organization');
    expect(lan.accounts[0].configDir).toBe('.claude');
    expect(lan.meta.sources[0].path).toBe('projects');
    expect(lan.agents).toEqual(full.agents);
  });

  it('GET /api/health: caminhos das fontes reduzidos para quem não é local', async () => {
    expect(((await getJson('/api/health')).sources as SourceInfo[])[0].path).toBe('/Users/pessoa/.claude/projects');
    expect(((await getJson('/api/health', LAN)).sources as SourceInfo[])[0].path).toBe('projects');
  });

  it('GET /api/stream: cada cliente recebe a sua versão, na conexão e nas atualizações', async () => {
    const open = (headers: Record<string, string>) => {
      const snaps: OfficeSnapshot[] = [];
      let buf = '';
      const req = http.get(`${base}/api/stream`, { headers }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          buf += c;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const m = /^event: snapshot\ndata: (.*)$/s.exec(block);
            if (m) snaps.push(JSON.parse(m[1]) as OfficeSnapshot);
          }
        });
      });
      return { snaps, close: () => req.destroy() };
    };
    const local = open({});
    const lan = open(LAN);
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(ok()).toBe(true);
    };
    await until(() => local.snaps.length >= 1 && lan.snaps.length >= 1);
    office.addMain({ id: '.claude:1', account: '.claude', sessionId: 's1', cwd: '/p/loja', role: 'Agente principal', startedAt: Date.now(), status: 'working' });
    await until(() => local.snaps.length >= 2 && lan.snaps.length >= 2);
    for (const s of local.snaps) expect(s.accounts[0].email).toBe('pessoa@example.com');
    for (const s of lan.snaps) {
      expect(s.accounts[0]).not.toHaveProperty('email');
      expect(s.meta.sources[0].path).toBe('projects');
      expect(JSON.stringify(s)).not.toContain('/Users/pessoa');
    }
    expect(lan.snaps[1].agents.map((a) => a.id)).toEqual(['.claude:1']);
    local.close();
    lan.close();
  });
});
