/**
 * Lock host identity (`GBRAIN_LOCK_HOST`). The dead-holder reaper compares
 * the lock row's holder_host with the local host and, on a match, probes
 * the holder PID. Hosts whose hostname is not unique per process space
 * break that: every Modal container reports hostname `modal` and runs its
 * worker as PID 2, so a live holder in another container looked like a dead
 * local process and was reaped after HOLDER_TAKEOVER_GRACE_MS (the
 * `lock_stolen` cycle reports of 2026-08 and the aborted first dream on
 * 2026-09-02). With a per-container identity every other container is
 * `cross_host` and only the TTL plus steal grace can take a lock over.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  classifyHolderLiveness, lockHostIdentity, reapDeadHolderLocks, tryAcquireDbLock, inspectLock,
  HOLDER_TAKEOVER_GRACE_MS,
} from '../src/core/db-lock.ts';
import { acquirePageEmbeddingLease, pageEmbeddingLeaseId } from '../src/core/page-embedding-lease.ts';
import { runBreakLock } from '../src/core/sync-lock.ts';
import { computeSupervisorAuditFilename } from '../src/core/minions/handlers/supervisor-audit.ts';
import { ExitCodes, MinionSupervisor, supervisorLockId } from '../src/core/minions/supervisor.ts';
import { readSupervisorPid } from '../src/core/minions/supervisor-pid.ts';
import { runJobsSupervisor } from '../src/commands/jobs/supervisor.ts';

const deadPid = (_pid: number, _sig: number) => { const e: NodeJS.ErrnoException = new Error('no such process'); e.code = 'ESRCH'; throw e; };

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 30_000);
afterAll(async () => { await engine.disconnect(); });
afterEach(async () => { await engine.executeRaw('DELETE FROM gbrain_cycle_locks'); });

const IDENTITY = 'lock-host-example';

describe('lockHostIdentity', () => {
  test('defaults to os.hostname()', async () => {
    await withEnv({ GBRAIN_LOCK_HOST: undefined }, async () => {
      expect(lockHostIdentity()).toBe(hostname());
    });
  });
  test('GBRAIN_LOCK_HOST overrides it; blank falls back', async () => {
    await withEnv({ GBRAIN_LOCK_HOST: 'modal:ta-01ABC' }, async () => {
      expect(lockHostIdentity()).toBe('modal:ta-01ABC');
    });
    await withEnv({ GBRAIN_LOCK_HOST: '   ' }, async () => {
      expect(lockHostIdentity()).toBe(hostname());
    });
  });
});

describe('classifyHolderLiveness across containers', () => {
  const old = HOLDER_TAKEOVER_GRACE_MS * 10;
  test('the Modal failure: same hostname, dead PID, old enough → dead_eligible (what reaped the dream)', () => {
    expect(classifyHolderLiveness(2, 'modal', old, { localHost: 'modal', processKill: deadPid })).toBe('dead_eligible');
  });
  test('per-container identities: another container is cross_host even with a dead PID', () => {
    expect(classifyHolderLiveness(2, 'modal:ta-A', old, { localHost: 'modal:ta-B', processKill: deadPid })).toBe('cross_host');
  });
  test('the local container still reaps its own dead holder', () => {
    expect(classifyHolderLiveness(2, 'modal:ta-A', old, { localHost: 'modal:ta-A', processKill: deadPid })).toBe('dead_eligible');
  });
});

describe('tryAcquireDbLock + reapDeadHolderLocks with GBRAIN_LOCK_HOST (PGLite)', () => {
  test('the lock row carries the override, and a different identity never reaps it', async () => {
    const handle = await withEnv({ GBRAIN_LOCK_HOST: 'modal:ta-A' }, () => tryAcquireDbLock(engine, 'gbrain-cycle:default', 5));
    expect(handle).not.toBeNull();
    try {
      const snap = await inspectLock(engine, 'gbrain-cycle:default');
      expect(snap?.holder_host).toBe('modal:ta-A');
      // Another container (identity B), even with a PID probe that says dead
      // and any age: cross_host, nothing reaped.
      const r = await reapDeadHolderLocks(engine, { localHost: 'modal:ta-B', processKill: deadPid });
      expect(r.reapedIds).not.toContain('gbrain-cycle:default');
      expect(await inspectLock(engine, 'gbrain-cycle:default')).not.toBeNull();
    } finally {
      await handle!.release();
    }
  });
});

describe('every reader of the default identity agrees with the row writer', () => {
  test('page embedding records the configured holder host', async () => {
    await withEnv({ GBRAIN_LOCK_HOST: IDENTITY }, async () => {
      await using lease = await acquirePageEmbeddingLease(engine, 42);
      expect(lease.busy).toBe(false);
      expect((await inspectLock(engine, pageEmbeddingLeaseId(42)))?.holder_host).toBe(IDENTITY);
    });
  });
  test('classifyHolderLiveness with no localHost', async () => {
    await withEnv({ GBRAIN_LOCK_HOST: IDENTITY }, () => {
      const old = HOLDER_TAKEOVER_GRACE_MS * 10;
      expect(classifyHolderLiveness(2, IDENTITY, old, { processKill: deadPid })).toBe('dead_eligible');
      expect(classifyHolderLiveness(2, hostname(), old, { processKill: deadPid })).toBe('cross_host');
    });
  });

  test('runBreakLock: a dead holder under the identity is local and breakable; without the variable it is another host', async () => {
    const dead = Bun.spawn(['true']);
    await dead.exited;
    const seed = () => engine.executeRaw(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
       VALUES ('gbrain-sync:default', $1, $2, now() - interval '5 minutes', now() + interval '5 minutes', now() - interval '5 minutes')`,
      [dead.pid, IDENTITY]);
    const breakIt = () => runBreakLock(engine, 'gbrain-sync:default', 'default', { force: false, json: true });
    await seed();
    await withEnv({ GBRAIN_LOCK_HOST: undefined }, async () => {
      expect(await breakIt()).toBe(1);
    });
    await withEnv({ GBRAIN_LOCK_HOST: IDENTITY }, async () => {
      expect(await breakIt()).toBe(0);
    });
    expect(await inspectLock(engine, 'gbrain-sync:default')).toBeNull();
  });

  test('a supervisor start reads a holder under the identity as this host (no cross-host wait), and its PID file records the identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-host-start-'));
    const pidFile = join(dir, 'sup.pid');
    await withEnv({ GBRAIN_LOCK_HOST: IDENTITY, GBRAIN_SUPERVISOR_LOCK_WAIT_SECONDS: '1' }, async () => {
      const holder = await tryAcquireDbLock(engine, supervisorLockId('default'), 5);
      expect(holder).not.toBeNull();
      const onSpy = spyOn(process, 'on').mockImplementation((() => process) as never);
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await new MinionSupervisor(engine, { cliPath: '/bin/sh', healthInterval: 0, json: true, pidFile }).start().catch(() => undefined);
        expect(exitSpy).toHaveBeenCalledWith(ExitCodes.LOCK_HELD);
        expect(errorSpy.mock.calls.map(c => String(c[0])).join('\n')).not.toContain('Waiting up to');
        expect(readSupervisorPid(pidFile).host).toBe(IDENTITY);
      } finally {
        onSpy.mockRestore();
        exitSpy.mockRestore();
        errorSpy.mockRestore();
        await holder!.release();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // The Postgres-only readers (the migration lease's assertHeld) have no PGLite path to drive.
  test('the persistence journal uses the lock identity for host checks', () => {
    const journal = readFileSync(join(import.meta.dir, '../src/core/persistence/journal.ts'), 'utf8');
    expect(journal).not.toMatch(/import[^;]*\bhostname\b[^;]*from ['"](?:node:)?os['"]/);
  });
  test('no reader compares holder_host with the raw hostname', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && /holder_host\s*(===|!==)\s*hostname\(\)/.test(readFileSync(path, 'utf-8'))) offenders.push(relative(import.meta.dir, path));
      }
    };
    walk(join(import.meta.dir, '..', 'src'));
    expect(offenders).toEqual([]);
  });
});

describe('`jobs supervisor stop` and a lock row that outlives the supervisor', () => {
  async function stopWithRow(rowPid: (supervisorPid: number) => number, host = IDENTITY): Promise<{ code: unknown; payload: Record<string, unknown> }> {
    const dir = mkdtempSync(join(tmpdir(), 'lock-host-stop-'));
    const pidFile = join(dir, 'sup.pid');
    const queue = 'lock-host-stop';
    const proc = Bun.spawn({ cmd: ['sleep', '120'], stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    writeFileSync(pidFile, `${proc.pid}\n`);
    const ts = new Date().toISOString();
    const rows = [{ event: 'started', queue }, { event: 'shutting_down' }, { event: 'stopped', drained: true }];
    writeFileSync(join(dir, computeSupervisorAuditFilename()), rows.map(r => JSON.stringify({ ...r, ts, supervisor_pid: proc.pid })).join('\n') + '\n');
    await engine.executeRaw(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
       VALUES ($1, $2, $3, now(), now() + interval '5 minutes', now())`,
      [supervisorLockId(queue), rowPid(proc.pid), host]);
    let code: unknown;
    const exitSpy = spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c; throw new Error('exit'); }) as never);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withEnv({ GBRAIN_AUDIT_DIR: dir, GBRAIN_LOCK_HOST: IDENTITY }, () =>
        runJobsSupervisor({ args: ['supervisor', 'stop', '--json', '--pid-file', pidFile], engine, engineOrNull: engine } as never).catch(() => undefined));
      return { code, payload: JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) };
    } finally {
      exitSpy.mockRestore();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      proc.kill('SIGKILL');
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('its pid under its own host identity is lock_still_held, never drained', async () => {
    const { code, payload } = await stopWithRow(pid => pid);
    expect(code).toBe(1);
    expect(payload).toMatchObject({ reason: 'lock_still_held', drained: false });
  }, 30_000);

  test('another host can take over with the same pid', async () => {
    const { code, payload } = await stopWithRow(pid => pid, 'other-container');
    expect(code).toBe(0);
    expect(payload).toMatchObject({ reason: 'drained', drained: true });
  }, 30_000);

  test('a row another pid took over counts as released', async () => {
    const { code, payload } = await stopWithRow(pid => pid + 100_000);
    expect(code).toBe(0);
    expect(payload).toMatchObject({ reason: 'drained', drained: true });
  }, 30_000);
});
