/**
 * The Archon version fixture matrix. For one real Archon release, named by ARCHON_MATRIX_VERSION
 * (CI runs one job per entry of `skills/archon-pgsql/tested-archon-versions.json`), it builds a
 * fixture database with that release and runs the skill's Rehearsal and Migration against it with
 * the same release as the installed Archon: Archon builds the PostgreSQL schema, and the
 * Verification compares row counts, content checksums, and Archon's own run list and doctor report
 * on both sides. Without ARCHON_MATRIX_VERSION the file is skipped, so `bun run test` needs no
 * network. The fixture lives in a scratch folder under the system temp folder and is removed
 * afterwards; no operator database is read, and nothing is kept.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseFixture, RELEASE_FIXTURE_KEY, SCENARIOS, type ReleaseFixture } from './matrix/build-fixture';
import { installArchon, parseReleaseVersion } from './matrix/archon-release';
import { writeGoneServer } from './support/archon-fixture';
import { runCli, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const VERSION = process.env.ARCHON_MATRIX_VERSION;
const TIMEOUT_MS = 900_000;
const LIVE_FILES = ['archon.db', 'archon.db-wal', 'archon.db-shm'];
const PLAN = '# Restart plan\n\nStop: stop it.\nStart: start it.\nConfirm: archon version.\n\nApproved: by the matrix test\n';

const runId = crypto.randomUUID().slice(0, 8);
const names: Names = { container: `apg-test-${runId}-matrix-pg`, volume: `apg-test-${runId}-matrix-vol` };
let scratch: string | undefined;
let archonBin: string;
let fixture: ReleaseFixture;

function cli(args: string[]): Promise<Run> {
  return runCli(fixture.home, names, args, { ARCHON_PGSQL_ARCHON_BIN: archonBin });
}

async function liveHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of LIVE_FILES) {
    const f = Bun.file(join(fixture.home, file));
    if (await f.exists()) hashes[file] = new Bun.CryptoHasher('sha256').update(await f.bytes()).digest('hex');
  }
  return hashes;
}

async function newestAttempt(prefix: string): Promise<string> {
  const all = (await readdir(join(fixture.home, 'archon-pgsql', 'attempts'))).filter((n) => n.startsWith(prefix)).sort();
  const last = all.at(-1);
  if (last === undefined) throw new Error(`no ${prefix} folder`);
  return join(fixture.home, 'archon-pgsql', 'attempts', last);
}

/** Every file under `dir`, read as text. */
async function filesUnder(dir: string): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out.push({ path, text: await Bun.file(path).text() });
  }
  return out;
}

function psql(database: string, query: string): Promise<string> {
  return docker('exec', names.container, 'psql', '-U', 'archon', '-d', database, '-Atc', query);
}

describe.skipIf(VERSION === undefined)(`Archon ${VERSION ?? '(no ARCHON_MATRIX_VERSION)'} fixture`, () => {
  beforeAll(async () => {
    const version = parseReleaseVersion(VERSION);
    scratch = await mkdtemp(join(tmpdir(), 'apg-matrix-'));
    archonBin = await installArchon(version, process.env.ARCHON_MATRIX_CACHE ?? join(scratch, 'releases'));
    fixture = await buildReleaseFixture(archonBin, version, join(scratch, 'fixture'));
    const run = await cli(['preflight']);
    if (run.code !== 0) throw new Error(`preflight failed: ${run.stderr}`);
    expect(run.stderr).not.toContain('outside the tested range');
  }, TIMEOUT_MS);

  afterAll(async () => {
    await docker('rm', '-f', names.container).catch(() => undefined);
    await docker('volume', 'rm', '-f', names.volume).catch(() => undefined);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, TIMEOUT_MS);

  test(
    'rehearse copies the fixture into a schema Archon built, with every row count and checksum matching',
    async () => {
      const before = await liveHashes();
      const run = await cli(['rehearse']);
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(await liveHashes()).toEqual(before);

      const folder = await newestAttempt('rehearsal-');
      for (const file of await filesUnder(folder)) {
        if (file.path.endsWith('.db') || file.path.includes('-wal') || file.path.includes('-shm')) continue;
        expect(file.text, file.path).not.toContain(RELEASE_FIXTURE_KEY);
      }
    },
    TIMEOUT_MS,
  );

  test(
    'after the crashed run is abandoned, migrate verifies the copy at the Archon level and keeps every run status',
    async () => {
      // A run left `running` stops a Migration; the operator abandons it first, with Archon itself.
      const abandon = Bun.spawn([archonBin, 'workflow', 'abandon', fixture.runs.running], {
        cwd: fixture.projects.running,
        env: fixture.env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(await abandon.exited, await new Response(abandon.stderr).text()).toBe(0);

      await Bun.write(join(fixture.home, 'archon-pgsql', 'restart-plan.md'), PLAN);
      const rehearsal = await cli(['rehearse']);
      expect(rehearsal.code, rehearsal.stdout + rehearsal.stderr).toBe(0);
      const quiet = await cli(['quiesce-check']);
      expect(quiet.code, quiet.stdout + quiet.stderr).toBe(0);

      await writeGoneServer(fixture.home);
      const before = await liveHashes();
      const run = await cli(['migrate']);
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toContain('Migration passed on Attempt 1');
      expect(await liveHashes()).toEqual(before);

      const folder = await newestAttempt('migration-');
      const record = (await Bun.file(join(folder, 'migration.json')).json()) as {
        outcome: string;
        database: string;
        archonCheck?: { workflowRuns: string; doctor: string };
      };
      expect(record.outcome).toBe('passed');
      expect(record.archonCheck).toEqual({ workflowRuns: 'same', doctor: 'same' });

      const statuses = await psql(
        record.database,
        `SELECT workflow_name || '=' || status FROM remote_agent_workflow_runs WHERE workflow_name LIKE 'fixture-%' ORDER BY 1`,
      );
      const expected = Object.values(SCENARIOS)
        .map(({ workflow, status }) => `${workflow}=${workflow === SCENARIOS.running.workflow ? 'cancelled' : status}`)
        .sort();
      expect(statuses.split('\n')).toEqual(expected);
      expect(await psql(record.database, `SELECT count(*) FROM remote_agent_workflow_events WHERE event_type = 'provider_event'`)).toBe('3');
      expect(await psql(record.database, 'SELECT count(*) FROM remote_agent_user_provider_keys WHERE api_key_encrypted IS NOT NULL')).toBe('1');

      for (const file of await filesUnder(folder)) {
        if (file.path.endsWith('.db') || file.path.includes('-wal') || file.path.includes('-shm')) continue;
        expect(file.text, file.path).not.toContain(RELEASE_FIXTURE_KEY);
      }
    },
    TIMEOUT_MS,
  );
});
