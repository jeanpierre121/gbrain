/**
 * The serve answers each resolve, turn_context and context_pack request from
 * one read of the config table, as an MCP request does. Without it every
 * config key a turn reads is its own statement, one network round trip each on
 * a hosted Postgres, and a prompt that names a few entities runs past the
 * server budget.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { bindResolveIpcForServe } from '../src/mcp/resolve-ipc-binding.ts';
import { readIpcSecret, requestContextPack, requestTurnContext, resolveSocketPath, resolveViaIpc } from '../src/core/context/resolve-ipc.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let tmp: string;
const statements: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'gb-ipc-cfg-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const db = engine.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> };
  const query = db.query.bind(db);
  db.query = (sql, params) => { statements.push(sql); return query(sql, params); };
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(tmp, { recursive: true, force: true });
});

const configReads = () => statements.filter((sql) => /\bFROM\s+config\b/i.test(sql));

describe('IPC requests read config once', () => {
  it('turn_context, context_pack and resolve each take one whole-table read and no per-key reads', async () => {
    const dataDir = join(tmp, 'db');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(tmp, '.gbrain'), { recursive: true });
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dataDir }));
    await withEnv({ GBRAIN_HOME: tmp, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
      const binding = await bindResolveIpcForServe(engine, 'default');
      try {
        const secret = readIpcSecret(dataDir) ?? '';
        const socket = resolveSocketPath(dataDir);

        statements.length = 0;
        const turn = await requestTurnContext(socket, { secret, sessionId: 's1', window: [{ role: 'user', text: 'What do we know about Acme and Jane Doe?' }] });
        expect((turn as { ok?: boolean }).ok).toBe(true);
        expect(configReads()).toEqual(['SELECT key, value FROM config']);

        statements.length = 0;
        const pack = await requestContextPack(socket, { secret, sessionId: 's1' });
        expect((pack as { ok?: boolean }).ok).toBe(true);
        expect(configReads()).toEqual(['SELECT key, value FROM config']);

        statements.length = 0;
        await resolveViaIpc(socket, { candidates: [{ display: 'Acme', query: 'Acme' }] });
        expect(configReads().filter((sql) => sql !== 'SELECT key, value FROM config')).toEqual([]);
      } finally {
        const closed = binding.server ? once(binding.server, 'close') : Promise.resolve();
        binding.close();
        await closed;
      }
    });
  });
});
