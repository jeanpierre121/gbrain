/**
 * `gbrain import` on a brain without managed persistence: finds the files whose page already stores them, many files per
 * statement and without a page lock. `importFromFile` judges each file (`onlyUnchanged`) over the pages and settings read
 * once for its batch, and one last read proves that no judged page changed since. A file that is not proven unchanged is
 * the caller's to import, as if it had not been looked at here.
 */
import type { BrainEngine, PageSnapshot } from './engine.ts';
import { hasGuardrails } from './guardrails.ts';
import { importFromFile, type ImportResult } from './import-file.ts';
import { pageSnapshotKey } from './page-snapshot-batch.ts';
import { nextImportBatch } from './persistence/import-mutations.ts';
import { readImportSnapshots } from './persistence/import-reads.ts';
import { bodyStorageOf } from './persistence/segmented-apply.ts';
import { registerSliceView } from './persistence/slice-memo.ts';
import { SAFE_FENCE_CHUNKER_VERSION } from './search/safe-chunks.ts';
import { isLostConnection, SETTLE_PAUSES_MS, throughConnectionLoss } from './settled-transaction.ts';
import { isMarkdownFilePath, resolveSlugForPath } from './sync.ts';

const BATCH_MAX_FILES = 100;
/** One or two files, when they did change, cost more trips with the batch reads than without. */
const MIN_FILES = 3;
/** What every file of a batch reads again with the same answer. */
const SHARED_READS = new Set<PropertyKey>(['getConfig', 'getAllConfig', 'getSource', 'readSourceRow', 'readManagedModeRows', 'getSourceStrictness']);

type FileOptions = Pick<NonNullable<Parameters<typeof importFromFile>[3]>, 'noEmbed' | 'sourceId' | 'activePack'>;
interface NamedFile { filePath: string; sourcePath: string; slug: string }
interface StoredFile extends NamedFile { stored: PageSnapshot }

function batchReads(engine: BrainEngine, sourceId: string, files: readonly StoredFile[]): BrainEngine {
  const pages = new Map(files.map(file => [pageSnapshotKey(sourceId, file.slug), file.stored.page]));
  const reads = new Map<string, Promise<unknown>>();
  return registerSliceView(new Proxy(engine, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (key === 'getPage') return async (slug: string, opts?: { sourceId?: string }) =>
      pages.get(pageSnapshotKey(opts?.sourceId ?? '', slug)) ?? target.getPage(slug, opts);
    if (!SHARED_READS.has(key)) return value.bind(target);
    return (...args: unknown[]) => {
      const id = JSON.stringify([key, ...args]);
      if (!reads.has(id)) reads.set(id, value.apply(target, args));
      return reads.get(id)!.then(answer => structuredClone(answer));
    };
  } }));
}

async function unchangedResults(engine: BrainEngine, files: readonly NamedFile[], opts: FileOptions): Promise<Map<string, ImportResult>> {
  const sourceId = opts.sourceId ?? 'default';
  const snapshots = await readImportSnapshots(engine, files.map(file => ({ slug: file.slug, sourceId })));
  const candidates = files.flatMap(file => {
    const stored = snapshots.get(pageSnapshotKey(sourceId, file.slug));
    return stored && !stored.page.deleted_at && bodyStorageOf(stored.page) !== 'segmented' ? [{ ...file, stored }] : [];
  });
  const results = new Map<string, ImportResult>();
  if (!candidates.length) return results;
  const reads = batchReads(engine, sourceId, candidates);
  for (const { filePath, sourcePath, slug } of candidates) {
    const result = await importFromFile(reads, filePath, sourcePath, { ...opts, onlyUnchanged: true })
      .catch((error: unknown) => { if (isLostConnection(error)) throw error; return null; });
    if (result?.status === 'skipped' && result.slug === slug && result.parsedPage && !result.error && !result.skip_reason) results.set(filePath, result);
  }
  const judged = candidates.filter(file => results.has(file.filePath));
  if (!judged.length) return results;
  const rows = await engine.executeRaw<{ id: number | string; revision: string }>(`SELECT id, knowledge_revision::text AS revision FROM pages
    WHERE id=ANY($1::int[]) AND deleted_at IS NULL AND text_projection_revision=knowledge_revision AND COALESCE(chunker_version,0)>=${SAFE_FENCE_CHUNKER_VERSION}`,
  [judged.map(file => Number(file.stored.page.id))]);
  const current = new Map(rows.map(row => [Number(row.id), row.revision]));
  for (const file of judged) if (current.get(Number(file.stored.page.id)) !== file.stored.revision) results.delete(file.filePath);
  return results;
}

/** Hands each unchanged file of `files` to `settle` and returns the others, in their order. */
export async function settleUnchangedImports(engine: BrainEngine, files: readonly string[], run: FileOptions & {
  sourcePathOf(file: string): string; held(sourcePath: string): boolean; settle(file: string, result: ImportResult): Promise<void>; signal?: AbortSignal;
}): Promise<readonly string[]> {
  if (files.length < MIN_FILES || hasGuardrails()) return files;
  const { sourcePathOf, held, settle, signal, ...opts } = run;
  const filesOf = new Map<string, number>();
  const named = files.map(filePath => {
    const sourcePath = sourcePathOf(filePath), slug = resolveSlugForPath(sourcePath);
    filesOf.set(slug, (filesOf.get(slug) ?? 0) + 1);
    return { filePath, sourcePath, slug };
  });
  const rest: string[] = [];
  for (let i = 0; i < files.length;) {
    if (signal?.aborted) return [...rest, ...files.slice(i)];
    let batch: NamedFile[];
    try { batch = named.slice(i, i + nextImportBatch(files, i, true, BATCH_MAX_FILES).length); } catch { return [...rest, ...files.slice(i)]; }
    // Two files with one slug are imported in their order: which of them owns the page depends on it.
    const asked = batch.filter(file => file.slug && filesOf.get(file.slug) === 1 && isMarkdownFilePath(file.sourcePath) && !held(file.sourcePath));
    const unchanged = asked.length ? await throughConnectionLoss(engine, () => unchangedResults(engine, asked, opts), SETTLE_PAUSES_MS.slice(0, 4)).catch(() => null)
      : new Map<string, ImportResult>();
    if (!unchanged) return [...rest, ...files.slice(i)];
    for (const { filePath } of batch) {
      const result = unchanged.get(filePath);
      if (result) await settle(filePath, result);
      else rest.push(filePath);
    }
    i += batch.length;
  }
  return rest;
}
