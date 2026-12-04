/**
 * Divergence. Every Migration, Switch and Revert records a summary of both sides (the sync record
 * in the state file). Before a Switch to PostgreSQL, each side is summarized again and compared
 * with its own recorded summary: if either has gained data since, the databases have Diverged.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostFacts } from './config';
import * as docker from './docker';
import { MANAGED_LABEL, type Output } from './preflight';
import { readState, statePaths, writeState, type Credentials, type SyncRecord } from './state';
import { changesSince, summarizeLiveSqlite, summarizePg, type SideSummary } from './summary';
import { connect, databaseExists, type PgLogin } from './target';
import { utcNowIso } from './timestamps';

/** The database preflight creates; the skill connects to it to look for the others. */
const ADMIN_DATABASE = 'archon';

export interface Sides {
  sqlite: SideSummary | null;
  postgresql: SideSummary | null;
}

export type Divergence =
  | { kind: 'same'; since: SyncRecord }
  | { kind: 'diverged'; since: SyncRecord; sqlite: string[]; postgresql: string[] }
  | { kind: 'unknown'; reason: string };

/** The login inside the CLI container, which shares the PostgreSQL container's network. */
export function innerLogin(credentials: Credentials): PgLogin {
  return { ...credentials, host: '127.0.0.1', port: 5432 };
}

/** True when the skill's own container is running. */
export async function containerRunning(facts: HostFacts): Promise<boolean> {
  const container = await docker.inspectContainer(facts.containerName);
  return container !== null && container.labels[MANAGED_LABEL] === 'true' && container.running;
}

/**
 * Summarizes the live SQLite database (through a Snapshot copy) and the PostgreSQL `database`.
 * A side is null when it cannot be read: no `archon.db` or an unreadable one (warned), or the
 * container is down or lacks the database.
 */
export async function readSides(facts: HostFacts, out: Output, credentials: Credentials | null, database: string): Promise<Sides> {
  const liveDb = join(facts.archonHome, 'archon.db');
  let sqlite: SideSummary | null = null;
  if (await Bun.file(liveDb).exists()) {
    const scratch = join(statePaths(facts.archonHome).dir, 'tmp');
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    try {
      sqlite = await summarizeLiveSqlite(liveDb, scratch);
    } catch (error) {
      out.warn(`Could not read the SQLite side: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let postgresql: SideSummary | null = null;
  if (credentials && (await containerRunning(facts))) {
    try {
      postgresql = await summarizePgDatabase(credentials, database);
    } catch (error) {
      out.warn(`Could not read the PostgreSQL side: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { sqlite, postgresql };
}

/** The summary of the PostgreSQL `database`, or null when the container does not hold it. */
async function summarizePgDatabase(credentials: Credentials, database: string): Promise<SideSummary | null> {
  const admin = connect(innerLogin(credentials), ADMIN_DATABASE);
  try {
    if (!(await databaseExists(admin, database))) return null;
  } finally {
    await admin.close();
  }
  const sql = connect(innerLogin(credentials), database);
  try {
    return await summarizePg(sql);
  } finally {
    await sql.close();
  }
}

/** Records both sides as they are now for `database`, after a Migration, Switch or Revert. */
export async function recordSync(facts: HostFacts, event: SyncRecord['event'], database: string, sides: Sides): Promise<void> {
  const paths = statePaths(facts.archonHome);
  const state = await readState(paths);
  if (!state) throw new Error(`${paths.state} vanished while the skill was recording the ${event}.`);
  await writeState(paths, { ...state, sync: { event, at: utcNowIso(), database, ...sides } });
}

/** Whether either side has gained data since the sync record for the Target `database`. */
export function divergence(sync: SyncRecord | undefined, database: string, now: Sides): Divergence {
  if (!sync || sync.database !== database) {
    return { kind: 'unknown', reason: `the skill has no record of both sides for ${database}` };
  }
  const missing = [
    sync.sqlite === null || now.sqlite === null ? ['SQLite'] : [],
    sync.postgresql === null || now.postgresql === null ? ['PostgreSQL'] : [],
  ].flat();
  if (missing.length > 0 || !sync.sqlite || !now.sqlite || !sync.postgresql || !now.postgresql) {
    return { kind: 'unknown', reason: `${missing.join(' and ')} could not be read then or now` };
  }
  const sqlite = changesSince(sync.sqlite, now.sqlite);
  const postgresql = changesSince(sync.postgresql, now.postgresql);
  if (sqlite.length === 0 && postgresql.length === 0) return { kind: 'same', since: sync };
  return { kind: 'diverged', since: sync, sqlite, postgresql };
}

/** One line per side, saying what it gained. */
export function divergenceLines(d: Extract<Divergence, { kind: 'diverged' }>): string[] {
  const side = (name: string, changes: string[]): string => `${name} gained: ${changes.length > 0 ? changes.join(', ') : 'nothing'}`;
  return [side('SQLite', d.sqlite), side('PostgreSQL', d.postgresql)];
}

/** Explains a Divergence that stops a Switch, and the two ways on. */
export function refuseDiverged(out: Output, d: Exclude<Divergence, { kind: 'same' }>, target: string): void {
  if (d.kind === 'diverged') {
    out.refuse(`The SQLite and PostgreSQL databases have Diverged since the last ${d.since.event} (${d.since.at}):`);
    for (const line of divergenceLines(d)) out.refuse(`  ${line}`);
  } else {
    out.refuse(`The skill cannot tell whether the databases have Diverged: ${d.reason}.`);
  }
  out.refuse('Choose one:');
  out.refuse(
    '  1. (default) A fresh Migration of the SQLite database into a new database named with the UTC date: ' +
      `run quiesce-check, then migrate. The Target ${target} becomes a Retired target and is kept.`,
  );
  out.refuse(
    `  2. Switch to the existing Target ${target} without copying anything: run switch --use-existing-target. ` +
      'Archon on PostgreSQL will not see what SQLite gained.',
  );
}

/** The command that removes a Retired target, which the skill never runs itself. */
export function dropCommand(facts: HostFacts, user: string, database: string): string {
  return `docker exec ${facts.containerName} psql -U ${user} -d ${ADMIN_DATABASE} -c "DROP DATABASE ${database}"`;
}
