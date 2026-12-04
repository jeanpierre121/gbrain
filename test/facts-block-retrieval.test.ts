/**
 * The facts block's retrieval (search/facts-arm.ts, search/fact-relevance.ts):
 * the keyword arm ranks a fact by the rarity-weighted share of the question's
 * terms, so the one fact naming the rare subject beats many facts repeating
 * common words; a fact's validity bound keeps its time of day, so two facts of
 * one day keep their order; a failed fact read reports degraded
 * `facts_unavailable` instead of pages that look complete. PGLite,
 * keyword-only, no network.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { applyQueryArms } from '../src/core/search/query-arms.ts';
import { collectFactCandidates, TERM_DF_CAP } from '../src/core/search/fact-relevance.ts';
import { applyFactSourcePages } from '../src/core/search/facts-arm.ts';
import { factDateHeader } from '../src/core/search/evidence-date.ts';
import { formatBrainMoment } from '../src/core/effective-date.ts';
import type { SearchResult } from '../src/core/types.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

let engine: PGLiteEngine;
let sourceId: string;
let target: number;
const Q = "On 12 Oct 2026, what should the September close do next about Abdulah's provider corrections?";

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  await putPage(engine, sourceId, 'notes/september-close', page('note', 'September close', 'The September close checklist.', 'date: 2026-10-11\n'));
  for (let i = 0; i < 80; i++) {
    await engine.insertFact({ fact: `Open item ${i}: in 2026 the September close remains open; the September close 2026 controls stay open for close.`,
      kind: 'fact', entity_slug: 'companies/rebank', source: 'test', visibility: 'world', valid_from: new Date(`2026-10-${String(10 + (i % 9)).padStart(2, '0')}T09:00:00Z`) }, { source_id: sourceId });
  }
  target = (await engine.insertFact({ fact: 'Juan decided on 12 Oct 2026 to hold all work on Abdulah until later, including his provider corrections.',
    kind: 'fact', entity_slug: 'people/abdulah', source: 'test', visibility: 'world', valid_from: new Date('2026-10-12T13:46:07Z') }, { source_id: sourceId })).id;
  await putPage(engine, sourceId, 'conversations/abdulah-call', page('note', 'Abdulah call', 'Juan put all work on Abdulah on hold.', 'date: 2026-10-12\n'));
  await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'conversations/abdulah-call' WHERE id = $1`, [target]);
}, 120_000);
afterAll(async () => { await engine?.disconnect(); }, 60_000);

const ctx = (e: unknown = engine, meta?: Record<string, unknown>) => ({
  engine: e, config: { engine: 'pglite' }, logger: console, dryRun: false, remote: false, sourceId,
  ...(meta ? { emitResponseMeta: (key: string, value: unknown) => { meta[key] = value; } } : {}),
}) as unknown as OperationContext;
const failingFacts = () => new Proxy(engine, { get(t, key) {
  if (key === 'executeRaw') return (sql: string, params?: unknown[]) => /FROM facts f WHERE/.test(sql) ? Promise.reject(new Error('facts down')) : t.executeRaw(sql, params);
  if (key === 'transaction') return (fn: (tx: unknown) => Promise<unknown>) => t.transaction(tx => fn(new Proxy(tx, { get(tt, k) {
    if (k === 'executeRaw') return (sql: string, params?: unknown[]) => /FROM facts f WHERE|FROM facts f\b/.test(sql) ? Promise.reject(new Error('facts down')) : (tt as PGLiteEngine).executeRaw(sql, params);
    const v = (tt as unknown as Record<PropertyKey, unknown>)[k];
    return typeof v === 'function' ? v.bind(tt) : v;
  } })));
  const value = (t as unknown as Record<PropertyKey, unknown>)[key];
  return typeof value === 'function' ? value.bind(t) : value;
} });
const queryOp = (c: OperationContext) => operationsByName.query!.handler(c, { query: Q, expand: false, use_cache: false, source_id: sourceId, limit: 10, token_budget: 8000 }) as Promise<SearchResult[]>;

describe('facts block retrieval', () => {
  test('source pages and the block share one bounded keyword read', async () => {
    await engine.setConfig('search.fact_source_pages', 'true');
    const reads = spyOn(PGLiteEngine.prototype, 'executeRaw');
    try {
      const rows = await applyQueryArms(engine, { token_budget: 8000 }, Q, [], {
        filtered: false, evidencePlan: false, remote: false, sourceId, queryEmbedding: null, rowCap: async () => 10,
      });
      expect(rows.some(r => r.slug === 'conversations/abdulah-call')).toBe(true);
      expect(rows.some(r => r.fact_id === String(target))).toBe(true);
      const keyword = reads.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('WITH hit AS MATERIALIZED'));
      expect(keyword).toHaveLength(1);
      expect(keyword[0]).toContain(`FROM hit WHERE hit.d @@ q LIMIT ${TERM_DF_CAP}`);
    } finally {
      reads.mockRestore();
      await engine.setConfig('search.fact_source_pages', 'false');
    }
  });

  test('a shared pool preserves the narrower source-page entity window', async () => {
    await putPage(engine, sourceId, 'companies/rebank', page('company', 'Rebank', 'Rebank company.'));
    const collect = (entity: number) => collectFactCandidates(engine, 'Rebank', { sourceId, remote: false, excludePrivate: false },
      null, { depth: { keyword: 2, cosine: 0, entity } });
    const wide = await collect(40);
    const narrow = await collect(20);
    expect(wide.candidates.length).toBeGreaterThan(narrow.candidates.length);
    expect(wide.candidatesAtEntityDepth(20)).toEqual(narrow.candidates);
  });

  test('two cosine reads share one version probe and each uses one settings statement', async () => {
    const [column] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'");
    const vec = new Float32Array(Math.max(3, column!.dims)).fill(1);
    const reads = spyOn(PGLiteEngine.prototype, 'executeRaw');
    try {
      for (let i = 0; i < 2; i++) {
        await collectFactCandidates(engine, Q, { sourceId, remote: false, excludePrivate: false }, vec, {
          depth: { keyword: 5, cosine: 5, entity: 5 }, hnswIterativeScan: 'relaxed_order',
        });
      }
      const sql = reads.mock.calls.map(call => call[0]);
      expect(sql.filter(s => s.includes('SELECT extversion'))).toHaveLength(1);
      expect(sql.filter(s => s.includes('set_config'))).toHaveLength(2);
      expect(sql.filter(s => s.includes('current_setting(name'))).toHaveLength(0);
      await engine.transaction(async outer => {
        await outer.executeRaw("SELECT set_config('hnsw.ef_search', '111', true)");
        await collectFactCandidates(outer, Q, { sourceId, remote: false, excludePrivate: false }, vec, {
          depth: { keyword: 5, cosine: 5, entity: 5 }, hnswIterativeScan: 'relaxed_order',
        });
        expect(await outer.executeRaw("SELECT current_setting('hnsw.ef_search') AS value")).toEqual([{ value: '111' }]);
      });
    } finally { reads.mockRestore(); }
  });

  test('the keyword arm pools the fact holding the rare terms ahead of facts repeating common ones', async () => {
    const pool = await collectFactCandidates(engine, Q, { sourceId, remote: false, excludePrivate: false }, null, { depth: { keyword: 50, cosine: 0, entity: 0 } });
    expect(pool.candidates.map(c => c.id)).toContain(Number(target));
    expect(pool.candidates[0]!.id).toBe(Number(target));
  });

  test('query returns that fact in the facts block, with its time of day', async () => {
    const rows = await queryOp(ctx());
    const row = rows.find(r => r.result_type === 'fact' && r.fact_id === String(target));
    expect(row).toBeDefined();
    expect(row!.chunk_text!.split('\n')[0]).toBe('[observed unknown; valid 2026-10-12 13:46 UTC to unknown]');
  });

  test('a failed fact read reports degraded facts_unavailable and still returns the pages', async () => {
    const meta: Record<string, unknown> = {};
    const rows = await queryOp(ctx(failingFacts(), meta));
    expect(rows.some(r => r.result_type === 'fact')).toBe(false);
    expect(rows.length).toBeGreaterThan(0);
    expect((meta.retrieval as { degraded?: Array<{ stage: string }> }).degraded?.map(d => d.stage)).toContain('facts_unavailable');
    const healthy: Record<string, unknown> = {};
    await queryOp(ctx(engine, healthy));
    expect((healthy.retrieval as { degraded?: Array<{ stage: string }> }).degraded?.map(d => d.stage) ?? []).not.toContain('facts_unavailable');
  });

  test('fact source pages: a failed page read is not a failed fact read; a failed fact read is', async () => {
    let unavailable = 0, pageReads = 0;
    const opts = { sourceId, remote: false, onUnavailable: () => { unavailable++; } };
    const pagesDown = new Proxy(engine, { get(t, key) {
      if (key === 'getChunkWindows') return () => { pageReads++; return Promise.reject(new Error('pages down')); };
      const value = (t as unknown as Record<PropertyKey, unknown>)[key];
      return typeof value === 'function' ? value.bind(t) : value;
    } });
    expect(await applyFactSourcePages(pagesDown, Q, [], opts)).toEqual([]);
    expect([pageReads, unavailable]).toEqual([1, 0]);
    expect(await applyFactSourcePages(failingFacts(), Q, [], opts)).toEqual([]);
    expect(unavailable).toBe(1);
  });
});

describe('fact validity times', () => {
  test('a bound with a time of day keeps it; a day-only bound (midnight UTC) stays a day', () => {
    expect(formatBrainMoment('2026-10-28T16:18:44Z')).toBe('2026-10-28 16:18 UTC');
    expect(formatBrainMoment('2026-07-01T16:18:00Z', 'Europe/Lisbon')).toBe('2026-07-01 17:18 Europe/Lisbon');
    expect(formatBrainMoment('2026-03-01T00:00:00.000Z', 'Europe/Lisbon')).toBe('2026-03-01');
    expect(formatBrainMoment(null)).toBeNull();
  });

  test('two facts of one day render in their order', () => {
    const early = factDateHeader({ valid_from: '2026-10-28T16:18:44Z', valid_until: null, created_at: '2026-11-16T21:38:46Z' });
    const late = factDateHeader({ valid_from: '2026-10-28T16:44:41Z', valid_until: null, created_at: '2026-11-10T19:30:43Z' });
    expect(early).toBe('[observed unknown; valid 2026-10-28 16:18 UTC to unknown]');
    expect(late).toBe('[observed unknown; valid 2026-10-28 16:44 UTC to unknown]');
  });
});
