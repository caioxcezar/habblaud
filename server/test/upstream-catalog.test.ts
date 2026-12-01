// scripts/upstream-catalog.ts e o próprio docs/upstream/catalog.json (regras em docs/upstream/README.md).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOG_PATH, formatCatalog, validateCatalog } from '../../scripts/upstream-catalog';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const UP = 'https://github.com/marmottajr/habblaud';
const FORK = 'https://github.com/caioxcezar/habblaud';

function item(n: number, extra: Record<string, unknown> = {}) {
  return {
    number: n,
    upstream: { type: 'pr', title: `PR ${n}`, url: `${UP}/pull/${n}`, author: 'x', state: 'open', merged: false, headSha: SHA_A, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
    analysis: { auditedAt: '2026-12-01', classification: 'APROVADA', priority: 'P1', effort: 'XS', epic: 'E1', microtasks: [] as string[], rationale: 'r' },
    fork: { status: 'Planejado', issues: [], prs: [], commits: [], platforms: {}, pending: [] },
    history: [{ date: '2026-12-01', field: 'classification', from: null, to: 'APROVADA', reason: 'auditoria inicial' }],
    ...extra,
  };
}

function sample() {
  const a = item(10);
  const b = item(20);
  a.analysis.microtasks = ['C1-01'];
  return {
    meta: { schema: 1, upstream: UP, fork: FORK, lastAudit: '2026-12-01T00:00:00Z', upstreamSha: SHA_A, forkSha: SHA_B, audits: ['audits/2026-12-01.md'] },
    microtasks: [{ id: 'C1-01', title: 't', cycle: 1, front: 'CI', priority: 'P1', effort: 'XS', reuse: 'Direto', upstream: [10], dependsOn: [], forkIssues: [`${FORK}/issues/8`], status: 'Issue criada' }],
    items: [b, a],
  };
}

describe('docs/upstream/catalog.json', () => {
  const text = readFileSync(CATALOG_PATH, 'utf8').replace(/\r\n/g, '\n');
  const data = JSON.parse(text);

  it('é válido', () => {
    expect(validateCatalog(data)).toEqual([]);
  });

  it('está na forma canônica (um registro por linha)', () => {
    expect(formatCatalog(data)).toBe(text);
  });

  it('cobre um item por número do upstream, com URL completa', () => {
    const numbers = data.items.map((i: { number: number }) => i.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const i of data.items) expect(i.upstream.url).toMatch(/^https:\/\/github\.com\/marmottajr\/habblaud\/(pull|issues)\/\d+$/);
  });
});

describe('formatCatalog', () => {
  it('ordena itens por número e é idempotente', () => {
    const once = formatCatalog(sample());
    expect(once.indexOf('"number":10')).toBeLessThan(once.indexOf('"number":20'));
    expect(formatCatalog(JSON.parse(once))).toBe(once);
  });

  it('mudanças em itens diferentes caem em linhas diferentes (o Git mescla sem conflito)', () => {
    const base = formatCatalog(sample());
    const s1 = sample();
    s1.items[1].fork.status = 'Em desenvolvimento';
    const s2 = sample();
    s2.items[0].fork.status = 'Adiado';
    const changed = (other: string) => {
      const a = base.split('\n');
      const b = other.split('\n');
      return a.map((l, i) => (l === b[i] ? -1 : i)).filter((i) => i >= 0);
    };
    const l1 = changed(formatCatalog(s1));
    const l2 = changed(formatCatalog(s2));
    expect(l1).toHaveLength(1);
    expect(l2).toHaveLength(1);
    expect(l1[0]).not.toBe(l2[0]);
  });
});

describe('validateCatalog', () => {
  it('aceita o exemplo', () => {
    expect(validateCatalog(sample())).toEqual([]);
  });

  it('recusa URL que não bate com o número e o tipo', () => {
    const s = sample();
    s.items[0].upstream.url = `${UP}/issues/20`;
    expect(validateCatalog(s).join('\n')).toMatch(/#20: upstream.url/);
  });

  it('recusa classificação e estado fora da lista', () => {
    const s = sample();
    s.items[0].analysis.classification = 'TALVEZ';
    s.items[0].fork.status = 'Quase';
    const errs = validateCatalog(s).join('\n');
    expect(errs).toMatch(/classificação inválida/);
    expect(errs).toMatch(/fork.status inválido/);
  });

  it('exige que microtarefa e item apontem um para o outro', () => {
    const s = sample();
    s.items[1].analysis.microtasks = [];
    expect(validateCatalog(s).join('\n')).toMatch(/#10: falta C1-01/);
    const t = sample();
    t.items[0].analysis.microtasks = ['C9-99'];
    expect(validateCatalog(t).join('\n')).toMatch(/microtarefa desconhecida C9-99/);
  });

  it('exige PR do fork quando o estado diz que há PR', () => {
    const s = sample();
    s.items[0].fork.status = 'PR aberto';
    expect(validateCatalog(s).join('\n')).toMatch(/sem PR em fork.prs/);
  });

  it('recusa links de issue fora do fork e commits abreviados', () => {
    const s = sample();
    s.items[0].fork.issues = [`${UP}/issues/1`] as never;
    s.items[0].fork.commits = ['abc123'] as never;
    const errs = validateCatalog(s).join('\n');
    expect(errs).toMatch(/issue fora do fork/);
    expect(errs).toMatch(/commit deve ser um SHA completo/);
  });
});
