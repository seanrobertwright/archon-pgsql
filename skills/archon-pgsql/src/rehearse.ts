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
import { join } from 'node:path';
import { hostPath, type HostFacts } from './config';
import {
  ADMIN_DATABASE,
  attemptHostPath,
  attemptPath,
  copyAndVerify,
  newAttemptFolder,
  nextAttemptRecord,
  openContext,
  readRecord,
  REHEARSAL,
  retryTarget,
  seconds,
  writeRecord,
  type AttemptRecord,
  type Context,
} from './attempt';
import type { Output } from './preflight';
import { takeSnapshot } from './snapshot';
import { readState, statePaths, writeState } from './state';
import { connect, createDatabase, databaseExists, databaseUrl, dropDatabase } from './target';
import { utcNowIso } from './timestamps';

export const REHEARSAL_DATABASE = 'archon_rehearsal';

/** What a first step hands the host: the attempt folder's name and the URL Archon should use. */
export interface Handoff {
  attempt: string;
  /** Holds the password. The host passes it to Archon only; never print or log it. */
  url: string;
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
  const ctx = await openContext(facts, out);
  if (!ctx) return null;
  let retry: { attempt: string; record: AttemptRecord } | undefined;
  if (options.retry) {
    const found = await retryTarget(facts, REHEARSAL);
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
        const again = await retryTarget(facts, REHEARSAL);
        if (typeof again === 'string' || again.attempt !== retry.attempt || again.record.attempt !== retry.record.attempt) {
          await dropDatabase(admin, REHEARSAL_DATABASE);
          out.refuse(typeof again === 'string' ? again : 'Another Rehearsal Attempt ran meanwhile. Run rehearse --retry again.');
          return null;
        }
        const { attempt, record } = again;
        const next = nextAttemptRecord(facts, record, REHEARSAL_DATABASE);
        await writeRecord(facts, REHEARSAL, attempt, next);
        out.info(`Attempt ${String(next.attempt)} of ${attemptHostPath(facts, attempt)}, on its Snapshot.`);
        return { attempt, url: databaseUrl(ctx.hostLogin, REHEARSAL_DATABASE) };
      }
      const attempt = await newAttemptFolder(facts, REHEARSAL);
      out.info(`Taking a Snapshot of ${hostPath(facts, 'archon.db')} into ${attemptHostPath(facts, attempt)}`);
      const started = performance.now();
      const snapshot = await takeSnapshot(liveDb, attemptPath(facts, attempt, 'snapshot'));
      const snapshotMs = Math.round(performance.now() - started);
      const startedAt = utcNowIso();
      await writeRecord(facts, REHEARSAL, attempt, {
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

/**
 * The second half. Drops the throwaway database before returning, unless the skill's container
 * cannot be reached at all. Returns the exit code: 0 when Verification passes, 1 otherwise.
 */
export async function rehearseFinish(facts: HostFacts, out: Output, attempt: string, archonExit: number): Promise<number> {
  const ctx = await openContext(facts, out);
  if (!ctx) return 1;
  const admin = connect(ctx.login, ADMIN_DATABASE);
  let record: AttemptRecord | undefined;
  try {
    record = await readRecord(facts, REHEARSAL, attempt);
    const code = await finish(ctx, attempt, record, archonExit);
    record.finishedAt = utcNowIso();
    await writeRecord(facts, REHEARSAL, attempt, record);
    return code;
  } catch (error) {
    if (record) {
      record.outcome = 'failed';
      record.failure = error instanceof Error ? error.message : String(error);
      record.finishedAt = utcNowIso();
      await writeRecord(facts, REHEARSAL, attempt, record);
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

async function finish(ctx: Context, attempt: string, record: AttemptRecord, archonExit: number): Promise<number> {
  const target = connect(ctx.login, REHEARSAL_DATABASE);
  try {
    if (!(await copyAndVerify(ctx, REHEARSAL, attempt, record, target, archonExit))) return 1;
  } finally {
    await target.close();
  }
  record.outcome = 'passed';
  await recordPass(ctx, attempt, record);
  ctx.out.info(`Rehearsal passed on Attempt ${String(record.attempt)}.`);
  ctx.out.info(`Record: ${attemptHostPath(ctx.facts, attempt, REHEARSAL.recordFile)}`);
  return 0;
}

/** Records the skill and Archon versions of a passed Rehearsal in the state file. */
async function recordPass(ctx: Context, attempt: string, record: AttemptRecord): Promise<void> {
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
