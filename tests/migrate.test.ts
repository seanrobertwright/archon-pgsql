/**
 * CLI-seam tests for `archon-pgsql quiesce-check` and `migrate`. They run the real entry point
 * against a real Docker daemon and the skill's own PostgreSQL container, with a SQLite fixture as
 * Archon leaves it, a stand-in for the installed Archon, and a `server.json` naming a server that
 * is gone. They check what an operator can observe: the exit code and messages, the attempt
 * folder, the state file, the databases in the container and the live SQLite files.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillVersion } from '../skills/archon-pgsql/src/skill-version';
import { buildArchonFixture } from './support/archon-fixture';
import { FAKE_ARCHON, runCli, SKILL_DIR, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const TIMEOUT_MS = 600_000;
const runId = crypto.randomUUID().slice(0, 8);
const names: Names = { container: `apg-test-${runId}-migrate-pg`, volume: `apg-test-${runId}-migrate-vol` };
const LIVE_FILES = ['archon.db', 'archon.db-wal', 'archon.db-shm'];
const RUN = 'e1e2e3e4-aaaa-4bbb-8ccc-dddddddddddd';
const PLAN = '# Restart plan\n\nStop: stop it.\nStart: start it.\nConfirm: archon version.\n';

let home: string;
let live: Database | undefined;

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

function cli(args: string[], skillDir: string = SKILL_DIR): Promise<Run> {
  return runCli(home, names, args, { ARCHON_PGSQL_ARCHON_BIN: FAKE_ARCHON }, skillDir);
}

/** A fixture with Archon running on it (the connection held open), its one run in `status`. */
async function runningArchon(status = 'paused'): Promise<void> {
  live?.close();
  for (const file of LIVE_FILES) await rm(join(home, file), { force: true });
  live = await buildArchonFixture(home);
  live.run('UPDATE remote_agent_workflow_runs SET status = ?', [status]);
}

/**
 * Stops the stand-in Archon: closes its connection and leaves a server.json naming a server that
 * is gone. `crashed` leaves the `-wal` and `-shm` files as a killed Archon leaves them, with rows
 * not yet checkpointed into the database file.
 */
async function stopArchon(crashed = false): Promise<void> {
  const kept = new Map<string, Uint8Array>();
  if (crashed) for (const file of LIVE_FILES) kept.set(file, await Bun.file(join(home, file)).bytes());
  live?.close();
  live = undefined;
  for (const [file, bytes] of kept) await Bun.write(join(home, file), bytes);
  const exited = Bun.spawn(['bun', '-e', '0']);
  await exited.exited;
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  await Bun.write(join(home, 'server.json'), JSON.stringify({ pid: exited.pid, port, host: '127.0.0.1' }));
}

async function liveHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of LIVE_FILES) {
    const f = Bun.file(join(home, file));
    if (await f.exists()) hashes[file] = new Bun.CryptoHasher('sha256').update(await f.bytes()).digest('hex');
  }
  return hashes;
}

interface State {
  target?: { database: string; attempt: string };
  retiredTargets?: { database: string; attempt: string }[];
  lastPassedRehearsal?: { skillVersion: string };
}

async function readSkillState(): Promise<State> {
  return (await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()) as State;
}

async function databases(): Promise<string[]> {
  const out = await docker('exec', names.container, 'psql', '-U', 'archon', '-d', 'archon', '-Atc', 'SELECT datname FROM pg_database');
  return out.split('\n');
}

async function newestMigration(): Promise<string> {
  const all = (await readdir(join(home, 'archon-pgsql', 'attempts'))).filter((n) => n.startsWith('migration-')).sort();
  const last = all.at(-1);
  if (last === undefined) throw new Error('no migration folder');
  return join(home, 'archon-pgsql', 'attempts', last);
}

interface MigrationRecord {
  outcome: string;
  attempt: number;
  database: string;
  signatures: (string | null)[];
  snapshotFiles: string[];
  archonCheck?: { workflowRuns: string; doctor: string };
}

async function readMigration(folder: string): Promise<MigrationRecord> {
  return (await Bun.file(join(folder, 'migration.json')).json()) as MigrationRecord;
}

describe('quiesce-check and migrate', () => {
  test(
    'refuse without an approved Restart plan and a passed Rehearsal',
    async () => {
      await runningArchon();
      const run = await cli(['quiesce-check']);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('There is no Restart plan');
      expect(run.stderr).toContain('No Rehearsal has passed yet');

      await Bun.write(join(home, 'archon-pgsql', 'restart-plan.md'), PLAN);
      const unapproved = await cli(['quiesce-check']);
      expect(unapproved.stderr).toContain('has no "Approved:" line');

      await stopArchon();
      const migrate = await cli(['migrate']);
      expect(migrate.code).not.toBe(0);
      expect(migrate.stderr).toContain('No Rehearsal has passed yet');
      expect(await readdir(join(home, 'archon-pgsql'))).not.toContain('attempts');
    },
    TIMEOUT_MS,
  );

  test(
    'quiesce-check lists the running runs, then lets a quiet Archon be stopped',
    async () => {
      await Bun.write(join(home, 'archon-pgsql', 'restart-plan.md'), `${PLAN}\nApproved: 2026-12-03 by the operator\n`);
      await runningArchon();
      const rehearsal = await cli(['rehearse']);
      expect(rehearsal.code, rehearsal.stderr).toBe(0);

      live?.run("UPDATE remote_agent_workflow_runs SET status = 'running'");
      const busy = await cli(['quiesce-check']);
      expect(busy.code).not.toBe(0);
      expect(busy.stderr).toContain('1 workflow run(s) are running');
      expect(busy.stderr).toContain(RUN);

      live?.run("UPDATE remote_agent_workflow_runs SET status = 'paused'");
      const quiet = await cli(['quiesce-check']);
      expect(quiet.code, quiet.stderr).toBe(0);
      expect(quiet.stdout).toContain('Stop every Archon process by the approved Restart plan');
    },
    TIMEOUT_MS,
  );

  test(
    "migrate refuses while server.json's server still runs",
    async () => {
      await stopArchon();
      await Bun.write(join(home, 'server.json'), JSON.stringify({ pid: process.pid, port: 1 }));
      const run = await cli(['migrate']);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain(`Process ${String(process.pid)}`);
    },
    TIMEOUT_MS,
  );

  test(
    'migrate refuses, listing them, when the Snapshot has a run still running',
    async () => {
      await runningArchon('running');
      await stopArchon();
      const before = await databases();
      const run = await cli(['migrate']);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('running in the Snapshot');
      expect(run.stderr).toContain(RUN);
      const record = await readMigration(await newestMigration());
      expect(record.outcome).toBe('refused');
      expect(await databases()).toEqual(before);
      const retry = await cli(['migrate', '--retry']);
      expect(retry.stderr).toContain('was refused before copying');
    },
    TIMEOUT_MS,
  );

  test(
    'migrate copies the stopped Snapshot, verifies it at the Archon level and records the Target for switch',
    async () => {
      await runningArchon();
      await stopArchon(true);
      const before = await liveHashes();
      expect(Object.keys(before)).toEqual(LIVE_FILES);

      const run = await cli(['migrate']);
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout + run.stderr).not.toMatch(/postgres(ql)?:\/\//);
      expect(run.stdout).toContain('Migration passed on Attempt 1');
      expect(await liveHashes()).toEqual(before);

      const folder = await newestMigration();
      const record = await readMigration(folder);
      expect(record.outcome).toBe('passed');
      expect(record.snapshotFiles).toEqual(LIVE_FILES);
      expect(record.archonCheck).toEqual({ workflowRuns: 'same', doctor: 'same' });
      expect(await Bun.file(join(folder, 'archon-check', 'postgresql-runs.json')).text()).toContain(RUN);
      const state = await readSkillState();
      expect(state.target).toEqual({ database: record.database, attempt: folder.split(/[\\/]/).at(-1) ?? '' });
      expect(await databases()).toContain(record.database);

      const switched = await cli(['switch']);
      expect(switched.code, switched.stderr).toBe(0);
      const again = await cli(['quiesce-check']);
      expect(again.code).not.toBe(0);
      expect(again.stderr).toContain('so Archon is not on SQLite');
      const reverted = await cli(['revert']);
      expect(reverted.code, reverted.stderr).toBe(0);
      expect(reverted.stdout).toContain('0 workflow runs, 0 conversations');
    },
    TIMEOUT_MS,
  );
});

describe('migrate with a corrupted conversion', () => {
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
    'fails Verification, keeps the failed database, replaces it on retry and stops on a repeated signature',
    async () => {
      // Pretend a Rehearsal passed with this copy of the skill, so that the Migration may start.
      const statePath = join(home, 'archon-pgsql', 'state.json');
      const state = (await Bun.file(statePath).json()) as Record<string, Record<string, unknown>>;
      const passed = state.lastPassedRehearsal ?? {};
      await Bun.write(
        statePath,
        JSON.stringify({ ...state, lastPassedRehearsal: { ...passed, skillVersion: await skillVersion(join(corrupted, 'src')) } }),
      );
      const targetBefore = (await readSkillState()).target;
      await runningArchon();
      const stale = await cli(['quiesce-check']);
      expect(stale.code).not.toBe(0);
      expect(stale.stderr).toMatch(/The last passed Rehearsal .* was with skill version src-[0-9a-f]+, now src-[0-9a-f]+\. Run rehearse again first\./);
      await stopArchon();
      const before = await liveHashes();

      const first = await cli(['migrate'], corrupted);
      expect(first.code).not.toBe(0);
      expect(first.stderr).toContain('remote_agent_conversations');
      expect(first.stderr).toContain('is kept for inspection');
      const folder = await newestMigration();
      const one = await readMigration(folder);
      expect(one.outcome).toBe('failed');
      expect(await databases()).toContain(one.database);

      // An attempted fix changes the skill version; the Migration's next Attempt still runs.
      await Bun.write(join(corrupted, 'src', 'convert.ts'), `${await Bun.file(join(corrupted, 'src', 'convert.ts')).text()}
// fix?
`);
      const second = await cli(['migrate', '--retry'], corrupted);
      expect(second.code).not.toBe(0);
      expect(second.stderr).toContain('failed the same way');
      const two = await readMigration(folder);
      expect(two.attempt).toBe(2);
      expect(await databases()).not.toContain(one.database);
      expect(await databases()).toContain(two.database);

      const third = await cli(['migrate', '--retry'], corrupted);
      expect(third.code).not.toBe(0);
      expect(third.stderr).toMatch(/refused: Attempts 1 and 2 .* failed the same way/);
      expect((await readSkillState()).target).toEqual(targetBefore);
      expect(await liveHashes()).toEqual(before);
      const report = await Bun.file(join(folder, 'verification-report.md')).text();
      expect(report).toContain('## Attempt 2: Verification failed');
    },
    TIMEOUT_MS,
  );
});
