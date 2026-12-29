/**
 * The reads of a prompt's turn context that do not need each other's answers are sent together.
 *
 * 1. Protects: how many round trips a prompt waits for one after another, and that a page or a fact nobody may see
 *    stays out when a read fails, is refused, or the time budget ends while the reads are still out.
 * 2. Fails when: the names read waits for the aliases again, the closed-source question waits for the settings, or
 *    the withdrawals of one page are read only after those of the page before it.
 * 3. No new seam: statements are counted on the PGLite handle, failures are thrown by the engine's own members.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { assembleTurnContext, type AssembleTurnContextOpts } from '../src/core/context/turn-context.ts';
import { resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { closeAfterReplay, openClosedSources, readClosed } from '../src/core/belief/closed-sources.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { overlaidBoundedRows } from '../src/core/page-window/bounded-lead.ts';
import { boundedProjectedPrefix } from '../src/core/page-window/document.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { normalizeAlias } from '../src/core/search/alias-normalize.ts';
import { recordStatementDepth, type DepthRecord } from './helpers/statement-depth.ts';

const NAMES = ['Alice Example', 'Bob Example', 'Carol Example'] as const;
const slugOf = (name: string) => `people/${name.toLowerCase().replace(' ', '-')}`;
const body = (name: string) => `${renderFactsTable([
  { rowNum: 1, claim: `${name} withdrawn claim`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
  { rowNum: 2, claim: `${name} kept claim`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
] as never)}\n\n${name} works at acme-example.`;
const rowsOf = (names: readonly string[]) => names.map(name => ({ slug: slugOf(name), source_id: 'default', compiled_truth: body(name) }));

let engine: PGLiteEngine;
let depth: ReturnType<typeof recordStatementDepth>;

/** A page with one withdrawn and one kept claim. */
async function putWithdrawn(name: string) {
  await engine.putPage(slugOf(name), { type: 'person', title: name, compiled_truth: body(name) });
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2))`,
    [slugOf(name), `${name} withdrawn claim`]);
}

/** The engine with some members replaced, the way a failing database or a lesser engine answers. */
function engineWith(members: Partial<Record<keyof BrainEngine, unknown>>): BrainEngine {
  return new Proxy(engine as BrainEngine, {
    get(target, prop) {
      if (prop in members) return members[prop as keyof BrainEngine];
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const turn = (names: readonly string[], from: BrainEngine = engine, opts: Partial<AssembleTurnContextOpts> = {}) => {
  __resetHotMemoryCacheForTests();
  return withRequestConfigSnapshot(from, () => assembleTurnContext(from, { sourceId: 'default', window: [{ role: 'user', text: `What do we know about ${names.join(' and ')}?` }], ...opts }));
};

const depthOf = (match: (sql: string) => boolean): number[] => [...new Set(depth.records.filter((r: DepthRecord) => match(r.sql)).map(r => r.depth))];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const name of NAMES) await putWithdrawn(name);
  await engine.setPageAliases(slugOf('Alice Example'), 'default', [normalizeAlias('Ali Exemplar')]);
  depth = recordStatementDepth(engine);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(() => depth.reset());

describe('independent reads go out together', () => {
  test('three pages wait for as many round trips as one', async () => {
    const waits: number[] = [];
    for (const names of [NAMES.slice(0, 1), NAMES]) {
      depth.reset();
      const res = await turn(names);
      expect(res.pointers.map(p => p.slug).sort()).toEqual(names.map(slugOf));
      waits.push(Math.max(...depth.records.map(r => r.depth)));
    }
    expect(waits[1]).toBe(waits[0]!);
  });

  test('the names are read beside the aliases, and the closed sources beside the settings', async () => {
    await turn(NAMES);
    expect(depthOf(sql => sql.includes('page_aliases'))).toEqual(depthOf(sql => sql.includes('AS compiled_truth') && /lower\(p?\.?title\)/i.test(sql)));
    expect(depthOf(sql => /max\(marks\)/i.test(sql))).toEqual(depthOf(sql => /FROM config\b/.test(sql)));
  });

  test('a long list of pages never has more than five overlays out, and every page keeps its own lead', async () => {
    const many = Array.from({ length: 13 }, (_, i) => `Listed ${String(i).padStart(2, '0')}`);
    for (const name of many) await putWithdrawn(name);
    let out = 0, most = 0;
    const counting = engineWith({ executeRaw: async (sql: string, params?: unknown[]) => {
      most = Math.max(most, ++out);
      try { return await engine.executeRaw(sql, params); } finally { out--; }
    } });
    const leads = await overlaidBoundedRows(counting, rowsOf(many), { excludePrivate: true });
    expect(most).toBe(5);
    many.forEach((name, i) => {
      expect(leads[i]!.compiled_truth).toContain(`| ${name} kept claim`);
      expect(leads[i]!.compiled_truth).toContain(`~~${name} withdrawn claim~~`);
    });
  });
});

describe('what may not be seen stays out', () => {
  test('each lead is read against the withdrawals of its own page, and a failed read blanks only that page', async () => {
    const failing = engineWith({
      executeRaw: async (sql: string, params?: unknown[]) => {
        if (params?.some(p => typeof p === 'string' && p.includes('Bob Example'))) throw new Error('read sentinel');
        return engine.executeRaw(sql, params);
      },
    });
    for (const [from, blank] of [[engine, []], [failing, ['Bob Example']]] as Array<[BrainEngine, string[]]>) {
      const leads = await overlaidBoundedRows(from, rowsOf(NAMES), { excludePrivate: true });
      NAMES.forEach((name, i) => {
        const lead = boundedProjectedPrefix(leads[i]!.compiled_truth);
        expect(lead).not.toContain('withdrawn claim');
        if (blank.includes(name)) expect(lead).toBe('');
        else for (const other of NAMES) expect(lead.includes(`${other} kept claim`)).toBe(other === name);
      });
    }
  });

  test('a page the trust gate leaves out, or a gate that cannot answer, shows nothing the names read already returned', async () => {
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', async () => {
      await tx.executeRaw(`UPDATE pages SET trust_tier = CASE WHEN slug = $1 THEN 'external_untrusted' ELSE 'user_confirmed' END`, [slugOf('Bob Example')]);
    }));
    const eligibility = { floor: 'operator_curated' } as const;
    const res = await turn(NAMES, engine, { eligibility });
    expect([...res.pointers, ...res.volunteered ?? []].map(p => p.slug).sort()).toEqual([slugOf('Alice Example'), slugOf('Carol Example')]);
    expect(res.text).not.toContain('Bob Example');
    const none = await turn(NAMES, engineWith({ readPageTrustRows: async () => { throw new Error('gate sentinel'); } }), { eligibility });
    expect(none.pointers).toEqual([]);
    expect(none.text).not.toContain('Example');
  });

  test('a time budget that ends while the withdrawals are still being read shows no page', async () => {
    let asked!: () => void, answer!: () => void;
    const reached = new Promise<void>(resolve => { asked = resolve; }), held = new Promise<void>(resolve => { answer = resolve; });
    const slow = engineWith({ executeRaw: async (sql: string, params?: unknown[]) => {
      if (params?.some(p => typeof p === 'string' && p.includes('Carol Example kept claim'))) { asked(); await held; }
      return engine.executeRaw(sql, params);
    } });
    const pending = turn(NAMES, slow, { deadlineMs: 1_500 });
    await reached;
    const res = await pending;
    answer();
    expect(res.degradedReason).toBe('server_budget');
    expect(res.pointers).toEqual([]);
    expect(res.text).not.toContain('acme-example');
  });

  test('a source closed by a restore shows nothing, also when its marks cannot be read', async () => {
    await engine.transaction(tx => closeAfterReplay(tx, 'run-1', { default: { at: '2026-10-07T00:00:00Z', purges: {} } }));
    try {
      const unreadable = engineWith({ executeRaw: async (sql: string, params?: unknown[]) => {
        if (/max\(marks\)/i.test(sql)) throw new Error('marks sentinel');
        return engine.executeRaw(sql, params);
      } });
      for (const from of [engine as BrainEngine, unreadable]) {
        const res = await turn(NAMES, from);
        expect(res.pointers).toEqual([]);
        expect(res.text).not.toContain('acme-example');
      }
    } finally {
      expect(await openClosedSources(engine, await readClosed(engine))).toBe(true);
    }
    expect((await turn(NAMES)).pointers).toHaveLength(3);
  });
});

describe('a names read that fails keeps its place', () => {
  const candidates = [{ display: 'Ali Exemplar', query: 'Ali Exemplar' }] as never;
  const failingNames = (error: Error) => async (scope: Parameters<BrainEngine['readReflexPages']>[0], q: Parameters<BrainEngine['readReflexPages']>[1]) => {
    if (q.kind === 'names') throw error;
    return engine.readReflexPages(scope, q);
  };

  test('the alias still resolves and the failure is reported once', async () => {
    const stages: string[] = [];
    const block = await resolveEntitiesToPointers(engineWith({ readReflexPages: failingNames(new Error('names sentinel')) }), 'default', candidates, { onDegraded: stage => stages.push(stage) });
    expect(block?.pointers.map(p => p.slug)).toEqual([slugOf('Alice Example')]);
    expect(stages).toEqual(['reflex_names']);
  });

  test('a capability the engine lacks reaches the caller, from either read', async () => {
    const refused = capabilityMissing('raw_sql' as never, 'readReflexPages');
    for (const members of [
      { readReflexPages: failingNames(refused) },
      { readReflexPages: failingNames(new Error('names sentinel')), resolveAliases: async () => { throw refused; } },
    ]) {
      expect(await resolveEntitiesToPointers(engineWith(members), 'default', candidates, {}).catch(e => e)).toBe(refused);
    }
  });
});
