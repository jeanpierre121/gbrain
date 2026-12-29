/**
 * `gbrain import` of a folder on a brain without managed persistence: the files whose page already stores them.
 *
 * 1. Protects: an unchanged file costs a share of a few statements per 100 files, no transaction and no written row; a file
 *    is called unchanged only when importing that file alone says so with the same result; a page another writer changes
 *    between the batch's reads and its answer, and every file the batch cannot judge, is imported as before; the counts,
 *    the callback, the warnings and a held file stay the same.
 * 2. Fails when: each unchanged file gets its own reads or its own transaction again (about 20 round trips each before), the
 *    closing check is dropped (a page rewritten or deleted meanwhile stays as it is without an error), or a file with its
 *    own message or its own row to write is settled in a batch.
 * 3. Existing coverage: persistence-import-batch (managed imports) and import-resume (counts) never look at the statements
 *    of an unmanaged import or at a writer beside it.
 * 4. Seams: none; the engine's batch read is wrapped to let another writer in after it.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { settleUnchangedImports } from '../src/core/import-unchanged.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-import-unchanged-')));
const trace = join(home, 'trace.jsonl');
const note = (title: string, body = `Notes about ${title}.`, extra = '') => `---\ntype: note\ntitle: ${title}\n${extra}---\n\n# ${title}\n\n${body}\n`;
const WRITTEN = ['pages', 'content_chunks', 'tags', 'links', 'page_versions', 'timeline_entries', 'raw_data', 'facts', 'page_write_guards'];

for (const backend of testBackends()) describe(`unchanged files of an unmanaged import (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let folders = 0;

  beforeAll(async () => {
    if (backend === 'pglite') { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); return; }
    await withEnv({ GBRAIN_SQL_TRACE: trace, GBRAIN_SQL_TRACE_LABEL: 'import-unchanged' }, async () => { ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!)); });
  }, 240_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  /** A folder of its own, whose pages no other test of this file has. */
  function folder(files: Record<string, string | Uint8Array>) {
    const at = `${backend}${++folders}`, root = join(home, at);
    const write = (more: Record<string, string | Uint8Array>) => { for (const [path, text] of Object.entries(more)) { const file = join(root, at, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); } };
    write(files);
    return { root, write, path: (path: string) => join(root, at, path), rel: (path: string) => `${at}/${path}`, slug: (name: string) => `${at}/${name}` };
  }
  async function run(root: string, args: string[] = [], opts: Parameters<typeof runImport>[2] = {}) {
    const said: string[] = [];
    const err = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { said.push(parts.map(String).join(' ')); });
    const warn = spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => { said.push(parts.map(String).join(' ')); });
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const raw = spyOn(process.stderr, 'write').mockImplementation(((text: unknown) => { said.push(String(text)); return true; }) as typeof process.stderr.write);
    try {
      const { imported, skipped, errors, failures } = await withEnv({ GBRAIN_HOME: join(home, 'home') }, () => runImport(engine, [root, '--no-embed', '--source', 'default', ...args], opts));
      return { imported, skipped, errors, failures, said };
    } finally { err.mockRestore(); warn.mockRestore(); log.mockRestore(); raw.mockRestore(); }
  }
  /** The files a run over `paths` would still import one by one. */
  async function left(f: ReturnType<typeof folder>, paths: string[], on: BrainEngine = engine) {
    const settled = new Map<string, unknown>();
    const rest = await settleUnchangedImports(on, paths.map(f.path), { noEmbed: true, sourceId: 'default', sourcePathOf: file => file.slice(f.root.length + 1), held: () => false,
      settle: async (file, result) => { settled.set(file, result); } });
    return { rest: rest.map(file => file.slice(f.path('').length + 1)), settled };
  }
  const written = async () => Object.fromEntries(await Promise.all(WRITTEN.map(async table => [table,
    (await engine.executeRaw<{ row: string }>(`SELECT xmin::text || ctid::text AS row FROM ${table} ORDER BY 1`)).map(r => r.row).join(' ')])));
  async function counted(act: () => Promise<unknown>): Promise<StatementRecord[]> {
    if (engine.kind === 'pglite') { const counter = countPgliteStatements(engine as PGLiteEngine); try { await act(); } finally { counter.stop(); } return counter.records; }
    const started = performance.timeOrigin + performance.now(); await act(); const ended = performance.timeOrigin + performance.now();
    await Bun.sleep(1500); // The trace flushes every second.
    return readSqlTrace(trace).filter(record => record.t >= started && record.t <= ended);
  }
  /** Lets another writer in once, right after the batch has read its pages. */
  function afterBatchRead(act: () => Promise<void>) {
    const real = engine.readPageSnapshotsBatch.bind(engine);
    let done = false;
    return spyOn(engine, 'readPageSnapshotsBatch').mockImplementation(async (...args: Parameters<typeof real>) => { const read = await real(...args); if (!done) { done = true; await act(); } return read; });
  }

  test('more unchanged files cost no more statements, no transaction and no written row', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `n${String(i).padStart(2, '0')}.md`);
    const small = folder(Object.fromEntries(names.slice(0, 10).map(name => [name, note(`Small ${name}`)])));
    const large = folder(Object.fromEntries(names.map(name => [name, note(`Large ${name}`, `Text of ${name}.`, 'tags: [one, two]\n')])));
    expect(await run(small.root)).toMatchObject({ imported: 10, skipped: 0, errors: 0 });
    expect(await run(large.root)).toMatchObject({ imported: 40, skipped: 0, errors: 0 });
    const before = await written();
    const ten = await counted(async () => expect(await run(small.root)).toMatchObject({ imported: 0, skipped: 10, errors: 0, failures: [] }));
    const forty = await counted(async () => expect(await run(large.root)).toMatchObject({ imported: 0, skipped: 40, errors: 0, failures: [] }));
    expect(forty.length - ten.length).toBeLessThan(5);
    expect(await written()).toEqual(before);
  }, 240_000);

  test('a changed, new, moved, deleted or differently stored file is imported, beside unchanged ones', async () => {
    const f = folder({ ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`same${i}.md`, note(`Same ${i}`)])),
      'body.md': note('Body'), 'title.md': note('Title'), 'tags.md': note('Tags', undefined, 'tags: [one]\n'), 'moves.md': note('Moves'), 'deleted.md': note('Deleted'), 'edited.md': note('Edited'), 'origin.md': note('Origin') });
    await run(f.root);
    f.write({ 'body.md': note('Body', 'New text.'), 'title.md': note('Title two', 'Notes about Title.'), 'tags.md': note('Tags', undefined, 'tags: [one, added]\n'), 'new.md': note('New') });
    mkdirSync(f.path('moved'), { recursive: true }); renameSync(f.path('moves.md'), f.path('moved/moves.md'));
    await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE slug=$1', [f.slug('deleted')]);
    await importFromFile(engine, (writeFileSync(join(home, 'elsewhere.md'), note('Edited', 'Edited in the brain.')), join(home, 'elsewhere.md')), f.rel('edited.md'), { noEmbed: true, sourceId: 'default' });
    await engine.executeRaw("UPDATE pages SET source_path='old/place.md' WHERE slug=$1", [f.slug('origin')]);
    const same = Array.from({ length: 8 }, (_, i) => `same${i}.md`), other = ['body.md', 'title.md', 'tags.md', 'new.md', 'moved/moves.md', 'deleted.md', 'edited.md', 'origin.md'];
    expect((await left(f, [...same.slice(0, 4), ...other, ...same.slice(4)])).rest).toEqual(other);
    expect(await run(f.root)).toMatchObject({ errors: 0, failures: [] });
    const text = async (name: string) => { const page = await engine.getPage(f.slug(name), { sourceId: 'default' }); return page && `${page.title}|${page.compiled_truth.trim().split('\n').at(-1)}|${page.source_path}`; };
    expect(await Promise.all(['body', 'title', 'new', 'moved/moves', 'edited', 'origin'].map(text))).toEqual([
      `Body|New text.|${f.rel('body.md')}`, `Title two|Notes about Title.|${f.rel('title.md')}`, `New|Notes about New.|${f.rel('new.md')}`, `Moves|Notes about Moves.|${f.rel('moved/moves.md')}`,
      `Edited|Notes about Edited.|${f.rel('edited.md')}`, `Origin|Notes about Origin.|${f.rel('origin.md')}`]);
    expect((await engine.getTags(f.slug('tags'), { sourceId: 'default' })).sort()).toEqual(['added', 'one']);
  }, 240_000);

  test('no change is missed: a date, other text of the same size and time, a removed line, a half stored page, a page deleted and restored', async () => {
    const dated = (title: string, day: string, body?: string) => note(title, body, `date: ${day}\n`);
    const names = ['date', 'size', 'shorter', 'type', 'half', 'emptied', 'restored', 'restoredold'];
    const f = folder({ ...Object.fromEntries(names.map(name => [`${name}.md`, dated(name, '2026-01-02', `Notes about ${name}.\n\nSecond line.`)])), ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`same${i}.md`, dated(`Same ${i}`, '2026-01-02')])) });
    await run(f.root);
    const page = async (name: string) => (await engine.getPage(f.slug(name), { sourceId: 'default' }))!;
    const chunks = async (name: string) => (await engine.getChunks(f.slug(name), { sourceId: 'default' })).length;
    const { atime, mtime } = statSync(f.path('size.md')), stored = { half: await chunks('half'), emptied: (await page('emptied')).compiled_truth };
    f.write({ 'date.md': dated('date', '2025-06-07', 'Notes about date.\n\nSecond line.'), 'size.md': dated('size', '2026-01-02', 'Notes about size.\n\nSecond lime.'), 'shorter.md': dated('shorter', '2026-01-02'),
      'type.md': dated('type', '2026-01-02', 'Notes about type.\n\nSecond line.').replace('type: note', 'type: concept'), 'restored.md': dated('restored', '2026-01-02', 'Written while the page was deleted.') });
    utimesSync(f.path('size.md'), atime, mtime);
    const change = (set: string, name: string) => engine.executeRaw(`UPDATE pages SET ${set} WHERE slug=$1`, [f.slug(name)]);
    await engine.executeRaw('DELETE FROM content_chunks WHERE page_id=$1', [(await page('half')).id]); await change('text_projection_revision=NULL', 'half');
    await change("compiled_truth='', content_hash=NULL, text_projection_revision=NULL", 'emptied');
    for (const name of ['restored', 'restoredold']) { await change('deleted_at=now()', name); await change('deleted_at=NULL', name); }
    await change("compiled_truth='Text of an older version.', content_hash='0'", 'restoredold');
    expect((await left(f, ['same0.md', 'same1.md', ...names.map(name => `${name}.md`), 'same2.md', 'same3.md'])).rest).toEqual(names.map(name => `${name}.md`));
    expect(await run(f.root)).toMatchObject({ errors: 0, failures: [] });
    expect(new Date((await page('date')).effective_date!).toISOString().slice(0, 10)).toBe('2025-06-07');
    expect((await page('size')).compiled_truth).toContain('Second lime.'); expect((await page('shorter')).compiled_truth).not.toContain('Second line.');
    expect((await page('type')).type).toBe('concept'); expect((await page('restored')).compiled_truth).toContain('Written while the page was deleted.');
    expect((await page('restoredold')).compiled_truth).toContain('Notes about restoredold.'); expect((await page('emptied')).compiled_truth).toBe(stored.emptied);
    expect(await chunks('half')).toBe(stored.half); expect(await chunks('emptied')).toBeGreaterThan(0);
  }, 240_000);

  test('a file is called unchanged only when importing it alone says the same', async () => {
    const f = folder({
      'plain.md': 'no frontmatter, one line\n', 'empty.md': '', 'only-head.md': '---\ntype: note\ntitle: Only head\n---\n', 'broken.md': '---\ntitle: "open quote\ntype: note\n---\n\nbody\n',
      'crlf.md': note('Crlf').replace(/\n/g, '\r\n'), 'bom.md': `\uFEFF${note('Bom')}`, 'bytes.md': Buffer.concat([Buffer.from(note('Bytes')), Buffer.from([0xff, 0xfe, 0x20, 0x00, 0x0a])]),
      'private.md': note('Private', undefined, 'private: true\n'), 'timeline.md': `${note('Timeline')}\n---\n\n- **2026-01-02** | source - made-up event\n`,
      'long.md': note('Long', 'made-up words on a long line\n'.repeat(3000)), 'other-slug.md': note('Other slug', undefined, 'slug: somewhere/else\n'),
      'Two Names.md': note('Two names'), 'two-names.md': note('Two names again'), 'code.ts': 'export const a = 1;\n', 'page.mdx': note('Mdx'),
      ...Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`same${i}.md`, note(`Same ${i}`)])),
    });
    f.write({ 'Kept Slug.md': note('Kept slug', undefined, `slug: "${f.slug('Kept Slug')}"\n`) });
    await run(f.root); await run(f.root);
    const all = ['plain.md', 'empty.md', 'only-head.md', 'broken.md', 'crlf.md', 'bom.md', 'bytes.md', 'private.md', 'timeline.md', 'long.md', 'other-slug.md', 'Two Names.md', 'two-names.md', 'page.mdx', 'Kept Slug.md', 'same0.md', 'same1.md', 'same2.md'];
    const { rest, settled } = await left(f, all);
    for (const name of ['other-slug.md', 'Two Names.md', 'two-names.md', 'Kept Slug.md', 'long.md']) expect(rest).toContain(name);
    for (const name of ['plain.md', 'crlf.md', 'bom.md', 'private.md', 'timeline.md', 'same0.md', 'same1.md', 'same2.md']) expect(rest).not.toContain(name);
    const before = await written();
    for (const [file, result] of settled) expect(result).toEqual(await importFromFile(engine, file, file.slice(f.root.length + 1), { noEmbed: true, sourceId: 'default' }));
    expect({ ...await written(), page_write_guards: '' }).toEqual({ ...before, page_write_guards: '' });
  }, 240_000);

  test('two files of one page are never settled, however far apart they are', async () => {
    const f = folder({ 'Far Apart.md': note('Far apart'), 'far-apart.md': note('Far apart') });
    await run(f.root);
    const between = Array.from({ length: 250 }, (_, i) => `absent${i}.md`);
    expect((await left(f, ['Far Apart.md', ...between, 'far-apart.md'])).rest).toEqual(['Far Apart.md', ...between, 'far-apart.md']);
  }, 240_000);

  test('a note and a code file of one page are imported in their order, so the note stays', async () => {
    const f = folder(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`n${i}.md`, note(`N ${i}`)])));
    const page = f.slug('').slice(0, -1);
    f.write({ [`../${page}.ts`]: 'export const tool = 1;\n', [`../${page}-ts.md`]: note('Tool') });
    for (let i = 0; i < 3; i++) {
      await run(f.root, [], { strategy: 'auto' });
      expect((await engine.getPage(`${page}-ts`, { sourceId: 'default' }))?.compiled_truth).toContain('Notes about Tool.');
    }
  }, 240_000);

  test('a file whose page belongs to another file says so once', async () => {
    const f = folder({ 'Foo Bar.md': note('Foo'), 'a.md': note('A'), 'b.md': note('B') });
    await run(f.root);
    f.write({ 'Foo Bar!.md': note('Foo again') });
    const again = await run(f.root, [], { exclude: ['**/Foo Bar.md'] });
    expect(again).toMatchObject({ imported: 0, errors: 0 });
    expect(again.said.filter(line => line.includes('slug collision'))).toHaveLength(1);
  }, 240_000);

  test('a page another writer changes while the batch is judged is imported', async () => {
    const f = folder(Object.fromEntries(['rewritten', 'softdeleted', 'gone', 'tagged', 'same'].map(name => [`${name}.md`, note(name)])));
    await run(f.root);
    writeFileSync(join(home, 'race.md'), note('rewritten', 'Another writer.'));
    const race = afterBatchRead(async () => {
      await importFromFile(engine, join(home, 'race.md'), f.rel('rewritten.md'), { noEmbed: true, sourceId: 'default' });
      await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE slug=$1', [f.slug('softdeleted')]);
      await engine.executeRaw('DELETE FROM pages WHERE slug=$1', [f.slug('gone')]);
      await engine.addTag(f.slug('tagged'), 'late', { sourceId: 'default' });
    });
    try { expect(await run(f.root)).toMatchObject({ imported: 4, skipped: 1, errors: 0 }); } finally { race.mockRestore(); }
    for (const name of ['rewritten', 'softdeleted', 'gone']) expect((await engine.getPage(f.slug(name), { sourceId: 'default' }))?.compiled_truth).toContain(`Notes about ${name}.`);
    expect(await engine.getTags(f.slug('tagged'), { sourceId: 'default' })).toEqual(['late']);
  }, 240_000);

  test('a batch read that fails leaves every file to its own import', async () => {
    const f = folder(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`n${i}.md`, note(`N ${i}`)])));
    await run(f.root);
    const broken = spyOn(engine, 'readPageSnapshotsBatch').mockImplementation(async () => { throw new Error('connection closed'); });
    try { expect(await run(f.root)).toMatchObject({ imported: 0, skipped: 5, errors: 0, failures: [] }); expect(broken).toHaveBeenCalled(); } finally { broken.mockRestore(); }
    // A dropped connection comes back: the batch is read again. An embedded database has no connection to lose.
    const dropped = spyOn(engine, 'readPageSnapshotsBatch').mockImplementationOnce(async () => { throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' }); });
    try { expect(await run(f.root)).toMatchObject({ imported: 0, skipped: 5, errors: 0, failures: [] }); expect(dropped).toHaveBeenCalledTimes(backend === 'postgres' ? 2 : 1); } finally { dropped.mockRestore(); }
  }, 240_000);

  test('a folder that can no longer be read after the walk leaves its files to their own import', async () => {
    const f = folder({ 'a.md': note('A'), 'gone/b.md': note('B'), 'z.md': note('Z') });
    await run(f.root);
    rmSync(f.path('gone'), { recursive: true }); symlinkSync('gone', f.path('gone'));
    expect((await left(f, ['a.md', 'gone/b.md', 'z.md'])).rest).toContain('gone/b.md');
  }, 240_000);

  test('the callback hears of every file once, a held file is not judged, and a file with a warning warns once', async () => {
    const f = folder({ 'a.md': note('A'), 'b.md': note('B'), 'c.md': note('C'), 'held.md': note('Held'), 'long.md': note('Long', 'made-up words on a long line\n'.repeat(3000)), 'other-slug.md': note('Other', undefined, 'slug: somewhere/else\n') });
    await run(f.root);
    f.write({ 'held.md': note('Held', 'Not to be read.') });
    const heard: Array<[string, string]> = [];
    const again = await run(f.root, backend === 'postgres' ? ['--workers', '2'] : [], { heldPaths: new Set([f.rel('held.md')]), onFileResult: async (path, _file, result) => { heard.push([path, result.status]); } });
    expect(again).toMatchObject({ imported: 0, skipped: 6, errors: 1, failures: [{ path: f.rel('other-slug.md') }] });
    expect(heard.sort()).toEqual(['a.md', 'b.md', 'c.md', 'long.md', 'other-slug.md'].map(name => [f.rel(name), 'skipped']));
    expect(again.said.filter(line => line.includes(f.slug('long')))).toHaveLength(1);
    expect(again.said.filter(line => line.includes('other-slug.md'))).toHaveLength(1);
    expect((await engine.getPage(f.slug('held'), { sourceId: 'default' }))?.compiled_truth).toContain('Notes about Held.');
  }, 240_000);
});
