// O que o escritório mostra a quem não é do próprio computador (aparelho da rede com HABBLAUD_HOST/HABBLAUD_BIND
// abertos, ou a porta do acesso remoto): o mesmo snapshot, sem os metadados que não servem para ver o escritório de
// fora e que identificam a pessoa ou a máquina.
//   - accounts[].email e accounts[].organization: omitidos;
//   - accounts[].configDir e sources[].path: só o nome da última pasta (sem /Users/<nome>/...).
// Quem decide quem é local é o endereço de quem conecta (ou, no Docker, onde a porta foi publicada), nunca o cabeçalho
// Host, que o cliente escolhe.
import type { IncomingMessage } from 'node:http';
import type { AccountInfo, OfficeSnapshot, SourceInfo } from '../../shared/types';

/** Conexão vinda do próprio computador (127.x, ::1 ou ::ffff:127.x). */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/i, '');
  return a === '::1' || /^127\./.test(a);
}

/** Último segmento de um caminho (barra normal ou invertida), sem barras no fim; vazio continua vazio. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function redactAccount(a: AccountInfo): AccountInfo {
  const { email: _email, organization: _organization, ...rest } = a;
  return { ...rest, configDir: folderName(a.configDir) };
}

export function redactSources(sources: SourceInfo[]): SourceInfo[] {
  return sources.map((s) => ({ ...s, path: folderName(s.path) }));
}

/** Cópia do snapshot para quem não é local (o original não muda). */
export function redactSnapshot(snap: OfficeSnapshot): OfficeSnapshot {
  return {
    ...snap,
    accounts: snap.accounts.map(redactAccount),
    meta: { ...snap.meta, sources: redactSources(snap.meta.sources) },
  };
}

export interface LocalViewerOptions {
  /** Rodando no Docker: o peer visto pelo container é o gateway da rede, então vale onde a porta foi publicada. */
  inDocker: boolean;
  /** Só no Docker: HABBLAUD_BIND em loopback (a porta publicada só no próprio computador). */
  dockerBindLoopback: boolean;
  /** Conexão chegou pela porta do acesso remoto (http/remote.ts). */
  isRemote?: (req: IncomingMessage) => boolean;
}

/**
 * Quem recebe o snapshot completo: nunca a porta remota; no modo Node, só conexões do loopback; no Docker, todo mundo
 * da porta local quando ela foi publicada só no próprio computador, e ninguém quando foi aberta para a rede.
 */
export function createLocalViewer(opts: LocalViewerOptions): (req: IncomingMessage) => boolean {
  return (req) => {
    if (opts.isRemote?.(req)) return false;
    if (opts.inDocker) return opts.dockerBindLoopback;
    return isLoopbackAddress(req.socket.remoteAddress);
  };
}
