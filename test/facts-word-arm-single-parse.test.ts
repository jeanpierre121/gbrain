/**
 * The word arm of the facts pool ranks every fact that holds any searched word, thousands on a large brain. Parsing a
 * fact's text costs far more than comparing it, and the arm parsed the text of each match again for the full-match test
 * and again for the rank, then sorted whole fact rows.
 *
 * Pinned on both engines: a matching fact is parsed once after the match, only its id and rank are sorted, and every read
 * returns the facts, in the order, that the plain definition gives (all words first, then rank, date, id).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { factVisibilitySql } from '../src/core/access/member-facts.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { factsFtsDocument } from '../src/core/fts-language.ts';
import { collectFactCandidates, queryTerms, type FactPoolFilters, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { privateProvenanceFilterUnderPolicy } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const DOC = factsFtsDocument('f');
const EVERY = `plainto_tsquery('english'::regconfig, $1)`;
const ANY = `replace(${EVERY}::text, ' & ', ' | ')::tsquery`;

const TEXTS = [
  'Quarterly roadmap milestone moved', 'Roadmap review with alice about the budget', 'Alice approved the budget and the roadmap', 'Budget budget budget',
  'The milestone needs a quarterly review', 'acme renewed', 'Prefers tea', 'データベース設計 契約書類 roadmap', '商店星期一关门 budget', 'データベース設計 の レビュー',
  'One two three four five six seven eight nine ten eleven twelve roadmap', 'Quarterly budget, roadmap milestone and review by alice for acme',
];
// Heads that are searched words, that are not, that the fact already holds, that parse to two words or none, and no slug.
const SLUGS = ['people/alice-example', 'companies/acme-example', 'projects/roadmap', 'notes/v2_plan-budget', 'people/the-example', 'alice-example', 'topics/budget-review-alice', null];

for (const backend of testBackends()) describe(`the facts word arm parses each match once (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const owner = (...sourceIds: string[]): FactPoolScope => ({ sourceIds, worldOnly: false, excludePrivate: false });
  const depth = { keyword: 40, cosine: 40, entity: 3 };
  const pool = async (on: BrainEngine, question: string, scope: FactPoolScope, filters?: FactPoolFilters, keyword = depth.keyword) =>
    (await collectFactCandidates(on, question, scope, null, { depth: { ...depth, keyword }, resolvedEntity: null, filters })).candidates.map(c => c.id);

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('north', 'north'), ('south', 'south') ON CONFLICT (id) DO NOTHING`);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
      SELECT s, slug, 'note', slug, 'body', fm::jsonb FROM unnest(ARRAY['north','south']) s
        CROSS JOIN (VALUES ('notes/open', '{}'), ('notes/private', '{"visibility":"private"}')) p(slug, fm)`);
    // Dates repeat, so the id decides some orders.
    await engine.executeRaw(`INSERT INTO facts (source_id, source_markdown_slug, entity_slug, visibility, fact, kind, source, source_session, valid_from, created_at, expired_at)
      SELECT CASE WHEN n % 3 = 0 THEN 'south' ELSE 'north' END, CASE n % 7 WHEN 0 THEN 'notes/private' WHEN 1 THEN 'notes/open' END, slug,
             CASE WHEN n % 5 = 0 THEN 'private' ELSE 'world' END, fact, 'fact', 'notes', 'session-' || n % 4,
             CASE WHEN n % 11 = 0 THEN NULL ELSE now() - (n % 9) * interval '10 days' END, now() - (n % 6) * interval '10 days', CASE WHEN n % 13 = 0 THEN now() END
        FROM (SELECT row_number() OVER (ORDER BY copy, t.ord, s.ord) AS n, t.fact, s.slug FROM generate_series(1, 3) copy
               CROSS JOIN unnest($1::text[]) WITH ORDINALITY t(fact, ord) CROSS JOIN unnest($2::text[]) WITH ORDINALITY s(slug, ord)) q`, [TEXTS, SLUGS]);
  }, 180_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('each match is parsed once more at most, and only its id and rank are sorted', async () => {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const watched = (on: BrainEngine): BrainEngine => new Proxy(on, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(watched(tx)));
      if (key === 'executeRaw') return (sql: string, params: unknown[] = [], ...rest: unknown[]) => { sent.push({ sql, params }); return (value as (...a: unknown[]) => unknown).call(target, sql, params, ...rest); };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const question = 'roadmap budget alice';
    expect((await pool(watched(engine), question, owner('north'))).length).toBe(depth.keyword);
    const arm = sent.find(s => s.sql.includes('ts_rank_cd'))!;
    await engine.executeRaw('CREATE SCHEMA parse_spy');
    await engine.executeRaw('CREATE SEQUENCE parse_spy.calls');
    await engine.executeRaw(`CREATE FUNCTION parse_spy.to_tsvector(regconfig, text) RETURNS tsvector LANGUAGE plpgsql IMMUTABLE STRICT AS
      $$ BEGIN PERFORM nextval('parse_spy.calls'); RETURN pg_catalog.to_tsvector($1, $2); END $$`);
    const parses = (sql: string, params: unknown[]) => engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL search_path = parse_spy, pg_catalog, public');
      const at = async () => Number((await tx.executeRaw<{ n: string }>(`SELECT nextval('parse_spy.calls') AS n`))[0]!.n);
      const from = await at();
      const rows = await tx.executeRaw<{ n?: number }>(sql, params);
      return { rows, calls: await at() - from - 1 };
    });
    const match = await parses(`SELECT count(*)::int AS n FROM facts f WHERE f.source_id = 'north' AND f.expired_at IS NULL AND ${DOC} @@ ${ANY}`, [question]);
    const matching = match.rows[0]!.n!;
    expect(matching).toBeGreaterThan(depth.keyword);
    const whole = await parses(arm.sql, arm.params);
    expect(whole.rows.length).toBe(depth.keyword);
    // A document is two texts: the fact with its slug's words, and the slug's head.
    expect(whole.calls - match.calls).toBeLessThanOrEqual(2 * matching);

    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${arm.sql}`, arm.params);
    interface Node { 'Node Type': string; 'Plan Width': number; Plans?: Node[] }
    const nodes = (n: Node): Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
    const plan = row!['QUERY PLAN'];
    const sorts = nodes(((typeof plan === 'string' ? JSON.parse(plan) : plan) as Array<{ Plan: Node }>)[0]!.Plan).filter(n => n['Node Type'] === 'Sort');
    expect(sorts.length).toBeGreaterThan(0);
    for (const sort of sorts) expect(sort['Plan Width']).toBeLessThan(64);
  }, 60_000);

  test('every read returns the facts of the plain definition, in its order', async () => {
    const both = owner('north', 'south'), remote: FactPoolScope = { sourceIds: ['north', 'south'], worldOnly: true, excludePrivate: true };
    const active = 'f.expired_at IS NULL AND f.superseded_by IS NULL';
    const since = new Date(Date.now() - 35 * 86_400_000);
    const reads: Array<[string, FactPoolScope, FactPoolFilters | undefined, string]> = [
      ['owner', both, undefined, active],
      ['private hidden', remote, undefined, `${active} AND ${factVisibilitySql('f', ['world'])} AND ${privateProvenanceFilterUnderPolicy('f')}`],
      ['one source', owner('south'), undefined, active],
      ['since', both, { since }, `${active} AND f.valid_from >= '${since.toISOString()}'`],
      ['since, undated too', both, { since, includeUndated: true }, `${active} AND COALESCE(f.valid_from, f.created_at) >= '${since.toISOString()}'`],
      ['entity', both, { entities: [{ sourceId: 'north', slug: 'people/alice-example' }] }, `${active} AND f.source_id = 'north' AND f.entity_slug = 'people/alice-example'`],
      ['expired too', both, { includeExpired: true }, 'TRUE'],
      ['session', both, { sessionId: 'session-2' }, `${active} AND f.source_session = 'session-2'`],
      ['text filter', both, { grep: 'review' }, `${active} AND f.fact ILIKE '%review%'`],
    ];
    const questions = ['roadmap', 'budget', 'alice', 'acme example', 'quarterly roadmap milestone', 'alice budget review', 'データベース設計', '商店星期一关门 roadmap', '契約書類 データベース設計 レビュー',
      'v2_plan budget', 'quarterly roadmap milestone budget review alice acme seven eight nine ten eleven', 'nothing matches', 'tea nothing'];
    let compared = 0;
    for (const question of questions) {
      const words = queryTerms(question).join(' ');
      for (const [label, scope, filters, where] of reads) for (const limit of [3, 200]) {
        const plain = await engine.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f
          WHERE f.source_id = ANY($2::text[]) AND ${where} AND ${projectionEligibleSql('facts', 'f', {})} AND ${DOC} @@ ${ANY}
          ORDER BY ${DOC} @@ ${EVERY} DESC, ts_rank_cd(${DOC}, ${ANY}) DESC, COALESCE(f.valid_from, f.created_at) DESC, f.id DESC LIMIT $3`, [words, scope.sourceIds, limit]);
        expect(await pool(engine, question, scope, filters, limit), `${question}: ${label}, ${limit}`).toEqual(plain.map(r => Number(r.id)));
        compared += plain.length;
      }
    }
    expect(compared).toBeGreaterThan(2_000);
  }, 120_000);
});
