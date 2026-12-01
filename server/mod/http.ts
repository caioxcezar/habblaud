// Rotas locais de instalação e gerenciamento dos plugins do Claude Code (ModService, server/mod/service.ts):
//   GET  /api/mod/status      estado do Claude Code, das contas e dos plugins empacotados
//   POST /api/mod/install     {permissions?, messages?, claudeCmd?}: copia para pasta estável e instala os plugins
//   POST /api/mod/update      {claudeCmd?}: atualiza a pasta estável e os plugins já instalados
//   POST /api/mod/uninstall   {claudeCmd?}: remove os plugins e o marketplace das contas
// Mesma trava do terminal interativo (server/http/pty.ts): só conexões do próprio computador, com Host local,
// Origin da mesma origem, sem sec-fetch-site cross-site/same-site, e JSON nos POST.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModActionRequest } from '../../shared/mod';
import { tr } from '../../shared/i18n';
import { HttpError, readJson, sendJson } from '../http/app';
import { isLoopbackHost } from '../http/guard';
import { ModBusyError, type ModService } from './service';

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return a === '::1' || a.startsWith('127.');
}

/** Motivo da recusa, ou null. */
export function modRequestProblem(req: IncomingMessage): string | null {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return tr('a instalação de plugins só pode ser feita pelo próprio computador');
  const host = req.headers.host;
  if (!isLoopbackHost(host)) return tr('abra o Habblaud por http://localhost para instalar os plugins');
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    let same = false;
    try {
      same = new URL(origin).host.toLowerCase() === String(host).trim().toLowerCase();
    } catch {
      same = false;
    }
    if (!same) return tr('origem não permitida para instalar plugins');
  }
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') return tr('origem não permitida para instalar plugins');
  return null;
}

function parseActionBody(raw: unknown): ModActionRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const b = raw as Record<string, unknown>;
  const out: ModActionRequest = {};
  if (typeof b.permissions === 'boolean') out.permissions = b.permissions;
  if (typeof b.messages === 'boolean') out.messages = b.messages;
  if (typeof b.claudeCmd === 'string') {
    const trimmed = b.claudeCmd.trim();
    if (trimmed.length > 512) throw new HttpError(400, tr('caminho do comando longo demais'));
    if (trimmed) out.claudeCmd = trimmed;
  }
  return out;
}

export function createModRoutes(mod: ModService): (req: IncomingMessage, res: ServerResponse, url: URL) => void {
  const fail = (res: ServerResponse, err: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError || err instanceof ModBusyError) sendJson(res, err.status, { error: err.message });
    else sendJson(res, 500, { error: tr('erro interno') });
  };
  const notAllowed = (res: ServerResponse, allow: string) => {
    res.setHeader('Allow', allow);
    sendJson(res, 405, { error: tr('método não permitido') });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const problem = modRequestProblem(req);
    if (problem) throw new HttpError(403, problem);
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (path === '/api/mod/status') {
      if (method !== 'GET' && method !== 'HEAD') return notAllowed(res, 'GET');
      const claudeCmd = url.searchParams.get('claude')?.trim() || undefined;
      if (claudeCmd && claudeCmd.length > 512) throw new HttpError(400, tr('caminho do comando longo demais'));
      return sendJson(res, 200, await mod.status(claudeCmd));
    }
    if (path === '/api/mod/install') {
      if (method !== 'POST') return notAllowed(res, 'POST');
      const body = parseActionBody(await readJson(req));
      return sendJson(res, 200, await mod.install(body));
    }
    if (path === '/api/mod/update') {
      if (method !== 'POST') return notAllowed(res, 'POST');
      const body = parseActionBody(await readJson(req));
      return sendJson(res, 200, await mod.update(body));
    }
    if (path === '/api/mod/uninstall') {
      if (method !== 'POST') return notAllowed(res, 'POST');
      const body = parseActionBody(await readJson(req));
      return sendJson(res, 200, await mod.uninstall(body));
    }
    throw new HttpError(404, tr('rota desconhecida'));
  };

  return (req, res, url) => {
    handle(req, res, url).catch((err) => fail(res, err));
  };
}
