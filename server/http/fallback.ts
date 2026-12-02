// Quem atende o que não é /api na porta remota (celular com login, http/remote.ts). No modo dev, a porta local usa o
// middleware do Vite, que serve o código-fonte do projeto (/@fs/..., /src/..., /@vite/client). A porta remota fica na
// rede, então só reaproveita o Vite com HABBLAUD_DEV_EXPOSE (a mesma opção que deixa o dev escutar fora do loopback);
// sem ela, serve só o build de produção (dist/client) e, sem build, responde 503 explicando o que fazer.
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { tr } from '../../shared/i18n';
import { createStaticHandler } from './static';

export type Fallback = (req: IncomingMessage, res: ServerResponse, url: URL) => void;

export interface RemoteFallbackOptions {
  /** `--dev`: o fallback da porta local é o Vite. */
  dev: boolean;
  /** HABBLAUD_DEV_EXPOSE ligada: o dev pode servir o código-fonte para a rede. */
  devExpose: boolean;
  /** O fallback da porta local (Vite no dev, dist/client em produção). */
  local: Fallback;
  /** Pasta do build do cliente (dist/client). */
  distDir: string;
}

export function createRemoteFallback(opts: RemoteFallbackOptions): Fallback {
  if (!opts.dev || opts.devExpose) return opts.local;
  const serveStatic = createStaticHandler(opts.distDir);
  const index = join(opts.distDir, 'index.html');
  return (req, res, url) => {
    if (existsSync(index)) return serveStatic(req, res, url.pathname);
    req.resume();
    const body = `${tr('No modo dev, a porta remota não serve o código-fonte (Vite) sem HABBLAUD_DEV_EXPOSE=1. Rode npm run build para ela usar o build de produção, ou use npm start.')}\n`;
    res.writeHead(503, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  };
}
