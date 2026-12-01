// Catálogo das contribuições do upstream (docs/upstream/catalog.json): confere o formato e grava a forma canônica.
// Uso: npx tsx scripts/upstream-catalog.ts check   (falha com a lista de problemas)
//      npx tsx scripts/upstream-catalog.ts format  (regrava em forma canônica: um registro por linha)
// Regras do catálogo: docs/upstream/README.md. Ferramenta de manutenção, sem dependências.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CATALOG_PATH = join(import.meta.dirname, '..', 'docs', 'upstream', 'catalog.json');

export const CLASSIFICATIONS = ['APROVADA', 'ADAPTAR', 'JÁ ATENDIDA', 'DISCUTIR', 'DESCARTAR'] as const;
export const STATUSES = [
  'Não planejado',
  'Planejado',
  'Issue criada',
  'Em desenvolvimento',
  'PR aberto',
  'Em revisão',
  'Parcialmente incorporado',
  'Incorporado',
  'Validado',
  'Adiado',
  'Descartado',
] as const;
export const PLATFORM_CHECKS = ['real', 'automatizado', 'estático', 'pendente'] as const;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

// Ordem das chaves na forma canônica; chaves desconhecidas vão ao fim, em ordem alfabética.
const KEY_ORDER: Record<string, string[]> = {
  catalog: ['meta', 'microtasks', 'items'],
  meta: ['schema', 'upstream', 'fork', 'lastAudit', 'upstreamSha', 'forkSha', 'audits', 'tracker'],
  microtask: ['id', 'title', 'cycle', 'front', 'priority', 'effort', 'reuse', 'upstream', 'dependsOn', 'forkIssues', 'forkPrs', 'status'],
  item: ['number', 'upstream', 'analysis', 'decisions', 'fork', 'history'],
  upstream: ['type', 'title', 'url', 'author', 'state', 'merged', 'headSha', 'createdAt', 'updatedAt'],
  analysis: ['auditedAt', 'classification', 'priority', 'effort', 'epic', 'microtasks', 'dependsOn', 'competing', 'evidence', 'rationale'],
  fork: ['status', 'issues', 'prs', 'commits', 'reused', 'adapted', 'discarded', 'platforms', 'pending'],
  history: ['date', 'field', 'from', 'to', 'reason'],
  decision: ['date', 'text'],
};

function ordered(o: Obj, kind: string): Obj {
  const order = KEY_ORDER[kind] ?? [];
  const keys = [...order.filter((k) => k in o), ...Object.keys(o).filter((k) => !order.includes(k)).sort()];
  const out: Obj = {};
  for (const k of keys) {
    const v = o[k];
    const child = kind === 'item' && (k === 'upstream' || k === 'analysis' || k === 'fork') ? k : undefined;
    if (child && v && typeof v === 'object' && !Array.isArray(v)) out[k] = ordered(v, child);
    else if (kind === 'item' && k === 'history' && Array.isArray(v)) out[k] = v.map((h) => (isObj(h) ? ordered(h, 'history') : h));
    else if (kind === 'item' && k === 'decisions' && Array.isArray(v)) out[k] = v.map((d) => (isObj(d) ? ordered(d, 'decision') : d));
    else out[k] = v;
  }
  return out;
}

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Forma canônica: `meta` indentado; cada microtarefa e cada item numa linha só, itens em ordem de número e
 * microtarefas em ordem de id. Assim, agentes que mexem em itens diferentes alteram linhas diferentes e o Git mescla
 * sem conflito.
 */
export function formatCatalog(catalog: Obj): string {
  const c = ordered(catalog, 'catalog');
  const meta = isObj(c.meta) ? ordered(c.meta, 'meta') : c.meta;
  const microtasks = (Array.isArray(c.microtasks) ? c.microtasks : [])
    .map((m) => (isObj(m) ? ordered(m, 'microtask') : m))
    .sort((a, b) => String(isObj(a) ? a.id : '').localeCompare(String(isObj(b) ? b.id : ''), 'en', { numeric: true }));
  const items = (Array.isArray(c.items) ? c.items : [])
    .map((i) => (isObj(i) ? ordered(i, 'item') : i))
    .sort((a, b) => Number(isObj(a) ? a.number : 0) - Number(isObj(b) ? b.number : 0));
  const lines = (arr: Json[]) => (arr.length ? `[\n${arr.map((x) => `    ${JSON.stringify(x)}`).join(',\n')}\n  ]` : '[]');
  const metaText = JSON.stringify(meta, null, 2).replace(/\n/g, '\n  ');
  return `{\n  "meta": ${metaText},\n  "microtasks": ${lines(microtasks)},\n  "items": ${lines(items)}\n}\n`;
}

const SHA = /^[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MT_ID = /^C\d-\d{2}$/;

/** Problemas de formato e de consistência; lista vazia = catálogo válido. */
export function validateCatalog(catalog: unknown): string[] {
  const errs: string[] = [];
  if (!isObj(catalog)) return ['o catálogo não é um objeto'];
  const meta = catalog.meta;
  if (!isObj(meta)) errs.push('meta ausente');
  else {
    if (meta.schema !== 1) errs.push('meta.schema deve ser 1');
    for (const k of ['upstream', 'fork', 'lastAudit']) if (typeof meta[k] !== 'string') errs.push(`meta.${k} ausente`);
    for (const k of ['upstreamSha', 'forkSha']) if (typeof meta[k] !== 'string' || !SHA.test(meta[k] as string)) errs.push(`meta.${k} deve ser um SHA completo`);
  }
  const upstreamUrl = isObj(meta) && typeof meta.upstream === 'string' ? meta.upstream : '';
  const forkUrl = isObj(meta) && typeof meta.fork === 'string' ? meta.fork : '';

  const microtasks = Array.isArray(catalog.microtasks) ? catalog.microtasks : (errs.push('microtasks deve ser uma lista'), []);
  const items = Array.isArray(catalog.items) ? catalog.items : (errs.push('items deve ser uma lista'), []);

  const mtIds = new Set<string>();
  for (const m of microtasks) {
    if (!isObj(m) || typeof m.id !== 'string' || !MT_ID.test(m.id)) {
      errs.push(`microtarefa com id inválido: ${JSON.stringify(isObj(m) ? m.id : m)}`);
      continue;
    }
    if (mtIds.has(m.id)) errs.push(`microtarefa repetida: ${m.id}`);
    mtIds.add(m.id);
    if (typeof m.status !== 'string' || !(STATUSES as readonly string[]).includes(m.status)) errs.push(`${m.id}: status inválido`);
    for (const u of asStrings(m.forkIssues)) if (!u.startsWith(`${forkUrl}/issues/`)) errs.push(`${m.id}: forkIssues fora do fork: ${u}`);
    for (const u of asStrings(m.forkPrs)) if (!u.startsWith(`${forkUrl}/pull/`)) errs.push(`${m.id}: forkPrs fora do fork: ${u}`);
  }

  const numbers = new Set<number>();
  const itemMts = new Map<number, string[]>();
  for (const it of items) {
    if (!isObj(it) || typeof it.number !== 'number') {
      errs.push('item sem número');
      continue;
    }
    const n = it.number;
    const at = `#${n}`;
    if (numbers.has(n)) errs.push(`${at}: repetido`);
    numbers.add(n);
    const up = it.upstream;
    if (!isObj(up)) errs.push(`${at}: upstream ausente`);
    else {
      if (up.type !== 'pr' && up.type !== 'issue') errs.push(`${at}: upstream.type inválido`);
      const want = `${upstreamUrl}/${up.type === 'pr' ? 'pull' : 'issues'}/${n}`;
      if (up.url !== want) errs.push(`${at}: upstream.url deve ser ${want}`);
      if (up.type === 'pr' && up.headSha !== null && (typeof up.headSha !== 'string' || !SHA.test(up.headSha))) errs.push(`${at}: headSha deve ser um SHA completo ou null`);
      if (typeof up.title !== 'string' || !up.title) errs.push(`${at}: upstream.title ausente`);
    }
    const an = it.analysis;
    if (!isObj(an)) errs.push(`${at}: analysis ausente`);
    else {
      if (typeof an.classification !== 'string' || !(CLASSIFICATIONS as readonly string[]).includes(an.classification)) errs.push(`${at}: classificação inválida`);
      if (typeof an.auditedAt !== 'string' || !DATE.test(an.auditedAt)) errs.push(`${at}: analysis.auditedAt deve ser AAAA-MM-DD`);
      const mts = asStrings(an.microtasks);
      for (const id of mts) if (!mtIds.has(id)) errs.push(`${at}: microtarefa desconhecida ${id}`);
      itemMts.set(n, mts);
    }
    const fork = it.fork;
    if (!isObj(fork)) errs.push(`${at}: fork ausente`);
    else {
      if (typeof fork.status !== 'string' || !(STATUSES as readonly string[]).includes(fork.status)) errs.push(`${at}: fork.status inválido`);
      for (const u of asStrings(fork.issues)) if (!u.startsWith(`${forkUrl}/issues/`)) errs.push(`${at}: issue fora do fork: ${u}`);
      for (const u of asStrings(fork.prs)) if (!u.startsWith(`${forkUrl}/pull/`)) errs.push(`${at}: PR fora do fork: ${u}`);
      for (const c of asStrings(fork.commits)) if (!SHA.test(c)) errs.push(`${at}: commit deve ser um SHA completo: ${c}`);
      if (isObj(fork.platforms)) {
        for (const [p, v] of Object.entries(fork.platforms)) if (typeof v !== 'string' || !(PLATFORM_CHECKS as readonly string[]).includes(v)) errs.push(`${at}: plataforma ${p} com valor inválido`);
      }
      if ((fork.status === 'PR aberto' || fork.status === 'Em revisão') && asStrings(fork.prs).length === 0) errs.push(`${at}: status ${fork.status} sem PR em fork.prs`);
    }
    const hist = Array.isArray(it.history) ? it.history : [];
    if (hist.length === 0) errs.push(`${at}: history vazio`);
    for (const h of hist) if (!isObj(h) || typeof h.date !== 'string' || !DATE.test(h.date) || typeof h.reason !== 'string') errs.push(`${at}: entrada de history inválida`);
  }

  for (const m of microtasks) {
    if (!isObj(m) || typeof m.id !== 'string') continue;
    for (const d of asStrings(m.dependsOn)) if (!mtIds.has(d)) errs.push(`${m.id}: dependência desconhecida ${d}`);
    for (const n of Array.isArray(m.upstream) ? m.upstream : []) {
      if (typeof n !== 'number' || !numbers.has(n)) errs.push(`${m.id}: item do upstream desconhecido ${JSON.stringify(n)}`);
      else if (!(itemMts.get(n) ?? []).includes(m.id)) errs.push(`#${n}: falta ${m.id} em analysis.microtasks`);
    }
  }
  return errs;
}

function asStrings(v: Json | undefined): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function main(argv: string[]): number {
  const [cmd, path = CATALOG_PATH] = argv;
  if (cmd !== 'check' && cmd !== 'format') {
    console.log('Uso: npx tsx scripts/upstream-catalog.ts <check|format> [caminho do catalog.json]');
    return cmd === '-h' || cmd === '--help' ? 0 : 1;
  }
  const text = readFileSync(path, 'utf8');
  let data: Obj;
  try {
    data = JSON.parse(text) as Obj;
  } catch (err) {
    console.error(`✗ JSON inválido em ${path}: ${(err as Error).message}`);
    return 1;
  }
  const errs = validateCatalog(data);
  if (cmd === 'format') {
    writeFileSync(path, formatCatalog(data));
    console.log(`✓ ${path} regravado na forma canônica.`);
  } else if (formatCatalog(data) !== text.replace(/\r\n/g, '\n')) {
    errs.push('o arquivo não está na forma canônica: rode npx tsx scripts/upstream-catalog.ts format');
  }
  for (const e of errs) console.error(`✗ ${e}`);
  if (errs.length) return 1;
  if (cmd === 'check') console.log(`✓ Catálogo válido: ${Array.isArray(data.items) ? data.items.length : 0} itens, ${Array.isArray(data.microtasks) ? data.microtasks.length : 0} microtarefas.`);
  return 0;
}

if (process.argv[1] && /upstream-catalog\.ts$/.test(process.argv[1])) process.exitCode = main(process.argv.slice(2));
