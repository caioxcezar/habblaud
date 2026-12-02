// Arquivos das entregas: o que pode ser mostrado no escritório. Só arquivos que o próprio agente entregou (o servidor
// só pede caminhos que estão numa entrega) e, mesmo assim, só tipos de ver (imagem, PDF, vídeo, página, texto) e nunca
// algo com cara de segredo (.ssh, .env, chaves, credenciais...). Quem lê é o servidor (modo Node, ou pasta montada no
// Docker) ou o auxiliar do host (scripts/codex-bridge.ts), que confere tudo de novo antes de ler.
// Node puro e sem dependências: também é importado pelo auxiliar do host (via tsx).
import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { DeliveryAttachmentKind } from '../../shared/types';
import { tr } from '../../shared/i18n';

export const DELIVERY_FILE_MAX_BYTES = 25 * 1024 * 1024;

const TYPES: Readonly<Record<string, { kind: DeliveryAttachmentKind; type: string }>> = {
  png: { kind: 'image', type: 'image/png' },
  jpg: { kind: 'image', type: 'image/jpeg' },
  jpeg: { kind: 'image', type: 'image/jpeg' },
  gif: { kind: 'image', type: 'image/gif' },
  webp: { kind: 'image', type: 'image/webp' },
  svg: { kind: 'image', type: 'image/svg+xml' },
  pdf: { kind: 'pdf', type: 'application/pdf' },
  mp4: { kind: 'video', type: 'video/mp4' },
  mov: { kind: 'video', type: 'video/quicktime' },
  webm: { kind: 'video', type: 'video/webm' },
  html: { kind: 'page', type: 'text/html; charset=utf-8' },
  htm: { kind: 'page', type: 'text/html; charset=utf-8' },
  md: { kind: 'text', type: 'text/plain; charset=utf-8' },
  txt: { kind: 'text', type: 'text/plain; charset=utf-8' },
  csv: { kind: 'text', type: 'text/plain; charset=utf-8' },
  log: { kind: 'text', type: 'text/plain; charset=utf-8' },
  xlsx: { kind: 'file', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  docx: { kind: 'file', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pptx: { kind: 'file', type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  zip: { kind: 'file', type: 'application/zip' },
};

/** Pastas e nomes que nunca saem, mesmo que um agente os "entregue" (texto injetado num transcript, por exemplo). */
const SECRET_DIRS = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.config\/gh|\.config\/gcloud|Keychains|\.habblaud\/remote-tls)(\/|$)/i;
const SECRET_PREFIX = /^(?:\.env|id_[a-z0-9]+)/i;
const SECRET_EXTENSIONS = /\.(?:pem|key|p12|pfx|keystore|jks|kdbx)(?:\.|$)/i;
// Mantém a proteção antiga por trecho, inclusive em nomes compostos.
const SECRET_ANYWHERE = /secret|segredo|credential|credencia(?:l|is)|password|senha|token/i;
const PASSWORD_WORD = /(?:^|[^\p{L}\p{M}])contraseñas?(?=$|[^\p{L}\p{M}])/iu;
const SECRET_STEM = /^(?:(?:(?:api|access|private)[ _-]?)?keys?|chaves?|claves?|cofres?)$/iu;
const AUTH_CONFIG = /^auth\.(?:json|ya?ml)(?:\.|$)/i;

/** Último trecho do nome com cara de segredo? `api_key.txt`, `credenciais.csv`, `id_ed25519.png`, `tokens.xlsx`... */
function secretNameProblem(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  // Retira só a extensão de visualização. O restante preserva todos os componentes do nome.
  const stem = base.slice(0, base.lastIndexOf('.')).normalize('NFC');
  return SECRET_PREFIX.test(base) || SECRET_ANYWHERE.test(base) || SECRET_EXTENSIONS.test(stem)
    || PASSWORD_WORD.test(stem) || SECRET_STEM.test(stem) || AUTH_CONFIG.test(stem);
}

export function extensionOf(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Tipo de visualização e Content-Type, ou undefined se a extensão não é de ver. */
export function fileType(path: string): { kind: DeliveryAttachmentKind; type: string } | undefined {
  const ext = extensionOf(path);
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : undefined;
}

/** Valida a raiz na plataforma indicada, antes de qualquer normalização que apague segmentos. */
function slashed(path: string, platform: NodeJS.Platform): string | undefined {
  const p = path.replace(/\\/g, '/');
  if (p.includes('\0') || /(^|\/)\.\.(\/|$)/.test(p)) return undefined;
  if (platform !== 'win32') return path.startsWith('/') && !p.startsWith('//') ? p : undefined;
  // A unidade precisa estar explícita. Caminhos de rede, dispositivos e fluxos alternativos ficam fora.
  if (!/^[a-z]:\/(?!\/)/i.test(p) || p.slice(2).includes(':')) return undefined;
  const segments = p.slice(3).split('/');
  if (segments.some((part) => part !== '.' && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)))) {
    return undefined;
  }
  return p;
}

/** Motivo para NÃO mostrar o caminho (só olhando o texto), ou undefined. */
export function pathProblem(path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const p = slashed(path, platform);
  if (!p) return tr('caminho inválido');
  if (!fileType(p)) return tr('tipo de arquivo que não se mostra aqui');
  if (SECRET_DIRS.test(posix.normalize(p)) || secretNameProblem(p)) return tr('arquivo protegido');
  return undefined;
}

/**
 * No Windows o caminho real vem do sistema (realpath nativo): só ele desfaz o nome curto ("SSH~1" no lugar de ".ssh") e
 * devolve as letras como estão no disco. O do Node devolve o texto como chegou, e a segunda conferência não veria nada.
 */
const DISK = { realpath: (p: string): string => (process.platform === 'win32' ? realpathSync.native(p) : realpathSync(p)), stat: statSync };

/** Confere no disco (links resolvidos, tamanho, arquivo comum). Devolve o caminho real ou o motivo. */
export function checkFile(
  path: string,
  fs: { realpath(p: string): string; stat(p: string): { isFile(): boolean; size: number } } = DISK,
  platform: NodeJS.Platform = process.platform,
): { path: string; size: number } | { error: string } {
  const bad = pathProblem(path, platform);
  if (bad) return { error: bad };
  try {
    const real = fs.realpath(path);
    const realBad = pathProblem(real, platform);
    if (realBad) return { error: realBad };
    const st = fs.stat(real);
    if (!st.isFile()) return { error: tr('não é um arquivo') };
    if (st.size > DELIVERY_FILE_MAX_BYTES) return { error: tr('arquivo grande demais para ver aqui') };
    return { path: real, size: st.size };
  } catch {
    return { error: tr('arquivo não encontrado') };
  }
}

/** Pastas temporárias onde os agentes guardam rascunhos e prints (a do sistema e as de sempre no macOS e no Linux). */
export function tempRoots(): string[] {
  const out = new Set<string>(['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']);
  try {
    out.add(DISK.realpath(tmpdir()));
  } catch {
    out.add(tmpdir());
  }
  return [...out];
}

/**
 * O arquivo (caminho real) está numa pasta que o auxiliar do host pode ler: uma pasta de projeto que alguma conta do
 * Claude Code conhece (ela, ou uma acima dela, tem <conta>/projects/<pasta codificada>) ou uma das `roots` (pastas
 * temporárias, anexos do Habblaud). Assim um pedido vindo do container não alcança o resto do computador.
 */
export function insideKnownFolder(
  path: string,
  opts: { accountDirs: readonly string[]; roots: readonly string[]; exists?: (p: string) => boolean },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!slashed(path, platform)) return false;
  const { dirname, join, normalize, parse, sep } = platform === 'win32' ? win32 : posix;
  const target = normalize(path);
  // Pastas NTFS podem distinguir maiúsculas. Só a letra da unidade pode variar na comparação.
  const foldDrive = (p: string) => platform === 'win32' ? p.replace(/^[a-z]:/i, (drive) => drive.toLowerCase()) : p;
  if (opts.roots.some((r) => {
    if (!slashed(r, platform)) return false;
    const root = foldDrive(normalize(r));
    const prefix = root.endsWith(sep) ? root : root + sep;
    return foldDrive(target).startsWith(prefix);
  })) return true;
  const exists = opts.exists ?? existsSync;
  // Mesma codificação de sources/watcher.ts (encodeCwd): todo caractere não alfanumérico vira "-".
  const root = parse(target).root;
  for (let dir = dirname(target); dir.slice(root.length).includes(sep); dir = dirname(dir)) {
    const encoded = dir.replace(/[^a-zA-Z0-9]/g, '-');
    if (opts.accountDirs.some((acc) => exists(join(acc, 'projects', encoded)))) return true;
  }
  return false;
}
