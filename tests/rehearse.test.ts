/**
 * CLI-seam tests for `archon-pgsql rehearse`. They run the real entry point against a real Docker
 * daemon and the skill's own PostgreSQL container, with a SQLite fixture held open in WAL mode the
 * way a running Archon holds it, and a stand-in for the installed Archon that applies Archon
 * 0.17.1's bundled schema. They check what an operator can observe: the exit code, the files in
 * the attempt folder, the live SQLite files and the databases left in the container.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArchonFixture, type FixtureOptions } from './support/archon-fixture';
import { FAKE_ARCHON, runCli, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const TIMEOUT_MS = 300_000;
const runId = crypto.randomUUID().slice(0, 8);
const names: Names = { container: `apg-test-${runId}-rehearse-pg`, volume: `apg-test-${runId}-rehearse-vol` };
let home: string;
let live: Database | undefined;

const LIVE_FILES = ['archon.db', 'archon.db-wal', 'archon.db-shm'];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  const run = await runCli(home, names, ['preflight']);
  if (run.code !== 0) throw new Error(`preflight failed: ${run.stderr}`);
}, TIMEOUT_MS);

afterAll(async () => {
  live?.close();
  await docker('rm', '-f', names.container).catch(() => undefined);
  await docker('volume', 'rm', '-f', names.volume).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

async function freshFixture(options: FixtureOptions = {}): Promise<void> {
  live?.close();
  for (const file of LIVE_FILES) await rm(join(home, file), { force: true });
  live = await buildArchonFixture(home, options);
}

async function liveHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of LIVE_FILES) {
    const bytes = await Bun.file(join(home, file)).bytes();
    hashes[file] = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  }
  return hashes;
}

async function rehearse(): Promise<Run> {
  return runCli(home, names, ['rehearse'], { ARCHON_PGSQL_ARCHON_BIN: FAKE_ARCHON });
}

async function databases(): Promise<string[]> {
  const out = await docker('exec', names.container, 'psql', '-U', 'archon', '-d', 'archon', '-Atc', 'SELECT datname FROM pg_database');
  return out.split('\n');
}

async function newestAttempt(): Promise<string> {
  const attempts = (await readdir(join(home, 'archon-pgsql', 'attempts'))).sort();
  const last = attempts.at(-1);
  if (last === undefined) throw new Error('no attempt folder');
  return join(home, 'archon-pgsql', 'attempts', last);
}

describe('rehearse', () => {
  test(
    'copies a clean fixture, matches every row count and leaves the live files untouched',
    async () => {
      await freshFixture();
      const before = await liveHashes();

      const run = await rehearse();
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout + run.stderr).not.toMatch(/postgres(ql)?:\/\//);
      expect(await liveHashes()).toEqual(before);

      const attempt = await newestAttempt();
      expect(attempt).toMatch(/rehearsal-\d{8}T\d{6}Z$/);
      const record = (await Bun.file(join(attempt, 'rehearsal.json')).json()) as {
        outcome: string;
        durations: { copyMs: number; verifyMs: number };
        tables: { table: string; source: number; target: number }[];
      };
      expect(record.outcome).toBe('passed');
      expect(record.durations.copyMs).toBeGreaterThanOrEqual(0);
      expect(record.durations.verifyMs).toBeGreaterThanOrEqual(0);
      const counts = Object.fromEntries(record.tables.map((t) => [t.table, [t.source, t.target]]));
      expect(counts.remote_agent_messages).toEqual([2, 2]);
      expect(counts.remote_agent_workflow_events).toEqual([3, 3]);
      expect(counts.remote_agent_schema_version).toEqual([1, 1]);
      expect(await Bun.file(join(attempt, 'mismatch-report.md')).exists()).toBe(false);
      expect(await databases()).not.toContain('archon_rehearsal');
    },
    TIMEOUT_MS,
  );

  test(
    'writes a Mismatch report and exits non-zero when SQLite has a column PostgreSQL lacks',
    async () => {
      await freshFixture({ extraColumn: true });
      const before = await liveHashes();

      const run = await rehearse();
      expect(run.code).not.toBe(0);
      expect(await liveHashes()).toEqual(before);

      const attempt = await newestAttempt();
      const reportPath = join(attempt, 'mismatch-report.md');
      const report = await Bun.file(reportPath).text();
      expect(run.stderr).toContain('mismatch-report.md');
      expect(report).toContain('| remote_agent_codebases | legacy_note |');
      expect(report).toContain('0.17.1');
      expect(report).toContain('4bc397da7');
      const record = (await Bun.file(join(attempt, 'rehearsal.json')).json()) as { outcome: string; tables?: unknown };
      expect(record.outcome).toBe('mismatch');
      expect(record.tables).toBeUndefined();
      expect(await databases()).not.toContain('archon_rehearsal');
    },
    TIMEOUT_MS,
  );
});
