/**
 * The Migration. The host entry point runs these steps around the installed Archon, which only the
 * host can run, and the operator's agent stops and starts Archon by the approved Restart plan.
 *
 * 1. `quiesce-check`, while Archon still runs: the Migration's preconditions, and no workflow run
 *    `running` in Archon's own run list. Then the agent stops Archon.
 * 2. `migrate-begin`, after the host confirmed the server is gone: the preconditions again, the
 *    Snapshot (`archon.db`, `-wal` and `-shm` as a set) into a new attempt folder, no run
 *    `running` in it, and a fresh database for the Attempt. With `--retry`, the next Attempt on the
 *    same Snapshot, in a new database that replaces the failed one.
 * 3. The host has Archon build its schema in that database.
 * 4. `migrate-copy`: copy and data Verification (row counts, content checksums), then a scratch
 *    Archon home holding a copy of the Snapshot for the next step.
 * 5. The host runs `archon workflow runs` and `archon doctor` against the Snapshot's copy and the
 *    Attempt's database.
 * 6. `migrate-finish`: compares those outputs. On a pass the database becomes the Target, and the
 *    previous Target, if any, a Retired target.
 *
 * Archon stays stopped between Attempts. A failed Attempt's database is kept for inspection until
 * the next Attempt of the same Migration replaces it (ADR-0004).
 */
import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runningRuns, compareDoctor, compareRuns, type RunningRun } from './archon-check';
import {
  ADMIN_DATABASE,
  attemptHostPath,
  attemptPath,
  copyAndVerify,
  failVerification,
  MIGRATION,
  newAttemptFolder,
  nextAttemptRecord,
  openContext,
  readRecord,
  retryTarget,
  seconds,
  writeRecord,
  type AttemptRecord,
  type Context,
} from './attempt';
import { hostPath, type HostFacts } from './config';
import { readEnvFileValue } from './env-file';
import { isOwnDatabaseUrl, type Output } from './preflight';
import type { Handoff } from './rehearse';
import type { ArchonFailure } from './report';
import { skillVersion } from './skill-version';
import { takeStoppedSnapshot } from './snapshot';
import { openSnapshot } from './source';
import { readCredentials, readState, statePaths, writeState } from './state';
import { summarizePg, summarizeSqlite, type SideSummary } from './summary';
import { dropCommand } from './sync';
import { connect, createDatabase, databaseExists, databaseUrl, dropDatabase } from './target';
import { utcNowIso } from './timestamps';

export const RESTART_PLAN = 'restart-plan.md';
/** The line the agent adds to the Restart plan once the operator has approved it. */
const APPROVED_LINE = /^Approved:[ \t]*\S/m;
const RUNS_TABLE = 'remote_agent_workflow_runs';
/** The Archon-level comparison's files, in the attempt folder. */
export const ARCHON_CHECK = 'archon-check';

/** The prefix of every Attempt database of the Migration in folder `attempt`. */
function databasePrefix(attempt: string): string {
  return `archon_${attempt.replace(/^migration-/, '').toLowerCase()}_a`;
}

/** The database of Attempt `n` of the Migration in folder `attempt`. */
export function attemptDatabase(attempt: string, n: number): string {
  return `${databasePrefix(attempt)}${String(n)}`;
}

/** Refuses unless a Rehearsal passed with the current skill version and Archon version. */
async function checkRehearsal(ctx: Context): Promise<boolean> {
  const { facts, out } = ctx;
  const passed = ctx.state.lastPassedRehearsal;
  if (!passed) {
    out.refuse('No Rehearsal has passed yet. Run rehearse first; a Migration needs a passed Rehearsal.');
    return false;
  }
  const current = await skillVersion();
  const stale = [
    passed.skillVersion === current ? [] : [`skill version ${passed.skillVersion}, now ${current}`],
    passed.archonVersion === facts.archonVersionLine && passed.archonCommit === facts.archonCommit
      ? []
      : [
          `Archon "${passed.archonVersion}" (commit ${passed.archonCommit || 'unknown'}), ` +
            `now "${facts.archonVersionLine || 'unknown'}" (commit ${facts.archonCommit || 'unknown'})`,
        ],
  ].flat();
  if (stale.length === 0) return true;
  out.refuse(`The last passed Rehearsal (${passed.folder}) was with ${stale.join(', and ')}. Run rehearse again first.`);
  return false;
}

/**
 * Reports every reason the Migration may not start: no approved Restart plan, no Rehearsal passed
 * with the current skill and Archon versions, Archon already on PostgreSQL, or no SQLite database.
 * A retry skips the Rehearsal check: the Migration passed it when it started, and a fix to the
 * conversion code between its Attempts changes the skill version.
 */
async function checkPreconditions(ctx: Context, retry = false): Promise<boolean> {
  const { facts, out } = ctx;
  let ok = true;
  const planPath = join(statePaths(facts.archonHome).dir, RESTART_PLAN);
  const plan = Bun.file(planPath);
  const planHost = hostPath(facts, 'archon-pgsql', RESTART_PLAN);
  if (!(await plan.exists())) {
    out.refuse(`There is no Restart plan at ${planHost}. Write it and have the user approve it first.`);
    ok = false;
  } else if (!APPROVED_LINE.test(await plan.text())) {
    out.refuse(`The Restart plan ${planHost} has no "Approved:" line. Show it to the user and record their approval first.`);
    ok = false;
  }

  if (!retry && !(await checkRehearsal(ctx))) ok = false;

  const credentials = await readCredentials(statePaths(facts.archonHome));
  const settings: [string, string | undefined][] = [
    [hostPath(facts, '.env'), await readEnvFileValue(join(facts.archonHome, '.env'), 'DATABASE_URL')],
    ['your shell environment', facts.shellDatabaseUrl],
    ['your user environment', facts.userDatabaseUrl],
  ];
  for (const [where, value] of settings) {
    if (value === undefined || value === '') continue;
    out.refuse(
      isOwnDatabaseUrl(value, credentials, ctx.state)
        ? `DATABASE_URL in ${where} points Archon at the skill's PostgreSQL container, so Archon is not on ` +
            'SQLite. A Migration copies the SQLite database: revert, restart Archon on SQLite, then migrate.'
        : `DATABASE_URL in ${where} names a database this skill did not configure. The skill never overrides a ` +
            'database you chose.',
    );
    ok = false;
  }

  if (!(await Bun.file(join(facts.archonHome, 'archon.db')).exists())) {
    out.refuse(`${hostPath(facts, 'archon.db')} does not exist, so there is no SQLite database to migrate.`);
    ok = false;
  }
  return ok;
}

function listRuns(out: Output, runs: RunningRun[], where: string): void {
  out.refuse(`${String(runs.length)} workflow run(s) are running ${where}. Let them finish, or pause them, first:`);
  for (const run of runs) out.refuse(`  ${run.id}  ${run.workflow}  started ${run.startedAt}`);
}

/**
 * Step 1, while Archon runs. `runsJson` is `archon workflow runs --all --json` output and
 * `archonExit` its exit code. Returns 0 when Archon may be stopped for the Migration.
 */
export async function quiesceCheck(facts: HostFacts, out: Output, runsJson: string, archonExit: number): Promise<number> {
  const ctx = await openContext(facts, out);
  if (!ctx) return 1;
  let ok = await checkPreconditions(ctx);
  const runs = archonExit === 0 ? runningRuns(runsJson) : undefined;
  if (!runs) {
    out.refuse(`Could not list Archon's workflow runs (archon exited with code ${String(archonExit)}). Is Archon installed and on PATH?`);
    ok = false;
  } else if (runs.length > 0) {
    listRuns(out, runs, 'in Archon');
    ok = false;
  }
  if (!ok) return 1;
  out.info('No workflow run is running, and the Migration may start.');
  out.info('Stop every Archon process by the approved Restart plan, confirm each is stopped, then run migrate.');
  return 0;
}

export interface MigrateOptions {
  /** Run the next Attempt of the newest Migration, on its Snapshot. */
  retry: boolean;
}

/** The workflow runs with status `running` in the Snapshot. */
function runningInSnapshot(path: string): RunningRun[] {
  const db = openSnapshot(path);
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RUNS_TABLE)) return [];
    const rows = db
      .query(`SELECT id, workflow_name, started_at FROM ${RUNS_TABLE} WHERE status = 'running' ORDER BY started_at, id`)
      .all() as { id: string; workflow_name: string | null; started_at: string | null }[];
    return rows.map((r) => ({ id: r.id, workflow: r.workflow_name ?? 'unknown workflow', startedAt: r.started_at ?? 'unknown time' }));
  } finally {
    db.close();
  }
}

/** Step 2. Returns the handoff for the host, or null after reporting why it stopped. */
export async function migrateBegin(facts: HostFacts, out: Output, options: MigrateOptions): Promise<Handoff | null> {
  const ctx = await openContext(facts, out);
  if (!ctx) return null;
  if (!(await checkPreconditions(ctx, options.retry))) return null;
  return options.retry ? beginRetry(ctx) : beginNew(ctx);
}

async function beginNew(ctx: Context): Promise<Handoff | null> {
  const { facts, out } = ctx;
  const attempt = await newAttemptFolder(facts, MIGRATION);
  const database = attemptDatabase(attempt, 1);
  out.info(`Taking a Snapshot of ${hostPath(facts, 'archon.db')} and its -wal and -shm files into ${attemptHostPath(facts, attempt)}`);
  const startedAt = utcNowIso();
  const record: AttemptRecord = {
    kind: 'migration',
    startedAt,
    attempt: 1,
    attemptStartedAt: startedAt,
    signatures: [null],
    archonVersion: facts.archonVersionLine,
    archonCommit: facts.archonCommit,
    database,
    outcome: 'running',
    durations: { snapshotMs: 0 },
    snapshotCopies: 0,
  };
  const started = performance.now();
  try {
    const snapshot = await takeStoppedSnapshot(join(facts.archonHome, 'archon.db'), attemptPath(facts, attempt, 'snapshot'));
    record.durations.snapshotMs = Math.round(performance.now() - started);
    record.snapshotCopies = snapshot.copies;
    record.snapshotFiles = snapshot.files;
  } catch (error) {
    await refuseAttempt(ctx, attempt, record, error instanceof Error ? error.message : String(error));
    return null;
  }
  out.info(`Snapshot taken in ${seconds(record.durations.snapshotMs)}: ${(record.snapshotFiles ?? []).join(', ')}.`);

  const running = runningInSnapshot(attemptPath(facts, attempt, 'snapshot', 'archon.db'));
  if (running.length > 0) {
    listRuns(out, running, 'in the Snapshot (Archon was stopped while they ran)');
    await refuseAttempt(ctx, attempt, record, `${String(running.length)} workflow run(s) were running in the Snapshot.`);
    out.refuse('Start Archon again by the Restart plan, let those runs finish or pause them, then begin again.');
    return null;
  }

  const admin = connect(ctx.login, ADMIN_DATABASE);
  try {
    await createDatabase(admin, database);
  } catch (error) {
    await refuseAttempt(ctx, attempt, record, `Could not create ${database}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    await admin.close();
  }
  await writeRecord(facts, MIGRATION, attempt, record);
  out.info(`Attempt 1 copies into the new database ${database}.`);
  return { attempt, url: databaseUrl(ctx.hostLogin, database) };
}

async function refuseAttempt(ctx: Context, attempt: string, record: AttemptRecord, why: string): Promise<void> {
  record.outcome = 'refused';
  record.failure = why;
  record.finishedAt = utcNowIso();
  await writeRecord(ctx.facts, MIGRATION, attempt, record);
  ctx.out.refuse(why);
}

async function beginRetry(ctx: Context): Promise<Handoff | null> {
  const { facts, out } = ctx;
  const found = await retryTarget(facts, MIGRATION);
  if (typeof found === 'string') {
    out.refuse(found);
    return null;
  }
  const { attempt, record } = found;
  const database = attemptDatabase(attempt, record.attempt + 1);
  const admin = connect(ctx.login, ADMIN_DATABASE);
  try {
    // CREATE DATABASE fails when the name is taken, so of two retries started together only one
    // gets past this point.
    await createDatabase(admin, database);
    const again = await retryTarget(facts, MIGRATION);
    if (typeof again === 'string' || again.attempt !== attempt || again.record.attempt !== record.attempt) {
      await dropDatabase(admin, database);
      out.refuse(typeof again === 'string' ? again : 'Another Migration Attempt ran meanwhile. Run migrate --retry again.');
      return null;
    }
    await writeRecord(facts, MIGRATION, attempt, nextAttemptRecord(facts, record, database));
    await dropFailedAttempt(ctx, admin, attempt, record.database);
  } finally {
    await admin.close();
  }
  out.info(`Attempt ${String(record.attempt + 1)} of ${attemptHostPath(facts, attempt)}, on its Snapshot, into the new database ${database}.`);
  return { attempt, url: databaseUrl(ctx.hostLogin, database) };
}

/**
 * Drops the database of this Migration's failed Attempt, which Archon never used. Never one the
 * state file records as the Target or a Retired target.
 */
async function dropFailedAttempt(ctx: Context, admin: ReturnType<typeof connect>, attempt: string, database: string): Promise<void> {
  const state = (await readState(statePaths(ctx.facts.archonHome))) ?? ctx.state;
  const kept = new Set([state.target?.database, ...(state.retiredTargets ?? []).map((t) => t.database)]);
  if (!database.startsWith(databasePrefix(attempt)) || kept.has(database)) return;
  if (!(await databaseExists(admin, database))) return;
  await dropDatabase(admin, database);
  ctx.out.info(`Dropped ${database}, the failed Attempt's database.`);
}

/** Step 4. Returns 0 when the data Verification passed and the Archon-level comparison may run. */
export async function migrateCopy(facts: HostFacts, out: Output, attempt: string, archonExit: number): Promise<number> {
  const ctx = await openContext(facts, out);
  if (!ctx) return 1;
  const record = await readRecord(facts, MIGRATION, attempt);
  if (record.outcome !== 'running') throw new Error(`${attemptHostPath(facts, attempt)} has no Attempt in progress.`);
  const target = connect(ctx.login, record.database);
  let passed = false;
  try {
    passed = await copyAndVerify(ctx, MIGRATION, attempt, record, target, archonExit);
  } catch (error) {
    record.outcome = 'failed';
    record.failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await target.close();
    if (!passed) {
      record.finishedAt = utcNowIso();
      await writeRecord(facts, MIGRATION, attempt, record);
      if (record.outcome !== 'running') afterFailure(ctx, attempt, record);
    }
  }
  // A scratch Archon home per side. The SQLite side gets its own copy of the Snapshot, because
  // Archon writes to the database it opens and the Snapshot must stay as it was taken.
  const checkDir = attemptPath(facts, attempt, ARCHON_CHECK);
  await rm(checkDir, { recursive: true, force: true });
  await mkdir(join(checkDir, 'sqlite-home'), { recursive: true, mode: 0o700 });
  await mkdir(join(checkDir, 'postgresql-home'), { recursive: true, mode: 0o700 });
  await cp(attemptPath(facts, attempt, 'snapshot', 'archon.db'), join(checkDir, 'sqlite-home', 'archon.db'));
  await writeRecord(facts, MIGRATION, attempt, record);
  out.info('Comparing what Archon reports from the Snapshot and from PostgreSQL.');
  return 0;
}

function afterFailure(ctx: Context, attempt: string, record: AttemptRecord): void {
  ctx.out.refuse(
    `The Attempt's database ${record.database} is kept for inspection. Archon is still stopped: fix and run ` +
      `migrate --retry, or start Archon again on SQLite by the Restart plan. Record: ${attemptHostPath(ctx.facts, attempt, MIGRATION.recordFile)}`,
  );
}

/** The exit codes of the host's four Archon runs, in the order the host passes them. */
export interface CheckExits {
  sqliteRuns: number;
  sqliteDoctor: number;
  pgRuns: number;
  pgDoctor: number;
}

async function readCheck(facts: HostFacts, attempt: string, name: string): Promise<string> {
  const file = Bun.file(attemptPath(facts, attempt, ARCHON_CHECK, name));
  return (await file.exists()) ? file.text() : '';
}

/** Step 6. Returns 0 when the Attempt passed and its database is now the Target. */
export async function migrateFinish(facts: HostFacts, out: Output, attempt: string, exits: CheckExits): Promise<number> {
  const ctx = await openContext(facts, out);
  if (!ctx) return 1;
  const record = await readRecord(facts, MIGRATION, attempt);
  if (record.outcome !== 'running') throw new Error(`${attemptHostPath(facts, attempt)} has no Attempt in progress.`);

  const archon: ArchonFailure[] = [];
  const runs =
    exits.sqliteRuns !== 0 || exits.pgRuns !== 0
      ? `archon workflow runs exited with code ${String(exits.sqliteRuns)} on SQLite, ${String(exits.pgRuns)} on PostgreSQL`
      : compareRuns(await readCheck(facts, attempt, 'sqlite-runs.json'), await readCheck(facts, attempt, 'postgresql-runs.json'));
  if (runs !== null) archon.push({ check: 'workflow runs', detail: runs });
  const doctor = compareDoctor(
    await readCheck(facts, attempt, 'sqlite-doctor.txt'),
    exits.sqliteDoctor,
    await readCheck(facts, attempt, 'postgresql-doctor.txt'),
    exits.pgDoctor,
  );
  if (doctor !== null) archon.push({ check: 'doctor', detail: doctor });
  record.archonCheck = { workflowRuns: runs === null ? 'same' : 'differ', doctor: doctor === null ? 'same' : 'differ' };
  out.info(`Archon's outputs from both sides are in ${attemptHostPath(facts, attempt, ARCHON_CHECK)}`);

  if (archon.length > 0) {
    await failVerification(ctx, MIGRATION, attempt, record, { counts: [], checksums: [], archon });
    record.finishedAt = utcNowIso();
    await writeRecord(facts, MIGRATION, attempt, record);
    afterFailure(ctx, attempt, record);
    return 1;
  }

  record.outcome = 'passed';
  record.finishedAt = utcNowIso();
  await writeRecord(facts, MIGRATION, attempt, record);
  // Both sides as the Migration leaves them: the baseline a later Switch compares with. The SQLite
  // side is the Snapshot: Archon is stopped, so the live file is the same.
  const snapshot = openSnapshot(attemptPath(facts, attempt, 'snapshot', 'archon.db'));
  const target = connect(ctx.login, record.database);
  let sqlite: SideSummary;
  let postgresql: SideSummary;
  try {
    sqlite = summarizeSqlite(snapshot);
    postgresql = await summarizePg(target);
  } finally {
    snapshot.close();
    await target.close();
  }
  const paths = statePaths(facts.archonHome);
  // Read again: preflight or a Switch may have rewritten the state file since this step started.
  const state = (await readState(paths)) ?? ctx.state;
  const previous = state.target;
  const retired = [...(state.retiredTargets ?? [])];
  if (previous && previous.database !== record.database && !retired.some((t) => t.database === previous.database)) {
    retired.push(previous);
  }
  await writeState(paths, {
    ...state,
    target: { database: record.database, attempt },
    ...(retired.length > 0 ? { retiredTargets: retired } : {}),
    sync: { event: 'migration', at: utcNowIso(), database: record.database, sqlite, postgresql },
  });
  out.info(`Migration passed on Attempt ${String(record.attempt)}. The Target database is now ${record.database}.`);
  if (previous && previous.database !== record.database) {
    out.info(`The previous Target, ${previous.database}, is now a Retired target. The skill keeps it, and never drops it.`);
    out.info(
      `To remove it once you no longer need its data, run: ${dropCommand(facts, ctx.login.user, previous.database)}`,
    );
  }
  out.info(`Record: ${attemptHostPath(facts, attempt, MIGRATION.recordFile)}`);
  out.info('Next: run switch, restart Archon by the Restart plan, and confirm it is on PostgreSQL.');
  return 0;
}
