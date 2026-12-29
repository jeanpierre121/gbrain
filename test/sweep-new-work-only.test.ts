/**
 * The maintenance sweep spends its budget on facts pages that still need work.
 *
 * Protects: a sweep reconciles only the recent fence pages the cycle's drain would take (due at their current revision,
 * not refused there), so the next sweep goes on where the last one stopped, and pages with a fact row edited in the
 * database since; sweeps that run together do not all extract the links of the same pages; a brain where every page is finished still fences new unfenced rows into a local folder
 * and expires the facts of deleted pages; and the sweep's plan of rows to fence never counts the rows it cannot fence,
 * while the full plan (doctor, migration) keeps its counters.
 * Fails when: the sweep takes the newest pages whatever their mark, leaves an edited fact row, extracts links beside another sweep, skips the facts
 * pass when no page is due, or aggregates every unfenced row of a source that cannot fence any.
 * Why new: the sweep tests start from an empty brain and never run a second batch.
 * Seams: real PGLite (and Postgres through the e2e registration); `executeRaw` is wrapped only to record statements.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityReport } from '../src/core/capability.ts';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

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
