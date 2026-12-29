/**
 * The fuzzy step of the entity resolver reads the pages whose name is close to the reference, through the trigram indexes
 * on `title` and `slug`. Its title test used to be on `lower(title)`, which no trigram index serves, so each lookup read
 * every page of the source. Runs on PGLite and on real Postgres (through the e2e twin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { entityReferenceCandidates, resolveEntitySlugWithSource, resolveStrictEntityReference } from '../src/core/entities/resolve.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE = 'fuzzy-name-plan';
const PAGES = 5000;

interface PlanNode { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: PlanNode[] }
type Statement = { sql: string; params?: unknown[] };

function recording(engine: BrainEngine, statements: Statement[]): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'executeRaw') {
        return (sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) => {
          statements.push({ sql, params });
          return target.executeRaw(sql, params, opts);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function pagesRead(engine: BrainEngine, { sql, params }: Statement): Promise<number> {
  const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
  const count = (node: PlanNode): number => (node['Relation Name'] === 'pages'
    ? node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0))
    : 0) + (node.Plans ?? []).reduce((sum, child) => sum + count(child), 0);
  return count(row!['QUERY PLAN'][0]!.Plan);
}

async function addPage(engine: BrainEngine, slug: string, title: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES($1, $2, 'person', $3, 'Made up.', '', '{}'::jsonb)`,
    [SOURCE, slug, title]);
}

for (const backend of testBackends()) {
  describe(`[${backend}] fuzzy entity name lookup`, () => {
    let engine: BrainEngine;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
        engine = new PostgresEngine();
        await engine.connect({ database_url: process.env.DATABASE_URL! });
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
      }
      await engine.initSchema();
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [SOURCE]);
      await engine.executeRaw(`INSERT INTO sources(id, name) VALUES($1, $1) ON CONFLICT DO NOTHING`, [SOURCE]);
      await engine.executeRaw(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
         SELECT $1, 'people/' || md5(i::text), 'person', substr(md5(i::text), 1, 6) || ' ' || substr(md5('last' || i), 1, 8),
                (SELECT string_agg(md5(i || '-' || part), ' ') FROM generate_series(1, 45) part), '', '{}'::jsonb
           FROM generate_series(1, ${PAGES}) i`, [SOURCE]);
      await addPage(engine, 'people/page-one', 'Nadia QUILLSTONE');
      await addPage(engine, 'people/page-two', 'ZOË Fernwhistle');
      // Rows of a usual size (1.5 kB) and a VACUUM, as autovacuum does: without them the planner rightly reads the whole table.
      await engine.executeRaw('VACUUM ANALYZE pages');
    }, 120_000);

    afterAll(async () => {
      await engine?.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [SOURCE]);
      await engine?.executeRaw(`DELETE FROM sources WHERE id = $1`, [SOURCE]);
      await engine?.disconnect();
    });

    const lookups: Array<[string, (on: BrainEngine) => Promise<unknown>, unknown]> = [
      ['a saved name', on => resolveEntitySlugWithSource(on, SOURCE, 'Quillstone, Nadia'), { slug: 'people/page-one', source: 'fuzzy_match' }],
      ['a saved name with an accent', on => resolveEntitySlugWithSource(on, SOURCE, 'fernwhistle, zoë'), { slug: 'people/page-two', source: 'fuzzy_match' }],
      ['a strict reference', on => resolveStrictEntityReference(on, SOURCE, 'Quillstone, Nadia', { sameName: true }), { slug: 'people/page-one', arm: 'same_name' }],
      ['the names to suggest', on => entityReferenceCandidates(on, SOURCE, 'Nadia Quilstone'), ['people/page-one']],
    ];
    for (const [name, lookup, answer] of lookups) {
      test(`${name}: finds the page and reads only pages with a close name`, async () => {
        const statements: Statement[] = [];
        expect(await lookup(recording(engine, statements))).toEqual(answer);
        const fuzzy = statements.filter(statement => statement.sql.includes('similarity('));
        expect(fuzzy).toHaveLength(1);
        const read = await pagesRead(engine, fuzzy[0]!);
        expect(read).toBeGreaterThan(0);
        expect(read).toBeLessThan(PAGES / 10);
      });
    }

    test('a name without Latin letters keeps its own slug', async () => {
      expect(await resolveEntitySlugWithSource(engine, SOURCE, 'Иван Пример')).toEqual({ slug: 'иван-пример', source: 'fallback_slugify' });
    });
  });
}

describe('a brain without the pg_trgm extension', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES($1, $1) ON CONFLICT DO NOTHING`, [SOURCE]);
    await addPage(engine, 'people/page-one', 'Nadia QUILLSTONE');
    await engine.executeRaw('DROP EXTENSION pg_trgm CASCADE');
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
  });

  test('has no fuzzy step and does not fail', async () => {
    expect(await resolveEntitySlugWithSource(engine, SOURCE, 'Quillstone, Nadia')).toEqual({ slug: 'quillstone-nadia', source: 'fallback_slugify' });
    expect(await resolveStrictEntityReference(engine, SOURCE, 'Quillstone, Nadia', { sameName: true })).toEqual({ slug: null, miss: 'no_page' });
    expect(await entityReferenceCandidates(engine, SOURCE, 'Nadia Quilstone')).toEqual([]);
  });
});
