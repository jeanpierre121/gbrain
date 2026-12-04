/**
 * maybeRunWorkerStartupRecovery (src/commands/jobs.ts) — the bare-worker
 * arm of the orphaned-private-queue recovery net. A deployment that starts
 * `gbrain jobs work` directly (no supervisor) must still recover crashed
 * dream-inline-* queues; supervised children (GBRAIN_SUPERVISED=1) skip it
 * because their supervisor already ran the scan. Pins:
 *   - unsupervised env → orphan cancelled with the worker-startup reason;
 *   - GBRAIN_SUPERVISED=1 → fixture untouched;
 *   - a throwing queue → resolves (recovery failure never kills the worker);
 *   - structurally: the 'work' handler awaits the recovery right after
 *     ensureSchema, before the worker/work loop is constructed.
 *
 * Env is passed EXPLICITLY (the function's `env` parameter) so this file
 * never mutates process.env (isolation rule R1).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { maybeRunWorkerStartupRecovery } from '../src/commands/jobs.ts';
import { surfaceFileSource } from './helpers/source-surface.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;
let queueSeq = 0;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' }); // in-memory
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  // Targeted DELETE preserves the `config.version` key that
  // MinionQueue.ensureSchema requires (full resetPgliteState wipes it).
  await engine.executeRaw('DELETE FROM minion_jobs');
});

/** Orphan fixture: waiting 'subagent' child, terminal owner, aged updated_at. */
async function seedOrphanQueue(): Promise<{ queueName: string; childId: number }> {
  const queueName = `dream-inline-worker-recovery-${++queueSeq}`;
  const owner = await queue.add('autopilot-cycle', {});
  await engine.executeRaw(
    `UPDATE minion_jobs SET status = 'completed', finished_at = now() WHERE id = $1`,
    [owner.id],
  );
  const child = await queue.add(
    'subagent',
    { prompt: 'orphan fixture' },
    {
      queue: queueName,
      private_queue_owner_job_id: owner.id,
      private_queue_owner_token: 'worker-recovery-token',
      private_queue_lease_ms: 600_000,
    },
    { allowProtectedSubmit: true },
  );
  await engine.executeRaw(
    `UPDATE minion_jobs SET updated_at = now() - interval '5 minutes' WHERE id = $1`,
    [child.id],
  );
  return { queueName, childId: child.id };
}

async function childRow(id: number): Promise<{ status: string; error_text: string | null }> {
  const rows = await engine.executeRaw<{ status: string; error_text: string | null }>(
    `SELECT status, error_text FROM minion_jobs WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}

describe('maybeRunWorkerStartupRecovery', () => {
  test('unsupervised (GBRAIN_SUPERVISED unset) cancels the orphan with the worker-startup reason', async () => {
    const { childId } = await seedOrphanQueue();

    await maybeRunWorkerStartupRecovery(queue, {});

    const row = await childRow(childId);
    expect(row.status).toBe('cancelled');
    expect(row.error_text).toStartWith('private_queue_reconciled:');
    expect(row.error_text).toContain('worker startup recovery');
  });

  test('GBRAIN_SUPERVISED=1 skips recovery entirely (supervisor already ran it)', async () => {
    const { childId } = await seedOrphanQueue();

    await maybeRunWorkerStartupRecovery(queue, { GBRAIN_SUPERVISED: '1' });

    const row = await childRow(childId);
    expect(row.status).toBe('waiting');
    expect(row.error_text).toBeNull();
  });

  test('a throwing queue resolves without throwing (recovery failure never kills the worker)', async () => {
    class ThrowingQueue extends MinionQueue {
      override async reconcileOrphanedPrivateQueues(): Promise<never> {
        throw new Error('injected recovery failure');
      }
    }
    await expect(
      maybeRunWorkerStartupRecovery(new ThrowingQueue(engine), {}),
    ).resolves.toBeUndefined();
  });

  test('verified readiness lets supervised workers recover orphaned queues on every start', async () => {
    const { childId } = await seedOrphanQueue();
    await maybeRunWorkerStartupRecovery(queue, { GBRAIN_SUPERVISED: '1' }, true);
    const row = await childRow(childId);
    expect(row.status).toBe('cancelled');
    expect(row.error_text).toContain('worker startup recovery');
  });

});

describe('a fresh cycle lock that can own the queue keeps a lapsed-lease queue live', () => {
  afterEach(async () => {
    await engine.executeRaw('DELETE FROM gbrain_cycle_locks');
  });

  /** A CLI dream still in its submit loop: no owner job, lapsed lease, nothing touched lately. */
  async function seedSubmitLoopQueue(sourceId?: string): Promise<{ queueName: string; childId: number }> {
    const queueName = `dream-inline-worker-recovery-${++queueSeq}`;
    const child = await queue.add(
      'subagent',
      { prompt: 'submit loop fixture', ...(sourceId ? { source_id: sourceId } : {}) },
      { queue: queueName, private_queue_owner_token: 'cli-dream', private_queue_lease_ms: 600_000 },
      { allowProtectedSubmit: true },
    );
    await engine.executeRaw(
      `UPDATE minion_jobs
          SET created_at = now() - interval '11 minutes',
              updated_at = now() - interval '11 minutes',
              private_queue_lease_until = now() - interval '1 minute'
        WHERE id = $1`,
      [child.id],
    );
    return { queueName, childId: child.id };
  }

  interface CycleLockFixture { id: string; refreshedAgoS?: number; acquiredAgoS?: number }

  async function seedCycleLock(lock: CycleLockFixture): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
       VALUES ($1, 4, 'test-host', now() - ($2 || ' seconds')::interval, now() + interval '5 minutes', now() - ($3 || ' seconds')::interval)`,
      [lock.id, String(lock.acquiredAgoS ?? 1800), String(lock.refreshedAgoS ?? 30)],
    );
  }

  test.each([
    ['its own source lock', 'default', 'gbrain-cycle:default'],
    ['the global lock', 'default', 'gbrain-cycle'],
    ['the global lock when the queue records no source', undefined, 'gbrain-cycle'],
  ])('survives worker startup recovery under %s', async (_label, sourceId, lockId) => {
    const { queueName, childId } = await seedSubmitLoopQueue(sourceId);
    await seedCycleLock({ id: lockId });

    expect(await queue.classifyPrivateQueueForRecovery(queueName)).toBe('live');
    await maybeRunWorkerStartupRecovery(queue, {});

    expect((await childRow(childId)).status).toBe('waiting');
  });

  test.each<[string, string | undefined, CycleLockFixture | undefined]>([
    ['no cycle lock exists', 'default', undefined],
    ['the lock was last refreshed over 5 minutes ago', 'default', { id: 'gbrain-cycle:default', refreshedAgoS: 600 }],
    ['the lock was acquired after the queue was born', 'default', { id: 'gbrain-cycle:default', acquiredAgoS: 120 }],
    ['the lock belongs to another source', 'default', { id: 'gbrain-cycle:other' }],
    ['the queue records no source and the lock is a source lock', undefined, { id: 'gbrain-cycle:other' }],
    ['the queue records no source and the lock only shares the prefix', undefined, { id: 'gbrain-cycle-extra' }],
  ])('is cancelled when %s', async (_label, sourceId, lock) => {
    const { queueName, childId } = await seedSubmitLoopQueue(sourceId);
    if (lock) await seedCycleLock(lock);

    expect(await queue.classifyPrivateQueueForRecovery(queueName)).toBe('orphan');
    await maybeRunWorkerStartupRecovery(queue, {});

    const row = await childRow(childId);
    expect(row.status).toBe('cancelled');
    expect(row.error_text).toContain('worker startup recovery');
  });

  test('is cancelled when a recorded owner job is terminal, even under a fresh older global lock', async () => {
    const { queueName, childId } = await seedOrphanQueue();
    await seedCycleLock({ id: 'gbrain-cycle' });

    expect(await queue.classifyPrivateQueueForRecovery(queueName)).toBe('orphan');
    await maybeRunWorkerStartupRecovery(queue, {});

    expect((await childRow(childId)).status).toBe('cancelled');
  });
});

// Structural (separate suite so the behavioral tests above stay classified
// behavioral; binding name is deliberately non-generic so the classifier's
// reference heuristic can't leak onto sibling suites).
describe('work-handler recovery placement (structural)', () => {
  test('the work handler awaits recovery right after ensureSchema, before the worker spawns', () => {
    // W4 jobs: the work handler is src/commands/jobs/work.ts.
    const jobsSource = surfaceFileSource('jobs', 'src/commands/jobs/work.ts');
    const callSite = 'await maybeRunWorkerStartupRecovery(queue, process.env, true);';
    const callIdx = jobsSource.indexOf(callSite);
    expect(callIdx).toBeGreaterThan(-1);
    // Exactly one call site — the work handler.
    expect(jobsSource.indexOf(callSite, callIdx + 1)).toBe(-1);
    // Anchored immediately after the schema guard…
    const ensureIdx = jobsSource.lastIndexOf('await queue.ensureSchema();', callIdx);
    expect(ensureIdx).toBeGreaterThan(-1);
    expect(callIdx - ensureIdx).toBeLessThan(400);
    const readinessIdx = jobsSource.lastIndexOf('await checkWorkerStartup(', callIdx);
    expect(readinessIdx).toBeGreaterThan(-1);
    expect(readinessIdx).toBeLessThan(ensureIdx);
    // …and BEFORE the work loop's worker is even constructed.
    const workerIdx = jobsSource.indexOf('new MinionWorker(engine', callIdx);
    expect(workerIdx).toBeGreaterThan(callIdx);
  });
});
