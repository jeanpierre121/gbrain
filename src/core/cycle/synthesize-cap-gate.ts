import type { BrainEngine } from '../engine.ts';

async function activeFileKeys(engine: BrainEngine, identity: string): Promise<Set<string> | null> {
  try {
    const rows = await engine.executeRaw<{ file_key: string }>(
      `SELECT DISTINCT regexp_replace(idempotency_key, ':c[0-9]+of[0-9]+$', '') AS file_key
         FROM minion_jobs WHERE starts_with(idempotency_key, $1)
           AND status NOT IN ('cancelled', 'dead')`,
      [`dream:synth-v2:${encodeURIComponent(identity)}:filename:`],
    );
    return new Set(rows.map(row => row.file_key));
  } catch (e) {
    process.stderr.write(`[dream] cap pre-check failed, using the per-chunk check: ${e instanceof Error ? e.message : String(e)}\n`);
    return null;
  }
}

export async function spentCapGate(engine: BrainEngine, identity: string, spent: boolean) {
  let keys = spent ? await activeFileKeys(engine, identity) : undefined;
  return async (fileKey: string): Promise<boolean> => {
    if (keys === undefined) keys = await activeFileKeys(engine, identity);
    return keys !== null && !keys.has(fileKey);
  };
}
