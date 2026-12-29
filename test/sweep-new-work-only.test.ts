/**
 * The maintenance sweep spends its budget on facts pages that still need work.
 *
 * Protects: a sweep reconciles only the recent fence pages the cycle's drain would take (due at their current revision,
 * not refused there), so the next sweep goes on where the last one stopped, and pages with a fact row edited in the
 * database since, no fact row left, or a page date set by a backfill; sweeps that run together do not all extract the links of the same pages,
 * and one that finds the links taken waits a moment and then takes what is left; a page that can not finish never holds up the others; a brain where every page is finished still fences new unfenced rows into a local folder
 * and expires the facts of deleted pages; and the sweep's plan of rows to fence never counts the rows it cannot fence,
 * while the full plan (doctor, migration) keeps its counters.
 * Fails when: the sweep takes the newest pages whatever their mark, leaves an edited fact row or a fact without its page's new date, extracts links beside
 * another sweep, leaves a page saved during another sweep's links pass, reports a dead sweep's lock as a problem or lets `gbrain migrate`
 * wait for it, reads every page with an empty fence in each sweep, skips the facts
 * pass when no page is due, or aggregates every unfenced row of a source that cannot fence any.
 * Why new: the sweep tests start from an empty brain and never run a second batch.
 * Seams: real PGLite (and Postgres through the e2e registration); `executeRaw` is wrapped only to record statements.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStaleLocks } from '../src/commands/doctor/checks/routing-federation.ts';
import { quiesceAutopilot } from '../src/commands/migrate-engine.ts';
import { runBackfill } from '../src/core/backfill-base.ts';
import { backfillEffectiveDate } from '../src/core/backfill-effective-date.ts';
import { getBackfill } from '../src/core/backfill-registry.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { inspectLegacyWriterLocks } from '../src/core/persistence/legacy-locks.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const KEYLESS: CapabilityReport = { embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless' };

function fenced(rows: string[]): string {
  return ['Notes.', '', '## Facts', '', '<!--- gbrain:facts:begin -->',
    '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
    ...rows, '<!--- gbrain:facts:end -->', ''].join('\n');
}
const claim = (text: string) => fenced([`| 1 | ${text} | fact | 1.0 | world | medium |  |  | test |  |`]);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`sweep does new work only (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let dir: string;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      dir = mkdtempSync(join(tmpdir(), 'sweep-new-work-'));
      mkdirSync(join(dir, 'corpus'));
      await engine.setConfig('dream.synthesize.session_corpus_dir', join(dir, 'corpus'));
    });
    afterAll(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
    });

    /** Page `i` is the i-th newest. */
    async function seed(slug: string, body: string, i: number) {
      await engine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, updated_at) VALUES ($1, 'default', 'note', $1, $2, '', now() - $3::int * interval '1 minute')`,
        [slug, body, i]);
    }
    const sweep = (batchLimit = 2) => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYLESS, batchLimit });
    const attempts = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; outcome: string; at: string }>(
      `SELECT p.slug, r.outcome, r.attempted_at::text AS at FROM page_facts_reconcile r JOIN pages p ON p.id = r.page_id ORDER BY p.slug`)).map(r => [r.slug, `${r.outcome} ${r.at}`]));
    const factsOf = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
      `SELECT fact FROM facts WHERE source_markdown_slug = $1 AND expired_at IS NULL ORDER BY row_num`, [slug])).map(r => r.fact);

    test('each sweep goes on where the last one stopped, and a changed page comes back', async () => {
      for (let i = 0; i < 5; i++) await seed(`notes/n${i}`, claim(`Claim ${i}`), i);
      const inserted: number[] = [];
      for (let i = 0; i < 4; i++) inserted.push((await sweep()).factsReconciled);
      expect(inserted).toEqual([2, 2, 1, 0]);
      const before = await attempts();
      expect(Object.keys(before)).toHaveLength(5);

      await engine.executeRaw(`UPDATE pages SET compiled_truth = $1 WHERE slug = 'notes/n4'`, [claim('Claim 4 corrected')]);
      await sweep();
      expect(await factsOf('notes/n4')).toEqual(['Claim 4 corrected']);
      const { 'notes/n4': changed, ...rest } = await attempts();
      expect(changed).not.toBe(before['notes/n4']);
      expect(rest).toEqual(Object.fromEntries(Object.entries(before).filter(([slug]) => slug !== 'notes/n4')));
    });

    test('a fact row edited in the database is put back once, and its page then rests again', async () => {
      await seed('notes/edited', claim('What the page says'), 0);
      await seed('notes/other', claim('Another claim'), 1);
      await sweep();
      const before = await attempts();
      await engine.executeRaw(`UPDATE facts SET fact = 'Edited by hand' WHERE source_markdown_slug = 'notes/edited'`);
      await sweep();
      expect(await factsOf('notes/edited')).toEqual(['What the page says']);
      const repaired = await attempts();
      expect(repaired['notes/edited']).not.toBe(before['notes/edited']);
      expect(repaired['notes/other']).toBe(before['notes/other']);
      await sweep();
      expect(await attempts()).toEqual(repaired);
    });

    test('a page that lost all its fact rows gets them back, but a page with an empty fence never holds up a due one', async () => {
      await seed('notes/wiped', claim('Kept claim'), 0);
      await sweep();
      await engine.executeRaw(`DELETE FROM facts WHERE source_markdown_slug = 'notes/wiped'`);
      await sweep();
      expect(await factsOf('notes/wiped')).toEqual(['Kept claim']);
      const repaired = await attempts();
      await sweep();
      expect(await attempts()).toEqual(repaired);

      await seed('notes/empty', fenced([]), -1);
      await seed('notes/older', claim('Older claim'), 1);
      await sweep(1);
      expect((await attempts())['notes/empty']).toStartWith('complete ');
      await sweep(1);
      expect(await factsOf('notes/older')).toEqual(['Older claim']);
    });

    test('pages with an empty fence take turns, three a sweep, so an older page that lost its rows gets them back', async () => {
      await seed('notes/wiped', claim('Kept claim'), 9);
      for (let i = 0; i < 6; i++) await seed(`notes/empty${i}`, fenced([]), i);
      await sweep(20);
      await engine.executeRaw(`DELETE FROM facts WHERE source_markdown_slug = 'notes/wiped'`);
      const before = await attempts();
      await sweep(20);
      const after = await attempts();
      expect(Object.keys(after).filter(slug => after[slug] !== before[slug])).toHaveLength(3);
      for (let i = 0; i < 3; i++) await sweep(2);
      expect(await factsOf('notes/wiped')).toEqual(['Kept claim']);
    });

    test('a page that can not finish lets the older pages go first, and is tried again after them', async () => {
      await seed('notes/stuck', claim('First claim'), 0);
      await sweep(1);
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $1 WHERE slug = 'notes/stuck'`, [claim('In the database')]);
      await seed('notes/older', claim('Older claim'), 1);
      const checkout = mkdtempSync(join(dir, 'checkout-'));
      mkdirSync(join(checkout, 'notes'));
      writeFileSync(join(checkout, 'notes', 'stuck.md'), claim('In the file'));
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [checkout]);
      await sweep(1);
      const first = (await attempts())['notes/stuck'];
      expect(first).toStartWith('deferred ');
      await sweep(1);
      expect(await factsOf('notes/older')).toEqual(['Older claim']);
      expect((await attempts())['notes/stuck']).toBe(first);
      await sweep(1);
      expect((await attempts())['notes/stuck']).not.toBe(first);
    });

    for (const [name, backfill] of [
      ['reindex-frontmatter', () => backfillEffectiveDate(engine, { fresh: true })],
      ['backfill effective_date', () => runBackfill(engine, getBackfill('effective_date')!.spec, { fresh: true })],
    ] as const) test(`a page date set by ${name} reaches the facts of a finished page`, async () => {
      await seed('notes/dated', claim('A claim without its own date'), 0);
      await seed('notes/other', claim('Another claim'), 1);
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"date":"2024-05-06"}'::jsonb WHERE slug = 'notes/dated'`);
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"date":"2023-02-03"}'::jsonb, effective_date = '2023-02-03', effective_date_source = 'date' WHERE slug = 'notes/other'`);
      await sweep();
      const before = await attempts();
      expect(Object.keys(before)).toEqual(['notes/dated', 'notes/other']);
      await backfill();
      await sweep();
      expect(await engine.executeRaw(`SELECT valid_from::date::text AS day FROM facts WHERE source_markdown_slug = 'notes/dated' AND expired_at IS NULL`)).toEqual([{ day: '2024-05-06' }]);
      const { 'notes/dated': dated, ...rest } = await attempts();
      expect(dated).toStartWith('complete ');
      expect(rest).toEqual({ 'notes/other': before['notes/other']! });
    });

    test('a page whose fence is refused does not hold a batch slot until it changes', async () => {
      await seed('notes/bad', fenced(['| 1 | Broken row | fact |']), 0);
      await seed('notes/good', claim('Good claim'), 1);
      await sweep(1);
      const refused = (await attempts())['notes/bad'];
      expect(refused).toStartWith('invalid ');
      await sweep(1);
      expect(await factsOf('notes/good')).toEqual(['Good claim']);
      expect((await attempts())['notes/bad']).toBe(refused);
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $1 WHERE slug = 'notes/bad'`, [claim('Repaired row')]);
      await sweep(1);
      expect(await factsOf('notes/bad')).toEqual(['Repaired row']);
    });

    test('with every page finished, new unfenced rows still reach the local folder and deleted pages lose their facts', async () => {
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [dir]);
      mkdirSync(join(dir, 'people'), { recursive: true });
      const body = claim('Alice Example founded acme-example');
      writeFileSync(join(dir, 'people/alice-example.md'), `---\ntype: note\ntitle: Alice Example\n---\n\n${body}`);
      await seed('people/alice-example', body, 0);
      await seed('notes/gone', claim('A claim that goes with its page'), 1);
      await sweep(); await sweep();
      expect(await factsOf('notes/gone')).toHaveLength(1);

      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from) VALUES ('default', 'people/alice-example', 'Alice Example likes tea', 'fact', 'world', 'sweep:corpus', '2026-01-01')`);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone'`);
      await sweep();
      expect(readFileSync(join(dir, 'people/alice-example.md'), 'utf8')).toContain('Alice Example likes tea');
      expect(await engine.executeRaw(`SELECT 1 FROM facts WHERE row_num IS NULL AND expired_at IS NULL`)).toHaveLength(0);
      expect(await factsOf('notes/gone')).toHaveLength(0);
    });

    test('one sweep at a time extracts the links of a source; the others leave its pages alone', async () => {
      await seed('notes/linked', 'See [Other](notes/other).', 0);
      await seed('notes/other', 'Other.', 1);
      const stale = async () => (await engine.executeRaw(`SELECT 1 FROM pages WHERE links_extracted_at IS NULL`)).length;
      const other = (await tryAcquireDbLock(engine, 'sweep-links:default', 1))!;
      try {
        expect((await sweep()).skipped).toEqual([{ reason: 'links_timeline_busy', count: 1 }]);
        expect(await stale()).toBe(2);
      } finally { await other.release(); }
      const report = await sweep();
      expect(report).toMatchObject({ linksExtracted: 1, skipped: [] });
      expect(await stale()).toBe(0);
      expect(await engine.executeRaw(`SELECT id FROM gbrain_cycle_locks WHERE id LIKE 'sweep-links:%'`)).toHaveLength(0);
    });

    test('a sweep that finds the links taken waits, then extracts only what the other sweep left', async () => {
      await seed('notes/first', 'See [Other](notes/other).', 1);
      await seed('notes/other', 'Other.', 2);
      const handled: string[] = [];
      let second: ReturnType<typeof sweep> | undefined;
      const { acquireCycleLock, replaceDerivedLinks } = engine;
      let refused = () => {};
      const secondRefused = new Promise<void>(resolve => { refused = resolve; });
      engine.acquireCycleLock = async (...args) => {
        const held = await acquireCycleLock.apply(engine, args);
        if (!held && args[0] === 'sweep-links:default') refused();
        return held;
      };
      engine.replaceDerivedLinks = async (...args) => {
        handled.push(args[0].slug);
        if (!second) {
          await seed('notes/late', 'See [Other](notes/other).', 0);
          second = sweep(5);
          await Promise.race([secondRefused, second]);
        }
        return replaceDerivedLinks.apply(engine, args);
      };
      try {
        await sweep(5);
        expect((await second!).skipped).toEqual([]);
      } finally { Object.assign(engine, { acquireCycleLock, replaceDerivedLinks }); }
      expect(handled.sort()).toEqual(['notes/first', 'notes/late', 'notes/other']);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE links_extracted_at IS NULL`)).toEqual([]);
      expect(await engine.executeRaw(`SELECT f.slug FROM links l JOIN pages f ON f.id = l.from_page_id ORDER BY f.slug`)).toEqual([{ slug: 'notes/first' }, { slug: 'notes/late' }]);
    });

    test('the links lock of a dead sweep is no stale lock and no writer lock', async () => {
      const reviewed = await writerAdminState(engine);
      const lock = (await tryAcquireDbLock(engine, 'sweep-links:default', 1))!;
      try {
        await engine.executeRaw(`UPDATE gbrain_cycle_locks SET ttl_expires_at = now() - interval '1 hour', last_refreshed_at = now() - interval '1 hour' WHERE id = 'sweep-links:default'`);
        expect(await checkStaleLocks(engine)).toMatchObject({ status: 'ok' });
        expect(await inspectLegacyWriterLocks(engine)).toEqual([]);
        expect(await writerAdminState(engine)).toBe(reviewed);
      } finally { await lock.release(); }
    });

    test('gbrain migrate does not wait for the links lock of a dead sweep', async () => {
      const lock = (await tryAcquireDbLock(engine, 'sweep-links:default', 1))!;
      const said = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await withEnv({ GBRAIN_HOME: dir, GBRAIN_MIGRATE_QUIESCE_SECONDS: '1' }, async () => (await quiesceAutopilot(engine))!());
        expect(said.mock.calls).toEqual([]);
      } finally { said.mockRestore(); await lock.release(); }
    });

    test('a sweep whose database is gone when it gives the links back ends soon', async () => {
      await seed('notes/linked', 'Text.', 0);
      const gone = spyOn(engine, 'releaseCycleLock').mockImplementation(async () => { throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' }); });
      const started = performance.now();
      try {
        await sweep();
        expect(gone).toHaveBeenCalled();
      } finally { gone.mockRestore(); await engine.executeRaw(`DELETE FROM gbrain_cycle_locks`); }
      expect(performance.now() - started).toBeLessThan(8_000);
    });

    test('the plan for fencing alone reads no fact of a source without a folder; the full plan still counts them', async () => {
      await seed('people/alice-example', 'Alice Example.', 0);
      for (const entity of ['people/alice-example', 'people/nobody-example', null]) await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from) VALUES ('default', $1, 'A claim', 'fact', 'world', 'sweep:corpus', '2026-01-01')`, [entity]);
      const read = async (opts: Parameters<typeof planUnfencedFacts>[1]) => {
        const statements: string[] = []; const original = engine.executeRaw;
        (engine as { executeRaw: unknown }).executeRaw = (sql: string, ...rest: unknown[]) => { statements.push(sql); return (original as (...a: unknown[]) => unknown).call(engine, sql, ...rest); };
        try { return { plan: await planUnfencedFacts(engine, opts), factReads: statements.filter(sql => /\bfacts f\b/.test(sql)).length }; } finally { (engine as { executeRaw: unknown }).executeRaw = original; }
      };
      const fencing = await read({ sourceId: 'default', fenceableOnly: true });
      expect(fencing.factReads).toBe(0);
      const full = await read({ sourceId: 'default' });
      expect(full.factReads).toBeGreaterThan(0);
      expect(full.plan.outcome).toMatchObject({ scanned: 3, skipped_no_entity: 1, skipped_no_local_path: 2 });

      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [dir]);
      const { outcome: _a, ...withFolder } = (await read({ sourceId: 'default', fenceableOnly: true })).plan;
      const { outcome: _b, ...reference } = (await read({ sourceId: 'default' })).plan;
      expect(withFolder).toEqual(reference);
    });
  });
}
