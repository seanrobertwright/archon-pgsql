/**
 * What a Rehearsal and a Migration share: the attempt folder and its record, the retry rules, and
 * the copy-and-verify pass of one Attempt (Schema mismatch check, copy, row counts, content
 * checksums, sequence reset). Each Attempt reads its Snapshot, never the live SQLite file.
 */
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SQL } from 'bun';
import { hostPath, type HostFacts } from './config';
import * as docker from './docker';
import { planCopy, renderMismatchReport } from './plan';
import { MANAGED_LABEL, type Output } from './preflight';
import { appendSection, failureSignature, renderSection, VERIFICATION_REPORT, type VerificationFailure } from './report';
import { skillVersion } from './skill-version';
import { countSourceRows, openSnapshot, readSourceSchema } from './source';
import { readCredentials, readState, statePaths, type SkillState } from './state';
import { archonBuiltSchema, countTargetRows, loadTable, readTargetSchema, resetSequences, type PgLogin } from './target';
import { utcNowIso, utcStamp } from './timestamps';
import { compareChecksums, type TableChecksum } from './verify';

/** The database preflight creates; the skill connects to it to create and drop its own. */
export const ADMIN_DATABASE = 'archon';
/** Attempts one Rehearsal or Migration may take; after that, start a new one with a new Snapshot. */
export const MAX_ATTEMPTS = 3;

/** How a Rehearsal and a Migration differ in naming. */
export interface Flavor {
  kind: 'rehearsal' | 'migration';
  /** The glossary word, for messages. */
  label: 'Rehearsal' | 'Migration';
  /** The command the operator's agent runs. */
  command: 'rehearse' | 'migrate';
  /** The record's file name in the attempt folder. */
  recordFile: string;
  /** Attempt folder names of this flavor. */
  folder: RegExp;
}

export const REHEARSAL: Flavor = {
  kind: 'rehearsal',
  label: 'Rehearsal',
  command: 'rehearse',
  recordFile: 'rehearsal.json',
  folder: /^rehearsal-\d{8}T\d{9}Z$/,
};

export const MIGRATION: Flavor = {
  kind: 'migration',
  label: 'Migration',
  command: 'migrate',
  recordFile: 'migration.json',
  folder: /^migration-\d{8}T\d{9}Z$/,
};

export interface TableCount {
  table: string;
  source: number;
  target: number;
}

/**
 * The attempt folder's record (`rehearsal.json` or `migration.json`). The Snapshot fields describe
 * the whole Rehearsal or Migration; the rest describe its latest Attempt. Earlier failed Attempts
 * are in the Verification report.
 */
export interface AttemptRecord {
  kind: Flavor['kind'];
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
  /** The PostgreSQL database the latest Attempt copied into. */
  database: string;
  /**
   * `refused`: the Migration's Snapshot showed a workflow run still `running`, so nothing was
   * copied and the Snapshot may not be retried.
   */
  outcome: 'running' | 'passed' | 'failed' | 'mismatch' | 'refused';
  failure?: string;
  durations: { snapshotMs: number; copyMs?: number; verifyMs?: number };
  snapshotCopies: number;
  /** The live files the Snapshot copied (a Migration copies the database, `-wal` and `-shm`). */
  snapshotFiles?: string[];
  /** Known-drift SQLite columns left out of the copy. */
  skipped?: { table: string; column: string; rows: number; reason: string }[];
  tables?: TableCount[];
  checksums?: TableChecksum[];
  /** A Migration's Archon-level comparison of the Snapshot and the Target, for the latest Attempt. */
  archonCheck?: { workflowRuns: 'same' | 'differ'; doctor: 'same' | 'differ' };
}

export interface Context {
  facts: HostFacts;
  out: Output;
  /** The login inside this container, which shares the PostgreSQL container's network. */
  login: PgLogin;
  /** The login from the host, through the published port. */
  hostLogin: PgLogin;
  state: SkillState;
}

export function attemptsDir(facts: HostFacts): string {
  return join(statePaths(facts.archonHome).dir, 'attempts');
}

/** A path inside an attempt folder, as this container sees it. */
export function attemptPath(facts: HostFacts, attempt: string, ...parts: string[]): string {
  return join(attemptsDir(facts), attempt, ...parts);
}

/** A path inside an attempt folder, as the host names it, for messages. */
export function attemptHostPath(facts: HostFacts, attempt: string, ...parts: string[]): string {
  return hostPath(facts, 'archon-pgsql', 'attempts', attempt, ...parts);
}

export async function writeRecord(facts: HostFacts, flavor: Flavor, attempt: string, record: AttemptRecord): Promise<void> {
  await Bun.write(attemptPath(facts, attempt, flavor.recordFile), `${JSON.stringify(record, null, 2)}\n`);
}

export async function readRecord(facts: HostFacts, flavor: Flavor, attempt: string): Promise<AttemptRecord> {
  const raw = (await Bun.file(attemptPath(facts, attempt, flavor.recordFile)).json()) as Partial<AttemptRecord>;
  if (raw.kind !== flavor.kind || typeof raw.outcome !== 'string') {
    throw new Error(`${attemptHostPath(facts, attempt, flavor.recordFile)} is not a ${flavor.label} record.`);
  }
  // Records written before Attempts were numbered describe a single Attempt.
  return {
    ...raw,
    attempt: raw.attempt ?? 1,
    attemptStartedAt: raw.attemptStartedAt ?? raw.startedAt,
    signatures: raw.signatures ?? [null],
  } as AttemptRecord;
}

/** The skill's state and logins, or null after refusing because the container is not ready. */
export async function openContext(facts: HostFacts, out: Output): Promise<Context | null> {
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

/** The newest attempt folder of `flavor`, or undefined when there is none. */
export async function newestAttempt(facts: HostFacts, flavor: Flavor): Promise<string | undefined> {
  const names = await readdir(attemptsDir(facts)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
    throw error;
  });
  return names.filter((name) => flavor.folder.test(name)).sort().at(-1);
}

/** Creates a new, empty attempt folder of `flavor` and returns its name. */
export async function newAttemptFolder(facts: HostFacts, flavor: Flavor): Promise<string> {
  const attempt = `${flavor.kind}-${utcStamp()}`;
  await mkdir(attemptsDir(facts), { recursive: true, mode: 0o700 });
  await mkdir(attemptPath(facts, attempt), { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`The attempt folder ${attempt} already exists. Run ${flavor.command} again.`);
  });
  return attempt;
}

/**
 * Why the newest attempt folder of `flavor` cannot take another Attempt, or its name and record
 * when it can.
 */
export async function retryTarget(
  facts: HostFacts,
  flavor: Flavor,
): Promise<{ attempt: string; record: AttemptRecord } | string> {
  const attempt = await newestAttempt(facts, flavor);
  const fresh = `Run ${flavor.command} without --retry`;
  if (attempt === undefined) return `There is no ${flavor.label} to retry. ${fresh}.`;
  const record = await readRecord(facts, flavor, attempt);
  const where = attemptHostPath(facts, attempt);
  if (record.outcome === 'running') {
    return `The newest ${flavor.label} (${where}) is still running or was interrupted. ${fresh}.`;
  }
  if (record.outcome === 'passed') {
    return `The newest ${flavor.label} (${where}) passed. ${fresh} for a new one.`;
  }
  if (record.outcome === 'refused') {
    return `The newest ${flavor.label} (${where}) was refused before copying: ${record.failure ?? 'see its record'}. ${fresh}.`;
  }
  const [previous, last] = record.signatures.slice(-2);
  if (typeof last === 'string' && last === previous) {
    return (
      `Attempts ${String(record.attempt - 1)} and ${String(record.attempt)} of ${where} failed the same way ` +
      `(signature ${last}). Stop retrying; see ${VERIFICATION_REPORT} in that folder.`
    );
  }
  if (record.attempt >= MAX_ATTEMPTS) {
    return `${where} has had ${String(record.attempt)} Attempts, the most one ${flavor.label} may take. See ${VERIFICATION_REPORT} in that folder.`;
  }
  if (!(await Bun.file(attemptPath(facts, attempt, 'snapshot', 'archon.db')).exists())) {
    return `The Snapshot of ${where} is gone, so it cannot be retried. ${fresh}.`;
  }
  return { attempt, record };
}

/** The record of the next Attempt on the same Snapshot as `record`. */
export function nextAttemptRecord(facts: HostFacts, record: AttemptRecord, database: string): AttemptRecord {
  return {
    kind: record.kind,
    startedAt: record.startedAt,
    attempt: record.attempt + 1,
    attemptStartedAt: utcNowIso(),
    signatures: [...record.signatures, null],
    archonVersion: facts.archonVersionLine,
    archonCommit: facts.archonCommit,
    database,
    outcome: 'running',
    durations: { snapshotMs: record.durations.snapshotMs },
    snapshotCopies: record.snapshotCopies,
    ...(record.snapshotFiles ? { snapshotFiles: record.snapshotFiles } : {}),
  };
}

/** Parses the attempt name the host passes back to a later step. */
export function parseAttemptName(flavor: Flavor, step: string, value: string | undefined): string {
  if (value === undefined || !flavor.folder.test(value)) {
    throw new Error(`${step} needs the attempt name the first step printed; got "${String(value)}".`);
  }
  return value;
}

/** Parses the exit code of a command the host ran. */
export function parseExitCode(step: string, value: string | undefined): number {
  if (value === undefined || !/^\d{1,3}$/.test(value)) {
    throw new Error(`${step} needs Archon's exit code; got "${String(value)}".`);
  }
  return Number(value);
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * One Attempt's copy and data Verification, into `target`, which Archon has just built its schema
 * in (exit code `archonExit`). Writes a Mismatch report, or copies every row and checks each
 * table's row count and content checksum, appending any failure to the Verification report. On a
 * pass it resets the sequences and returns true, leaving `record.outcome` for the caller to set.
 * On any failure it sets `record.outcome`, reports why, and returns false.
 */
export async function copyAndVerify(
  ctx: Context,
  flavor: Flavor,
  attempt: string,
  record: AttemptRecord,
  target: SQL,
  archonExit: number,
): Promise<boolean> {
  const { facts, out } = ctx;
  const here = (...parts: string[]): string => attemptHostPath(facts, attempt, ...parts);
  if (archonExit !== 0) {
    record.outcome = 'failed';
    record.failure = `Archon exited with code ${String(archonExit)} while building its schema.`;
    out.refuse(
      `Archon could not build its schema in ${record.database} (exit code ${String(archonExit)}). ` +
        `Its output is in ${here('archon-schema.log')}`,
    );
    return false;
  }

  const source = openSnapshot(attemptPath(facts, attempt, 'snapshot', 'archon.db'));
  try {
    if (!(await archonBuiltSchema(target))) {
      record.outcome = 'failed';
      record.failure = `Archon ran but built no schema in ${record.database}.`;
      out.refuse(`${record.failure} Its output is in ${here('archon-schema.log')}`);
      return false;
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
        snapshot: here('snapshot', 'archon.db'),
        createdAt: utcNowIso(),
      });
      await Bun.write(attemptPath(facts, attempt, 'mismatch-report.md'), report);
      record.outcome = 'mismatch';
      out.refuse(
        `Found ${String(plan.mismatches.length)} Schema mismatch(es); nothing was copied. ` +
          `Mismatch report: ${here('mismatch-report.md')}`,
      );
      return false;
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
      out.info(`Copy took ${seconds(record.durations.copyMs ?? 0)}; Verification took ${seconds(verifyMs)}.`);
      await failVerification(ctx, flavor, attempt, record, failure);
      return false;
    }

    const resetStarted = performance.now();
    await resetSequences(target);
    const copyMs = Math.round(loadMs + performance.now() - resetStarted);
    record.durations = { ...record.durations, copyMs, verifyMs };
    out.info(`Copy took ${seconds(copyMs)}; Verification took ${seconds(verifyMs)}.`);
    const total = tables.reduce((sum, t) => sum + t.source, 0);
    out.info(`${String(total)} rows in ${String(tables.length)} tables: every row count and checksum matches.`);
    return true;
  } finally {
    source.close();
  }
}

/**
 * Records a failed Verification on `record`, appends its section to the Verification report and
 * says what to do next.
 */
export async function failVerification(
  ctx: Context,
  flavor: Flavor,
  attempt: string,
  record: AttemptRecord,
  failure: VerificationFailure,
): Promise<void> {
  const { facts, out } = ctx;
  const signature = failureSignature(failure);
  record.outcome = 'failed';
  record.failure = `Verification failed: ${signature}`;
  record.signatures[record.attempt - 1] = signature;
  const section = renderSection(failure, {
    attempt: record.attempt,
    folder: attemptHostPath(facts, attempt),
    archonVersion: facts.archonVersionLine,
    archonCommit: facts.archonCommit,
    skillVersion: record.skillVersion ?? 'unknown',
    writtenAt: utcNowIso(),
  });
  await appendSection(attemptPath(facts, attempt, VERIFICATION_REPORT), section);
  for (const t of failure.counts) {
    out.refuse(`${t.table}: ${String(t.source)} rows in SQLite, ${String(t.target)} in PostgreSQL.`);
  }
  for (const t of failure.checksums) {
    out.refuse(`${t.table}: content checksums differ${t.columns.length > 0 ? ` (columns: ${t.columns.join(', ')})` : ''}.`);
  }
  for (const a of failure.archon ?? []) {
    out.refuse(`Archon's ${a.check} differ between the Snapshot and PostgreSQL: ${a.detail}`);
  }
  out.refuse(
    `Verification failed on Attempt ${String(record.attempt)}, signature ${signature}. ` +
      `Verification report: ${attemptHostPath(facts, attempt, VERIFICATION_REPORT)}`,
  );
  const previous = record.signatures[record.attempt - 2];
  if (previous === signature) {
    out.refuse(`Attempt ${String(record.attempt - 1)} failed the same way. Stop retrying this ${flavor.label}.`);
  } else if (record.attempt >= MAX_ATTEMPTS) {
    out.refuse(`That was Attempt ${String(record.attempt)}, the last this ${flavor.label} may take.`);
  }
}
