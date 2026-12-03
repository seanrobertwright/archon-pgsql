/**
 * The Rehearsal, in the two halves the CLI container runs. Between them the host entry point runs
 * the installed Archon against the throwaway database so that Archon builds its own schema there
 * (ADR-0002); this container cannot run the host's Archon.
 *
 * 1. `rehearse-begin`: checks the skill's container, creates the throwaway `archon_rehearsal`
 *    database, takes the Snapshot into a new attempt folder, and hands the host the attempt name
 *    and the database URL.
 * 2. `rehearse-finish`: reads both live schemas, writes a Mismatch report or copies every row,
 *    resets the sequences, compares row counts, records the durations, and drops the database.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostPath, type HostFacts } from './config';
import * as docker from './docker';
import { planCopy, renderMismatchReport } from './plan';
import { MANAGED_LABEL, type Output } from './preflight';
import { takeSnapshot } from './snapshot';
import { countSourceRows, openSnapshot, readSourceSchema } from './source';
import { readCredentials, readState, statePaths } from './state';
import {
  archonBuiltSchema,
  connect,
  countTargetRows,
  createDatabase,
  databaseExists,
  databaseUrl,
  dropDatabase,
  loadTable,
  readTargetSchema,
  resetSequences,
  type PgLogin,
} from './target';
import { utcNowIso, utcStamp } from './timestamps';

export const REHEARSAL_DATABASE = 'archon_rehearsal';
/** The database preflight creates; the skill connects to it to create and drop its own. */
const ADMIN_DATABASE = 'archon';
const ATTEMPT_NAME = /^rehearsal-\d{8}T\d{6}Z$/;

/** What `rehearse-begin` hands the host: the attempt folder's name and the URL Archon should use. */
export interface Handoff {
  attempt: string;
  /** Holds the password. The host passes it to Archon only; never print or log it. */
  url: string;
}

interface Context {
  facts: HostFacts;
  out: Output;
  /** The login inside this container, which shares the PostgreSQL container's network. */
  login: PgLogin;
  /** The login from the host, through the published port. */
  hostLogin: PgLogin;
}

export interface TableCount {
  table: string;
  source: number;
  target: number;
}

export interface RehearsalRecord {
  kind: 'rehearsal';
  startedAt: string;
  finishedAt?: string;
  archonVersion: string;
  archonCommit: string;
  database: string;
  outcome: 'running' | 'passed' | 'failed' | 'mismatch';
  failure?: string;
  durations: { snapshotMs: number; copyMs?: number; verifyMs?: number };
  snapshotCopies: number;
  /** Known-drift SQLite columns left out of the copy. */
  skipped?: { table: string; column: string; rows: number; reason: string }[];
  tables?: TableCount[];
}

function attemptsDir(facts: HostFacts): string {
  return join(statePaths(facts.archonHome).dir, 'attempts');
}

function recordPath(facts: HostFacts, attempt: string): string {
  return join(attemptsDir(facts), attempt, 'rehearsal.json');
}

async function writeRecord(facts: HostFacts, attempt: string, record: RehearsalRecord): Promise<void> {
  await Bun.write(recordPath(facts, attempt), `${JSON.stringify(record, null, 2)}\n`);
}

async function context(facts: HostFacts, out: Output): Promise<Context | null> {
  const paths = statePaths(facts.archonHome);
  const credentials = await readCredentials(paths);
  const state = await readState(paths);
  if (!credentials || !state) {
    out.refuse("The skill's PostgreSQL container is not set up yet. Run preflight first.");
    return null;
  }
  if (state.container !== facts.containerName) {
    out.refuse(
      `The skill's recorded container is "${state.container}", not "${facts.containerName}". Run preflight again.`,
    );
    return null;
  }
  const container = await docker.inspectContainer(facts.containerName);
  if (!container || container.labels[MANAGED_LABEL] !== 'true' || !container.running) {
    out.refuse(`The skill's container "${facts.containerName}" is not running. Run preflight first.`);
    return null;
  }
  const base = { user: credentials.user, password: credentials.password };
  return {
    facts,
    out,
    login: { ...base, host: '127.0.0.1', port: 5432 },
    hostLogin: { ...base, host: '127.0.0.1', port: state.port },
  };
}

/**
 * The first half. Returns the handoff, or null after reporting why it stopped. On failure after
 * the database was created, the database is dropped again.
 */
export async function rehearseBegin(facts: HostFacts, out: Output, replace: boolean): Promise<Handoff | null> {
  const ctx = await context(facts, out);
  if (!ctx) return null;
  const liveDb = join(facts.archonHome, 'archon.db');
  if (!(await Bun.file(liveDb).exists())) {
    out.refuse(`${hostPath(facts, 'archon.db')} does not exist, so there is no SQLite database to rehearse with.`);
    return null;
  }

  const admin = connect(ctx.login, ADMIN_DATABASE);
  try {
    if (await databaseExists(admin, REHEARSAL_DATABASE)) {
      if (!replace) {
        out.refuse(
          `A database named ${REHEARSAL_DATABASE} already exists: another Rehearsal is running, or one was ` +
            'interrupted. If none is running, run rehearse again with --replace to drop it first.',
        );
        return null;
      }
      await dropDatabase(admin, REHEARSAL_DATABASE);
      out.info(`Dropped the leftover ${REHEARSAL_DATABASE} database.`);
    }
    // CREATE DATABASE fails when the name is taken, so of two Rehearsals started together only one
    // gets past this point.
    await createDatabase(admin, REHEARSAL_DATABASE);

    try {
      const attempt = `rehearsal-${utcStamp()}`;
      const dir = join(attemptsDir(facts), attempt);
      await mkdir(attemptsDir(facts), { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        throw new Error(`The attempt folder ${attempt} already exists. Wait a second and run rehearse again.`);
      });
      out.info(`Taking a Snapshot of ${hostPath(facts, 'archon.db')} into ${hostPath(facts, 'archon-pgsql', 'attempts', attempt)}`);
      const started = performance.now();
      const snapshot = await takeSnapshot(liveDb, join(dir, 'snapshot'));
      const snapshotMs = Math.round(performance.now() - started);
      await writeRecord(facts, attempt, {
        kind: 'rehearsal',
        startedAt: utcNowIso(),
        archonVersion: facts.archonVersionLine,
        archonCommit: facts.archonCommit,
        database: REHEARSAL_DATABASE,
        outcome: 'running',
        durations: { snapshotMs },
        snapshotCopies: snapshot.copies,
      });
      out.info(`Snapshot taken in ${seconds(snapshotMs)}.`);
      return { attempt, url: databaseUrl(ctx.hostLogin, REHEARSAL_DATABASE) };
    } catch (error) {
      await dropDatabase(admin, REHEARSAL_DATABASE);
      throw error;
    }
  } finally {
    await admin.close();
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Parses the attempt name the host passes back. */
export function parseAttemptName(value: string | undefined): string {
  if (value === undefined || !ATTEMPT_NAME.test(value)) {
    throw new Error(`rehearse-finish needs the attempt name rehearse-begin printed; got "${String(value)}".`);
  }
  return value;
}

/** Parses the exit code of the host's Archon run. */
export function parseExitCode(value: string | undefined): number {
  if (value === undefined || !/^\d{1,3}$/.test(value)) {
    throw new Error(`rehearse-finish needs Archon's exit code; got "${String(value)}".`);
  }
  return Number(value);
}

/**
 * The second half. Drops the throwaway database before returning, unless the skill's container
 * cannot be reached at all. Returns the exit code: 0 when every row count matches, 1 otherwise.
 */
export async function rehearseFinish(facts: HostFacts, out: Output, attempt: string, archonExit: number): Promise<number> {
  const ctx = await context(facts, out);
  if (!ctx) return 1;
  const admin = connect(ctx.login, ADMIN_DATABASE);
  let record: RehearsalRecord | undefined;
  try {
    record = (await Bun.file(recordPath(facts, attempt)).json()) as RehearsalRecord;
    const code = await finish(ctx, attempt, record, archonExit);
    record.finishedAt = utcNowIso();
    await writeRecord(facts, attempt, record);
    return code;
  } catch (error) {
    if (record) {
      record.outcome = 'failed';
      record.failure = error instanceof Error ? error.message : String(error);
      record.finishedAt = utcNowIso();
      await writeRecord(facts, attempt, record);
    }
    throw error;
  } finally {
    await dropDatabase(admin, REHEARSAL_DATABASE).then(
      () => {
        out.info(`Dropped the throwaway ${REHEARSAL_DATABASE} database.`);
      },
      (error: unknown) => {
        out.warn(`Could not drop ${REHEARSAL_DATABASE}: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    await admin.close();
  }
}

async function finish(ctx: Context, attempt: string, record: RehearsalRecord, archonExit: number): Promise<number> {
  const { facts, out } = ctx;
  const attemptHost = (...parts: string[]): string => hostPath(facts, 'archon-pgsql', 'attempts', attempt, ...parts);
  if (archonExit !== 0) {
    record.outcome = 'failed';
    record.failure = `Archon exited with code ${String(archonExit)} while building its schema.`;
    out.refuse(
      `Archon could not build its schema in the throwaway database (exit code ${String(archonExit)}). ` +
        `Its output is in ${attemptHost('archon-schema.log')}`,
    );
    return 1;
  }

  const target = connect(ctx.login, REHEARSAL_DATABASE);
  const source = openSnapshot(join(attemptsDir(facts), attempt, 'snapshot', 'archon.db'));
  try {
    if (!(await archonBuiltSchema(target))) {
      record.outcome = 'failed';
      record.failure = 'Archon ran but built no schema in the throwaway database.';
      out.refuse(`${record.failure} Its output is in ${attemptHost('archon-schema.log')}`);
      return 1;
    }
    const plan = planCopy(readSourceSchema(source), await readTargetSchema(target));
    record.skipped = plan.skipped;
    for (const skip of plan.skipped) {
      out.warn(`Left out ${skip.table}.${skip.column} (${String(skip.rows)} rows), a known SQLite-only column: ${skip.reason}.`);
    }
    if (plan.mismatches.length > 0) {
      const report = renderMismatchReport(plan.mismatches, {
        archonVersion: facts.archonVersionLine,
        archonCommit: facts.archonCommit,
        snapshot: attemptHost('snapshot', 'archon.db'),
        createdAt: utcNowIso(),
      });
      await Bun.write(join(attemptsDir(facts), attempt, 'mismatch-report.md'), report);
      record.outcome = 'mismatch';
      out.refuse(
        `Found ${String(plan.mismatches.length)} Schema mismatch(es); nothing was copied. ` +
          `Mismatch report: ${attemptHost('mismatch-report.md')}`,
      );
      return 1;
    }

    out.info(`Copying ${String(plan.tables.length)} tables.`);
    const copyStarted = performance.now();
    for (const table of plan.tables) await loadTable(target, source, table);
    await resetSequences(target);
    const copyMs = Math.round(performance.now() - copyStarted);

    const verifyStarted = performance.now();
    const tables: TableCount[] = [];
    for (const table of plan.tables) {
      tables.push({ table: table.table, source: countSourceRows(source, table.table), target: await countTargetRows(target, table.table) });
    }
    const verifyMs = Math.round(performance.now() - verifyStarted);
    record.durations = { ...record.durations, copyMs, verifyMs };
    record.tables = tables;

    const wrong = tables.filter((t) => t.source !== t.target);
    const total = tables.reduce((sum, t) => sum + t.source, 0);
    out.info(`Copy took ${seconds(copyMs)}; row counts took ${seconds(verifyMs)}.`);
    if (wrong.length > 0) {
      record.outcome = 'failed';
      record.failure = `Row counts differ in ${String(wrong.length)} table(s).`;
      for (const t of wrong) {
        out.refuse(`${t.table}: ${String(t.source)} rows in SQLite, ${String(t.target)} in PostgreSQL.`);
      }
      return 1;
    }
    record.outcome = 'passed';
    out.info(`Rehearsal passed: ${String(total)} rows in ${String(tables.length)} tables, every row count matches.`);
    out.info(`Record: ${attemptHost('rehearsal.json')}`);
    return 0;
  } finally {
    source.close();
    await target.close();
  }
}
