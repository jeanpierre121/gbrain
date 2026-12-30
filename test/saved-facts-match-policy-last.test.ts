/**
 * matchingSavedFacts finds the words each saved fact holds first and applies the caller's read policy to the facts that
 * hold enough of them. Pinned on both engines, below and above the size at which the match reads the keyword index once
 * per word:
 *  - the statement returns exactly the facts, in the order, that the policy applied to every fact in one flat WHERE gives;
 *  - facts the caller may not read never push a readable one out of the 200 ranked facts, nor change its place;
 *  - no step of the statement runs once per fact that shares one word with the question, only per fact that holds enough.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { grantedPrivateFactSql } from '../src/core/access/member-facts.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { factsFtsDocument } from '../src/core/fts-language.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { cutoffFactLifecycleSql } from '../src/core/search/fact-relevance.ts';
import { privateFactFilterForReader, withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { matchingSavedFacts } from '../src/core/search/saved-facts-match.ts';
import { testBackends } from './helpers/test-backends.ts';

/** The same facts of every kind the read policy decides about; LARGE holds 2,500 more that share one word with the question. */
const SMALL = 'policylast-small', LARGE = 'policylast-large';
/** A readable fact among newer hidden ones that match better. */
const CROWD = 'policylast-crowd', OTHER = 'policylast-other';
const SOURCES = [SMALL, LARGE, CROWD, OTHER];
const FILLER = 2_500;
const CUTOFF = '2025-06-01T00:00:00Z';
const WORDS = ['quarterly', 'roadmap', 'milestone', 'budget'], QUESTION = WORDS.join(' ');
const CJK_WORDS = ['季度路线图', '里程碑预算'], CJK_QUESTION = CJK_WORDS.join(' ');

type Scope = Parameters<typeof matchingSavedFacts>[1];
type Row = { id: number; fact: string };
interface Sent { sql: string; params: unknown[]; rows: Row[] }
interface PlanNode { 'Actual Loops'?: number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

for (const backend of testBackends()) describe(`saved facts are matched first and the read policy decides on the matches (${backend})`, () => {
  let engine: BrainEngine;

  /** The match for one caller, with the saved-facts statements it sent and the rows they returned. */
  async function match(remote: boolean, scope: Scope, question = QUESTION) {
    const sent: Sent[] = [];
    const watched = new Proxy(engine, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
        return async (sql: string, params: unknown[] = [], ...rest: unknown[]) => {
          const rows = await (value as (...a: unknown[]) => Promise<Row[]>).call(target, sql, params, ...rest);
          if (sql.includes('AS pool_rank')) sent.push({ sql, params, rows: rows.map(r => ({ ...r, id: Number(r.id) })) });
          return rows;
        };
      },
    });
    const ctx = { engine: watched, remote, sourceId: scope.sourceId, emitResponseMeta() {} } as unknown as OperationContext;
    const result = await matchingSavedFacts(ctx, scope, question);
    return { sent, facts: result.facts.map(({ id, fact, corrected_by }) => ({ id: Number(id), fact, corrected_by })) };
  }

  /** The same facts from a flat read: the policy on every fact, then the words counted, ranked and cut here. */
  async function flat(remote: boolean, scope: Scope, words: string[], cjk: boolean): Promise<Row[]> {
    const lifecycle = scope.beforeDate ? cutoffFactLifecycleSql('$3::text::timestamptz', { inclusive: scope.beforeDateInclusive, includeValidUntil: true })
      : '$3::text IS NULL AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
    const rows = await engine.executeRaw<Row & { held: unknown; cue: boolean; at: string }>(
      `SELECT f.id, f.fact, f.fact ~* '\\mcorrection\\M' AS cue, COALESCE(f.valid_from, f.created_at)::text AS at,
         (SELECT count(*) FROM unnest($2::text[]) AS t(word) WHERE ${cjk ? `f.fact LIKE '%' || t.word || '%'` : `${factsFtsDocument('f')} @@ plainto_tsquery('english', t.word)`}) AS held
       FROM facts f WHERE f.source_id = ANY($1::text[]) AND ${lifecycle}
         ${remote ? `AND (f.visibility = 'world' OR ${grantedPrivateFactSql('f')}) AND ${privateFactFilterForReader('f')}` : ''}
         AND ${projectionEligibleSql('facts', 'f', { floor: scope.minTrust })}
       ORDER BY held DESC, COALESCE(f.valid_from, f.created_at) DESC, f.id DESC`, [scope.sourceIds ?? [scope.sourceId], words, scope.beforeDate ?? null]);
    const need = Math.max(2, Math.ceil(words.length * 0.75)), held = (r: { held: unknown }) => Number(r.held);
    const full = rows.filter(r => held(r) >= need).slice(0, 200);
    const cues = rows.filter(r => r.cue && held(r) >= 2 && held(r) < need).slice(0, 200);
    const kept = new Set([...full, ...cues]);
    return rows.filter(r => kept.has(r)).map(r => ({ id: Number(r.id), fact: r.fact }));
  }

  /** How many times the most repeated step of a statement ran. */
  async function mostRuns(tx: BrainEngine, sql: string, params: unknown[]): Promise<number> {
    const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const raw = row!['QUERY PLAN'];
    const root = ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!;
    return Math.max(...nodesOf(root.Plan).map(n => n['Actual Loops'] ?? 0));
  }

  /** Saves facts with a set trust tier, which only the backfill switch lets a test write. */
  const save = (sql: string, params: unknown[]) => engine.transaction(async tx => {
    await tx.executeRaw(`SELECT set_config('gbrain.write_trust_backfill', 'on', true)`);
    await tx.executeRaw(sql, params);
  });

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    noteSchemaVersion(engine, LATEST_VERSION);
    for (const id of SOURCES) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at, effective_date)
      SELECT s, slug, 'note', slug, 'body', frontmatter::jsonb, deleted, '2025-01-01' FROM unnest($1::text[]) s CROSS JOIN (VALUES
        ('notes/open', '{}', NULL), ('notes/private', '{"visibility":"private"}', NULL), ('notes/restricted', '{"readable_by":["member:bob-example"]}', NULL),
        ('notes/deleted', '{}', now()), ('notes/quarantined', $2::text, NULL), ('notes/rederive', '{}', NULL)) p(slug, frontmatter, deleted)`,
    [SOURCES, JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') })]);
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
      SELECT 'pages', id::text, source_id, 'page purge' FROM pages WHERE source_id = ANY($1::text[]) AND slug = 'notes/rederive'`, [SOURCES]);

    for (const source of [SMALL, LARGE]) {
      const [successor] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, fact, kind, source, visibility, valid_from, created_at)
        VALUES ($1, 'The plan that replaced the earlier ones.', 'fact', 'notes', 'world', '2025-08-01', '2025-08-01') RETURNING id`, [source]);
      await save(`INSERT INTO facts (source_id, source_markdown_slug, visibility, fact, kind, source, trust_tier, valid_from, created_at, valid_until, expired_at, superseded_by)
        SELECT $1, slug, vis, text || ' for ' || COALESCE(slug, 'no page') || ' ' || vis || ' ' || tier || ' ' || life, 'fact', 'notes', tier, at, at,
               CASE WHEN life = 'lapsed' THEN timestamptz '2025-05-20' END, CASE WHEN life IN ('expired', 'replaced') THEN timestamptz '2025-08-01' END, CASE WHEN life = 'replaced' THEN $2::bigint END
          FROM (SELECT *, CASE WHEN life = 'later' THEN timestamptz '2025-07-01' ELSE timestamptz '2025-05-01' END - (row_number() OVER (ORDER BY md5(text || slug || vis || tier || life))) * interval '1 minute' AS at
                  FROM unnest(ARRAY['notes/open','notes/private','notes/restricted','notes/deleted','notes/quarantined','notes/rederive', NULL]) slug
                 CROSS JOIN unnest(ARRAY['world','private']) vis CROSS JOIN unnest(ARRAY['operator_curated','agent_written']) tier
                 CROSS JOIN unnest(ARRAY['active','withdrawn','expired','replaced','lapsed','later']) life
                 CROSS JOIN unnest(ARRAY['Quarterly roadmap milestone budget', 'The roadmap milestones and the budget', 'Quarterly roadmap', 'Correction: quarterly roadmap',
                   '季度路线图和里程碑预算', '更正 correction 季度路线图和里程碑预算', '只有季度路线图']) text) q`, [source, successor!.id]);
      await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
        SELECT DISTINCT source_id, visibility, '*', gbrain_fact_fingerprint(fact) FROM facts WHERE source_id = $1 AND fact LIKE '% withdrawn'`, [source]);
    }
    await engine.executeRaw(`INSERT INTO facts (source_id, source_markdown_slug, visibility, fact, kind, source, valid_from, created_at)
      SELECT $1, 'notes/open', 'world', 'Weekly milestone ' || g, 'fact', 'notes', '2025-04-01', '2025-04-01' FROM generate_series(1, $2::int) g`, [LARGE, FILLER]);
    for (const t of ['sources', 'pages', 'facts']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 240_000);

  afterAll(async () => {
    if (backend !== 'postgres') return void await engine?.disconnect();
    const { teardownDB } = await import('./e2e/helpers.ts');
    try {
      for (const t of ['needs_rederive', 'fact_withdrawals', 'facts', 'pages']) await engine.executeRaw(`DELETE FROM ${t} WHERE source_id = ANY($1::text[])`, [SOURCES]);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [SOURCES]);
    } finally {
      await teardownDB();
    }
  });

  test('one statement returns the facts a flat read of the policy admits, in the same order, for every caller', async () => {
    const member = { identity: ['member:alice-example'], restricted: true };
    const callers: Array<[string, boolean, Partial<CallerAccess> | null]> = [
      ['owner', false, null], ['remote', true, null], ['member', true, member],
      ['member with a private-facts grant', true, { ...member, privateFactSources: [SMALL, LARGE] }],
    ];
    const both = { sourceIds: [SMALL, LARGE] }, seen = new Map<string, string[]>();
    for (const [caller, remote, access] of callers) for (const where of [{ sourceId: SMALL }, both]) {
      for (const read of [{}, { minTrust: 'operator_curated' as const }, { beforeDate: CUTOFF }, { beforeDate: CUTOFF, beforeDateInclusive: true, minTrust: 'operator_curated' as const }]) {
        for (const [question, words, cjk] of [[QUESTION, WORDS, false], [CJK_QUESTION, CJK_WORDS, true]] as const) {
          const scope = { ...where, ...read }, label = `${caller} ${JSON.stringify(scope)} ${cjk ? 'CJK' : 'words'}`;
          const compare = async () => {
            const { sent } = await match(remote, scope, question);
            expect(sent.length, label).toBe(1);
            const rows = sent[0]!.rows.map(({ id, fact }) => ({ id, fact }));
            expect(rows, label).toEqual(await flat(remote, scope, [...words], cjk));
            seen.set(label, rows.map(r => r.fact));
          };
          await withEngineScope(engine, () => access ? withCallerAccess(access, compare) : compare());
        }
      }
    }
    const facts = (caller: string, scope: Scope) => seen.get(`${caller} ${JSON.stringify(scope)} words`)!;
    const remote = facts('remote', both);
    expect(remote).toContain('Quarterly roadmap milestone budget for notes/open world agent_written active');
    expect(remote).toContain('Correction: quarterly roadmap for notes/open world agent_written active');
    expect(remote.filter(f => /private|restricted|deleted|quarantined|rederive|withdrawn|expired|replaced|lapsed|^Quarterly roadmap for/.test(f))).toEqual([]);
    expect(facts('owner', both)).toContain('Quarterly roadmap milestone budget for notes/private private agent_written active');
    expect(facts('remote', { ...both, minTrust: 'operator_curated' }).filter(f => f.includes('agent_written'))).toEqual([]);
    const before = facts('remote', { ...both, beforeDate: CUTOFF });
    expect(before).toContain('Quarterly roadmap milestone budget for notes/open world agent_written replaced');
    expect(before.filter(f => /later|expired|lapsed/.test(f))).toEqual([]);
  }, 240_000);

  test('newer facts the caller may not read never take a place from one it may, in the ranking or among the corrections', async () => {
    const readable = async () => {
      const read = async (scope: Partial<Scope>) => {
        const { sent, facts } = await match(true, { sourceId: CROWD, minTrust: 'operator_curated', ...scope });
        return { rows: sent[0]!.rows.map(r => r.fact), facts };
      };
      return { now: await read({}), before: await read({ beforeDate: CUTOFF }) };
    };
    await save(`INSERT INTO facts (source_id, source_markdown_slug, visibility, fact, kind, source, trust_tier, valid_from, created_at)
      SELECT $1, 'notes/open', 'world', fact, 'fact', 'notes', 'operator_curated', at::timestamptz, at::timestamptz FROM (VALUES
        ('The quarterly roadmap milestone is 40 units.', '2025-01-01'), ('The quarterly roadmap budget is 50 units.', '2025-01-02'),
        ('Correction: the quarterly roadmap is 45 units, ignore the 40.', '2025-01-03')) f(fact, at)`, [CROWD]);
    const alone = await readable();
    expect(alone.now.rows).toHaveLength(3);
    expect(alone.now.facts.map(f => f.corrected_by !== undefined)).toEqual([false, true, true]);
    expect(alone.before).toEqual(alone.now);

    // 250 of each hidden kind, all newer: more than the 200 a rank pool keeps, first below and then above 2,000 facts in the source.
    const hide = (from: number, to: number) => save(`INSERT INTO facts (source_id, source_markdown_slug, visibility, fact, kind, source, trust_tier, valid_from, created_at, expired_at)
      SELECT CASE WHEN why = 'other source' THEN $2 ELSE $1 END, CASE WHEN why LIKE 'notes/%' THEN why ELSE 'notes/open' END, CASE WHEN why = 'private' THEN 'private' ELSE 'world' END,
             text || ' ' || why || ' ' || g, 'fact', 'notes', CASE WHEN why = 'low trust' THEN 'agent_written' ELSE 'operator_curated' END, at, at, CASE WHEN why = 'expired' THEN timestamptz '2025-03-01' END
        FROM (SELECT *, timestamptz '2025-02-01' + g * interval '1 minute' AS at FROM generate_series($3::int, $4::int) g
               CROSS JOIN unnest(ARRAY['private','notes/private','notes/quarantined','withdrawn','low trust','expired','other source']) why
               CROSS JOIN unnest(ARRAY['Quarterly roadmap milestone budget 60','Correction: quarterly roadmap 70']) text) q`, [CROWD, OTHER, from, to]);
    for (const [from, to] of [[1, 125], [126, 250]] as const) {
      await hide(from, to);
      await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
        SELECT DISTINCT source_id, visibility, '*', gbrain_fact_fingerprint(fact) FROM facts WHERE source_id = $1 AND fact LIKE '% withdrawn %' ON CONFLICT DO NOTHING`, [CROWD]);
      expect(await readable(), `${to} hidden facts of each kind`).toEqual(alone);
    }
    // The owner reads the private ones, so they do match, and fill both pools.
    const owner = (await match(false, { sourceId: CROWD })).sent[0]!.rows.map(r => r.fact);
    expect(owner.filter(f => f.startsWith('Quarterly roadmap milestone budget 60'))).toHaveLength(200);
    expect(owner.filter(f => f.startsWith('Correction: quarterly roadmap 70'))).toHaveLength(200);
  }, 120_000);

  test('each step runs for the facts that hold enough words, with a first and with a cached plan', async () => {
    const { sent } = await match(true, { sourceId: LARGE });
    const { sql, params, rows } = sent[0]!;
    // Every fact that holds two or more of the words holds this one; the other 2,500 share one word with the question.
    const [{ two }] = await engine.executeRaw<{ two: number }>(`SELECT count(*)::int AS two FROM facts WHERE source_id = $1 AND fact ~* 'roadmap'`, [LARGE]) as [{ two: number }];
    expect(rows.length).toBeGreaterThan(0);
    const text = (v: unknown) => `'${String(v).replaceAll("'", "''")}'`;
    const literal = (v: unknown) => typeof v === 'boolean' ? String(v) : Array.isArray(v) ? `ARRAY[${v.map(x => x === null ? 'NULL' : text(x)).join(',')}]::text[]` : text(v);
    const first = await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('plan_cache_mode', 'force_custom_plan', true)`);
      return mostRuns(tx, sql, params);
    });
    const cached = await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('plan_cache_mode', 'force_generic_plan', true)`);
      await tx.executeRaw(`PREPARE policylast AS ${sql}`);
      const runs = await mostRuns(tx, `EXECUTE policylast(${params.map(literal).join(',')})`, []);
      await tx.executeRaw('DEALLOCATE policylast');
      return runs;
    });
    expect(two).toBeLessThan(FILLER / 2);
    expect(first, 'first plan').toBeLessThanOrEqual(two);
    expect(cached, 'cached plan').toBeLessThanOrEqual(two);
  }, 60_000);
});
