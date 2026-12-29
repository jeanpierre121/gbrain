/**
 * What `gbrain hook <session event>` loads and does before it answers.
 *
 * 1. Protects: a harness runs the hook on every prompt and waits for it, and
 *    the hook only sends one message to a serve's socket. It must not load the
 *    dispatcher, the operations, an engine, the migrations, the page write path
 *    or a model SDK to do that.
 * 2. Fails when: a static import brings one of those back (the count grows past
 *    MAX_MODULES or a named module appears), the entry point sends a session
 *    event to the dispatcher again, or the hook's own start path stops doing
 *    what main() does around the command: member mode, telemetry counts, the
 *    mark its children inherit.
 * 3. Existing coverage: test/cli-fast-path.test.ts covers which argv takes which
 *    path; test/hook-command.serial.test.ts calls runHook in process. Neither
 *    starts the hook the way a harness does.
 * 4. Seam: a --preload module records require.cache and one environment
 *    variable at exit. The dispatcher run is main.ts's own runCli() on the same
 *    argv. No database is opened.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const REPO = resolve(import.meta.dir, '..');
const CLI = join(REPO, 'src/cli.ts');
const EVENTS = ['user-prompt', 'session-start', 'stop', 'session-end'];

/** 264 when this was written (2,020 before). Raise it only for a module the hook runs on every prompt. */
const MAX_MODULES = 300;

const NEVER_LOADED: Array<[string, RegExp]> = [
  ['dispatcher', /\/src\/cli\/main\.ts$/],
  ['operations', /\/src\/core\/operations\.ts$/],
  ['engines', /\/src\/core\/(postgres|pglite)-engine\.ts$/],
  ['schema migrations', /\/src\/core\/schema-migrations\/v\d+-/],
  ['page write path', /\/src\/core\/persistence\/page-mutations\.ts$/],
  ['git commit code', /\/src\/core\/git\/commit-push\.ts$/],
  ['MCP client', /\/src\/core\/mcp-client\.ts$|\/node_modules\/@modelcontextprotocol\//],
  ['model SDK', /\/node_modules\/(ai|@ai-sdk|zod)\//],
];

let dir: string;
let n = 0;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hook-start-')));
  writeFileSync(join(dir, 'probe.ts'), `
import { writeFileSync } from 'node:fs';
process.on('exit', () => writeFileSync(process.env.PROBE_OUT, JSON.stringify({ modules: Object.keys(require.cache), skip: process.env.GBRAIN_SKIP_STARTUP_HOOKS ?? null })));
`);
  writeFileSync(join(dir, 'dispatcher.ts'), `
process.argv[1] = ${JSON.stringify(CLI)};
(await import(${JSON.stringify(join(REPO, 'src/cli/main.ts'))})).runCli();
`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Run { code: number | null; out: string; err: string; modules: string[]; skip: string | null; home: string }

async function run(entry: string, args: string[], files: Record<string, string> = {}, env: Record<string, string> = {}): Promise<Run> {
  const root = join(dir, String(n++));
  const home = join(root, 'home');
  const ws = join(root, 'ws');
  mkdirSync(join(home, '.gbrain', 'telemetry'), { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain.pglite') }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, '.gbrain', name), text);
  writeFileSync(join(ws, 'MEMORY.md'), '# Memory\n\n## Standing rules\n- answer in plain words\n\n## Active context\n- acme-example renewal\n');
  const probe = join(root, 'probe.json');
  const child = spawn(process.execPath, ['--no-env-file', '--preload', join(dir, 'probe.ts'), entry, ...args], {
    cwd: ws,
    env: keylessBrainEnv(process.env, home, { NODE_ENV: undefined, GBRAIN_SKIP_STARTUP_HOOKS: undefined, GBRAIN_HOOK_LANE: undefined, GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9', PROBE_OUT: probe, ...env }),
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end(JSON.stringify({ session_id: 's1', source: 'startup', prompt: 'what about alice-example', cwd: ws }));
  const code = await new Promise<number | null>((done) => child.on('close', done));
  return { code, out, err, home, ...JSON.parse(readFileSync(probe, 'utf8')) as { modules: string[]; skip: string | null } };
}

const both = async (args: string[], files?: Record<string, string>, env?: Record<string, string>) =>
  Promise.all([run(CLI, args, files, env), run(join(dir, 'dispatcher.ts'), args, files, env)]);

describe('hook start path', () => {
  test.each(EVENTS)('%s loads only what the hook uses', async (event) => {
    const r = await run(CLI, ['hook', event]);
    expect(r.code).toBe(0);
    expect(r.modules.some((m) => m.endsWith('/src/commands/hook.ts'))).toBe(true);
    expect(NEVER_LOADED.filter(([, re]) => r.modules.some((m) => re.test(m))).map(([name]) => name)).toEqual([]);
    expect(r.modules.length).toBeLessThanOrEqual(MAX_MODULES);
  });

  test.each(EVENTS)('%s answers as it does through the dispatcher', async (event) => {
    const [hook, main] = await both(['hook', event, '--harness', 'claude-code']);
    expect(main.modules.some((m) => m.endsWith('/src/cli/main.ts'))).toBe(true);
    expect([hook.code, hook.out, hook.err, hook.skip]).toEqual([main.code, main.out, main.err, main.skip]);
    expect(hook.skip).toBe('1');
    if (event === 'session-start') expect(hook.out).toContain('acme-example renewal');
  });

  test.each(EVENTS)('%s ends with 0 when GBRAIN_HOME is not an absolute path', async (event) => {
    const [hook, main] = await both(['hook', event], {}, { GBRAIN_HOME: 'relative/brain' });
    expect([hook.code, hook.out, hook.err]).toEqual([main.code, main.out, main.err]);
    expect([hook.code, hook.err]).toEqual([0, '']);
  });

  test('member mode set in ~/.gbrain/.env stays silent', async () => {
    const [hook, main] = await both(['hook', 'session-start'], { '.env': 'GBRAIN_ENFORCED_MEMBER=alice-example\n' });
    expect([hook.code, hook.out, hook.err]).toEqual([main.code, main.out, main.err]);
    expect([hook.code, hook.out]).toEqual([0, '']);
    expect(hook.err).toContain('GBRAIN_ENFORCED_MEMBER=alice-example');
  });

  test('a run is counted when telemetry is on, and only then', async () => {
    const settings = JSON.stringify({ tier: 'anonymous', installation_id: '0b0f7a52-7f58-4a8e-9a53-0f3f5c3b1f11', answered_at: '2026-01-01T00:00:00.000Z', endpoint_url: 'http://127.0.0.1:9' });
    const counts = (r: Run) => {
      const at = join(r.home, '.gbrain', 'telemetry', 'counts');
      return existsSync(at) ? readdirSync(at).map((f) => JSON.parse(readFileSync(join(at, f), 'utf8'))) : [];
    };
    const [hook, main] = await both(['hook', 'stop'], { 'telemetry/settings.json': settings });
    expect(JSON.stringify(counts(hook))).toContain('"command_counts":{"hook":1}');
    expect(counts(hook)).toEqual(counts(main));
    expect(counts(await run(CLI, ['hook', 'stop']))).toEqual([]);
  });
});
