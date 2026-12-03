/**
 * The Rehearsal, in the two halves the CLI container runs. Between them the host entry point runs
 * the installed Archon against the throwaway database so that Archon builds its own schema there
 * (ADR-0002); this container cannot run the host's Archon.
 *
 * 1. `rehearse-begin`: checks the skill's container, creates the throwaway `archon_rehearsal`
 *    database, takes the Snapshot into a new attempt folder (or, with `--retry`, reuses the newest
 *    one for its next Attempt), and hands the host the attempt name and the database URL.
 * 2. `rehearse-finish`: reads both live schemas, writes a Mismatch report or copies every row,
 *    runs Verification (row counts and content checksums), appends any failure to the
 *    Verification report, resets the sequences, records the durations and, on a pass, the skill
 *    and Archon versions in the state file, and drops the database.
 */
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostPath, type HostFacts } from './config';
import * as docker from './docker';
import { planCopy, renderMismatchReport } from './plan';
import { MANAGED_LABEL, type Output } from './preflight';
import { appendSection, failureSignature, renderSection, VERIFICATION_REPORT, type VerificationFailure } from './report';
import { skillVersion } from './skill-version';
import { takeSnapshot } from './snapshot';
import { countSourceRows, openSnapshot, readSourceSchema } from './source';
import { readCredentials, readState, statePaths, writeState, type SkillState } from './state';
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
import { compareChecksums, type TableChecksum } from './verify';

export const REHEARSAL_DATABASE = 'archon_rehearsal';
/** The database preflight creates; the skill connects to it to create and drop its own. */
const ADMIN_DATABASE = 'archon';
const ATTEMPT_NAME = /^rehearsal-\d{8}T\d{9}Z$/;
/** Attempts one Rehearsal may take; after that, start a new Rehearsal with a new Snapshot. */
export const MAX_ATTEMPTS = 3;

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
  state: SkillState;
}

export interface TableCount {
  table: string;
  source: number;
  target: number;
}

/**
 * The attempt folder's `rehearsal.json`. The Snapshot fields describe the whole Rehearsal; the
 * rest describe its latest Attempt. Earlier failed Attempts are in the Verification report.
 */
export interface RehearsalRecord {
  kind: 'rehearsal';
  startedAt: string;
  finishedAt?: string;
  /** The latest Attempt's number, from 1. */
  attempt: number;
  attemptStartedAt: string;
  /** Each Attempt's failure signature, in order; null for one that passed or failed before Verification. */
  signatures: (string | null)[];
  archonVersion: string;
  archonCommit: string;
  skillVersion?: string;
  database: string;
  outcome: 'running' | 'passed' | 'failed' | 'mismatch';
  failure?: string;
  durations: { snapshotMs: number; copyMs?: number; verifyMs?: number };
  snapshotCopies: number;
  /** Known-drift SQLite columns left out of the copy. */
  skipped?: { table: string; column: string; rows: number; reason: string }[];
  tables?: TableCount[];
  checksums?: TableChecksum[];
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
    state,
  };
}

async function readRecord(facts: HostFacts, attempt: string): Promise<RehearsalRecord> {
  const raw = (await Bun.file(recordPath(facts, attempt)).json()) as Partial<RehearsalRecord>;
  if (raw.kind !== 'rehearsal' || typeof raw.outcome !== 'string') {
    throw new Error(`${hostPath(facts, 'archon-pgsql', 'attempts', attempt, 'rehearsal.json')} is not a Rehearsal record.`);
  }
  // Records written before Attempts were numbered describe a single Attempt.
  return { ...raw, attempt: raw.attempt ?? 1, attemptStartedAt: raw.attemptStartedAt ?? raw.startedAt, signatures: raw.signatures ?? [null] } as RehearsalRecord;
}

/** The newest Rehearsal's folder name, or undefined when there is none. */
async function newestRehearsal(facts: HostFacts): Promise<string | undefined> {
  const names = await readdir(attemptsDir(facts)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
    throw error;
  });
  return names.filter((name) => ATTEMPT_NAME.test(name)).sort().at(-1);
}

/**
 * Why the newest Rehearsal cannot take another Attempt, or its folder and record when it can.
 */
async function retryTarget(facts: HostFacts): Promise<{ attempt: string; record: RehearsalRecord } | string> {
  const attempt = await newestRehearsal(facts);
  if (attempt === undefined) return 'There is no Rehearsal to retry. Run rehearse without --retry.';
  const record = await readRecord(facts, attempt);
  const where = hostPath(facts, 'archon-pgsql', 'attempts', attempt);
  if (record.outcome === 'running') {
    return `The newest Rehearsal (${where}) is still running or was interrupted. Run rehearse without --retry.`;
  }
  if (record.outcome === 'passed') {
    return `The newest Rehearsal (${where}) passed. Run rehearse without --retry for a new one.`;
  }
  const [previous, last] = record.signatures.slice(-2);
  if (typeof last === 'string' && last === previous) {
    return (
      `Attempts ${String(record.attempt - 1)} and ${String(record.attempt)} of ${where} failed the same way ` +
      `(signature ${last}). Stop retrying; see ${VERIFICATION_REPORT} in that folder.`
    );
  }
  if (record.attempt >= MAX_ATTEMPTS) {
    return `${where} has had ${String(record.attempt)} Attempts, the most one Rehearsal may take. See ${VERIFICATION_REPORT} in that folder.`;
  }
  if (!(await Bun.file(join(attemptsDir(facts), attempt, 'snapshot', 'archon.db')).exists())) {
    return `The Snapshot of ${where} is gone, so it cannot be retried. Run rehearse without --retry.`;
  }
  return { attempt, record };
}

export interface BeginOptions {
  /** Drop a leftover throwaway database first. */
  replace: boolean;
  /** Run the next Attempt of the newest Rehearsal, on its Snapshot, instead of a new Rehearsal. */
  retry: boolean;
}

/**
 * The first half. Returns the handoff, or null after reporting why it stopped. On failure after
 * the database was created, the database is dropped again.
 */
export async function rehearseBegin(facts: HostFacts, out: Output, options: BeginOptions): Promise<Handoff | null> {
  const ctx = await context(facts, out);
  if (!ctx) return null;
  let retry: { attempt: string; record: RehearsalRecord } | undefined;
  if (options.retry) {
    const found = await retryTarget(facts);
    if (typeof found === 'string') {
      out.refuse(found);
      return null;
    }
    retry = found;
  }
  const liveDb = join(facts.archonHome, 'archon.db');
  if (!(await Bun.file(liveDb).exists())) {
    out.refuse(`${hostPath(facts, 'archon.db')} does not exist, so there is no SQLite database to rehearse with.`);
    return null;
  }

  const admin = connect(ctx.login, ADMIN_DATABASE);
  try {
    if (await databaseExists(admin, REHEARSAL_DATABASE)) {
      if (!options.replace) {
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
      if (retry) {
        // Check again now that this run holds the throwaway database: another --retry may have run
        // a whole Attempt since the check above.
        const again = await retryTarget(facts);
        if (typeof again === 'string' || again.attempt !== retry.attempt || again.record.attempt !== retry.record.attempt) {
          await dropDatabase(admin, REHEARSAL_DATABASE);
          out.refuse(typeof again === 'string' ? again : 'Another Rehearsal Attempt ran meanwhile. Run rehearse --retry again.');
          return null;
        }
        const { attempt, record } = again;
        const next: RehearsalRecord = {
          kind: 'rehearsal',
          startedAt: record.startedAt,
          attempt: record.attempt + 1,
          attemptStartedAt: utcNowIso(),
          signatures: [...record.signatures, null],
          archonVersion: facts.archonVersionLine,
          archonCommit: facts.archonCommit,
          database: REHEARSAL_DATABASE,
          outcome: 'running',
          durations: { snapshotMs: record.durations.snapshotMs },
          snapshotCopies: record.snapshotCopies,
        };
        await writeRecord(facts, attempt, next);
        out.info(
          `Attempt ${String(next.attempt)} of ${hostPath(facts, 'archon-pgsql', 'attempts', attempt)}, on its Snapshot.`,
        );
        return { attempt, url: databaseUrl(ctx.hostLogin, REHEARSAL_DATABASE) };
      }
      const attempt = `rehearsal-${utcStamp()}`;
      const dir = join(attemptsDir(facts), attempt);
      await mkdir(attemptsDir(facts), { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        throw new Error(`The attempt folder ${attempt} already exists. Run rehearse again.`);
      });
      out.info(`Taking a Snapshot of ${hostPath(facts, 'archon.db')} into ${hostPath(facts, 'archon-pgsql', 'attempts', attempt)}`);
      const started = performance.now();
      const snapshot = await takeSnapshot(liveDb, join(dir, 'snapshot'));
      const snapshotMs = Math.round(performance.now() - started);
      const startedAt = utcNowIso();
      await writeRecord(facts, attempt, {
        kind: 'rehearsal',
        startedAt,
        attempt: 1,
        attemptStartedAt: startedAt,
        signatures: [null],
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
 * cannot be reached at all. Returns the exit code: 0 when Verification passes, 1 otherwise.
 */
export async function rehearseFinish(facts: HostFacts, out: Output, attempt: string, archonExit: number): Promise<number> {
  const ctx = await context(facts, out);
  if (!ctx) return 1;
  const admin = connect(ctx.login, ADMIN_DATABASE);
  let record: RehearsalRecord | undefined;
  try {
    record = await readRecord(facts, attempt);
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
    const loadStarted = performance.now();
    for (const table of plan.tables) await loadTable(target, source, table);
    const loadMs = performance.now() - loadStarted;

    // Verification compares the rows as copied, before the sequence reset raises the event-sequence
    // high-water row above the Source's value on purpose.
    const verifyStarted = performance.now();
    const tables: TableCount[] = [];
    for (const table of plan.tables) {
      tables.push({ table: table.table, source: countSourceRows(source, table.table), target: await countTargetRows(target, table.table) });
    }
    const checks = await compareChecksums(source, target, plan.tables);
    const verifyMs = Math.round(performance.now() - verifyStarted);
    record.tables = tables;
    record.checksums = checks.checksums;
    record.skillVersion = await skillVersion();

    const failure: VerificationFailure = {
      counts: tables.filter((t) => t.source !== t.target),
      checksums: checks.failures,
    };
    if (failure.counts.length > 0 || failure.checksums.length > 0) {
      record.durations = { ...record.durations, copyMs: Math.round(loadMs), verifyMs };
      return await failVerification(ctx, attempt, record, failure);
    }

    const resetStarted = performance.now();
    await resetSequences(target);
    const copyMs = Math.round(loadMs + performance.now() - resetStarted);
    record.durations = { ...record.durations, copyMs, verifyMs };
    out.info(`Copy took ${seconds(copyMs)}; Verification took ${seconds(verifyMs)}.`);

    const total = tables.reduce((sum, t) => sum + t.source, 0);
    record.outcome = 'passed';
    await recordPass(ctx, attempt, record);
    out.info(
      `Rehearsal passed on Attempt ${String(record.attempt)}: ${String(total)} rows in ${String(tables.length)} tables, ` +
        'every row count and checksum matches.',
    );
    out.info(`Record: ${attemptHost('rehearsal.json')}`);
    return 0;
  } finally {
    source.close();
    await target.close();
  }
}

/** Records the failure, appends its section to the Verification report and says what to do next. */
async function failVerification(ctx: Context, attempt: string, record: RehearsalRecord, failure: VerificationFailure): Promise<number> {
  const { facts, out } = ctx;
  const signature = failureSignature(failure);
  record.outcome = 'failed';
  record.failure = `Verification failed: ${signature}`;
  record.signatures[record.attempt - 1] = signature;
  const section = renderSection(failure, {
    attempt: record.attempt,
    folder: hostPath(facts, 'archon-pgsql', 'attempts', attempt),
    archonVersion: facts.archonVersionLine,
    archonCommit: facts.archonCommit,
    skillVersion: record.skillVersion ?? 'unknown',
    writtenAt: utcNowIso(),
  });
  await appendSection(join(attemptsDir(facts), attempt, VERIFICATION_REPORT), section);
  out.info(`Copy took ${seconds(record.durations.copyMs ?? 0)}; Verification took ${seconds(record.durations.verifyMs ?? 0)}.`);
  for (const t of failure.counts) {
    out.refuse(`${t.table}: ${String(t.source)} rows in SQLite, ${String(t.target)} in PostgreSQL.`);
  }
  for (const t of failure.checksums) {
    out.refuse(`${t.table}: content checksums differ${t.columns.length > 0 ? ` (columns: ${t.columns.join(', ')})` : ''}.`);
  }
  out.refuse(
    `Verification failed on Attempt ${String(record.attempt)}, signature ${signature}. ` +
      `Verification report: ${hostPath(facts, 'archon-pgsql', 'attempts', attempt, VERIFICATION_REPORT)}`,
  );
  const previous = record.signatures[record.attempt - 2];
  if (previous === signature) {
    out.refuse(`Attempt ${String(record.attempt - 1)} failed the same way. Stop retrying this Rehearsal.`);
  }
  return 1;
}

/** Records the skill and Archon versions of a passed Rehearsal in the state file. */
async function recordPass(ctx: Context, attempt: string, record: RehearsalRecord): Promise<void> {
  const paths = statePaths(ctx.facts.archonHome);
  // Read again: preflight may have rewritten the state file since this command started.
  const state = (await readState(paths)) ?? ctx.state;
  await writeState(paths, {
    ...state,
    lastPassedRehearsal: {
      folder: attempt,
      attempt: record.attempt,
      passedAt: utcNowIso(),
      skillVersion: record.skillVersion ?? 'unknown',
      archonVersion: record.archonVersion,
      archonCommit: record.archonCommit,
    },
  });
}
