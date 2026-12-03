/**
 * CLI-seam tests for `archon-pgsql rehearse`. They run the real entry point against a real Docker
 * daemon and the skill's own PostgreSQL container, with a SQLite fixture held open in WAL mode the
 * way a running Archon holds it, and a stand-in for the installed Archon that applies Archon
 * 0.17.1's bundled schema. They check what an operator can observe: the exit code, the files in
 * the attempt folder, the live SQLite files and the databases left in the container.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArchonFixture, FIXTURE_SECRET, type FixtureOptions } from './support/archon-fixture';
import { FAKE_ARCHON, runCli, SKILL_DIR, type Names, type Run } from './support/cli';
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

async function rehearse(args: string[] = [], skillDir: string = SKILL_DIR): Promise<Run> {
  return runCli(home, names, ['rehearse', ...args], { ARCHON_PGSQL_ARCHON_BIN: FAKE_ARCHON }, skillDir);
}

interface State {
  lastPassedRehearsal?: { folder: string; attempt: number; skillVersion: string; archonVersion: string; archonCommit: string };
}

async function readSkillState(): Promise<State> {
  return (await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()) as State;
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
      expect(attempt).toMatch(/rehearsal-\d{8}T\d{9}Z$/);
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
      expect(await Bun.file(join(attempt, 'verification-report.md')).exists()).toBe(false);
      expect(await databases()).not.toContain('archon_rehearsal');

      const passed = (await readSkillState()).lastPassedRehearsal;
      expect(passed?.folder).toBe(attempt.split(/[\\/]/).at(-1));
      expect(passed?.attempt).toBe(1);
      expect(passed?.skillVersion).toMatch(/^src-[0-9a-f]{16}$/);
      expect(passed?.archonVersion).toBe('Archon CLI v0.17.1');
      expect(passed?.archonCommit).toBe('4bc397da7');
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

describe('rehearse with a corrupted conversion', () => {
  let corrupted: string;

  beforeAll(async () => {
    // A copy of the skill whose conversion writes every boolean inverted: row counts still match.
    corrupted = await mkdtemp(join(tmpdir(), 'apg-skill-'));
    await cp(SKILL_DIR, corrupted, { recursive: true });
    const convert = join(corrupted, 'src', 'convert.ts');
    const code = await Bun.file(convert).text();
    const broken = code.replace('text = String(toBoolean(value));', 'text = String(!toBoolean(value));');
    if (broken === code) throw new Error('the boolean conversion was not found in convert.ts');
    await Bun.write(convert, broken);
  });

  afterAll(async () => {
    await rm(corrupted, { recursive: true, force: true });
  });

  test(
    'fails Verification on the checksum, names the table, appends each failed Attempt and stops on a repeated signature',
    async () => {
      await freshFixture();
      const stateBefore = await readSkillState();
      const before = await liveHashes();

      const first = await rehearse([], corrupted);
      expect(first.code).not.toBe(0);
      expect(first.stderr).toContain('remote_agent_conversations');
      expect(first.stderr).toContain('verification-report.md');
      expect(await liveHashes()).toEqual(before);
      const attempt = await newestAttempt();
      const record = (await Bun.file(join(attempt, 'rehearsal.json')).json()) as {
        outcome: string;
        attempt: number;
        signatures: (string | null)[];
        tables: { source: number; target: number }[];
      };
      expect(record.outcome).toBe('failed');
      expect(record.attempt).toBe(1);
      for (const t of record.tables) expect(t.target).toBe(t.source);
      expect(record.signatures[0]).toContain('checksum:remote_agent_conversations[hidden]');
      const reportPath = join(attempt, 'verification-report.md');
      let report = await Bun.file(reportPath).text();
      expect(report).toContain('## Attempt 1: Verification failed');
      expect(report).toContain('| remote_agent_conversations | checksum |');
      expect(report).toContain(`Failure signature: \`${String(record.signatures[0])}\``);
      expect(report).not.toContain(FIXTURE_SECRET);

      // The agent adds its analysis; the next Attempt must not write over it.
      await Bun.write(reportPath, `${report}\nRoot cause: booleans are inverted.\n`);
      const second = await rehearse(['--retry'], corrupted);
      expect(second.code).not.toBe(0);
      expect(second.stderr).toContain('failed the same way');
      expect(await newestAttempt()).toBe(attempt);
      report = await Bun.file(reportPath).text();
      expect(report.indexOf('Root cause: booleans are inverted.')).toBeGreaterThan(report.indexOf('## Attempt 1:'));
      expect(report.indexOf('## Attempt 2: Verification failed')).toBeGreaterThan(report.indexOf('Root cause'));

      const third = await rehearse(['--retry'], corrupted);
      expect(third.code).not.toBe(0);
      expect(third.stderr).toMatch(/refused: Attempts 1 and 2 .* failed the same way/);
      expect(await databases()).not.toContain('archon_rehearsal');
      expect(await readSkillState()).toEqual(stateBefore);
      expect(await liveHashes()).toEqual(before);
    },
    TIMEOUT_MS,
  );
});
