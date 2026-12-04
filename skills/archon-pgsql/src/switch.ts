/**
 * Switch and Revert. Both edit one file, the Archon home's env file, and in it only the line that
 * assigns `DATABASE_URL`, after a timestamped backup (ADR-0001). Neither opens the live SQLite
 * files. Revert opens the Target's Snapshot, a copy, to count what exists only in PostgreSQL.
 * Both record a summary of each side (the sync record), read from a fresh copy of the live SQLite
 * files and from PostgreSQL; a Switch first refuses when either side has gained data since the
 * last record (Diverged), unless told to use the existing Target anyway.
 */
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostPath, type HostFacts } from './config';
import * as docker from './docker';
import { databaseUrlValue, EnvText } from './env-file';
import { isOwnDatabaseUrl, MANAGED_LABEL, type Output } from './preflight';
import { openSnapshot, quoteIdent } from './source';
import { divergence, innerLogin, readSides, recordSync, refuseDiverged } from './sync';
import {
  readCredentials,
  readState,
  statePaths,
  writeState,
  type Credentials,
  type SkillState,
  type StatePaths,
  type TargetRecord,
} from './state';
import { archonBuiltSchema, connect, databaseExists, databaseUrl } from './target';
import { utcStamp } from './timestamps';

const ENV_FILE = '.env';
/** The database preflight creates; the skill connects to it to look for the others. */
const ADMIN_DATABASE = 'archon';
/** The tables whose rows Revert counts when they exist only in PostgreSQL, and what to call them. */
const COUNTED_TABLES: [table: string, label: string][] = [
  ['remote_agent_workflow_runs', 'workflow runs'],
  ['remote_agent_conversations', 'conversations'],
];

interface EnvFile {
  path: string;
  exists: boolean;
  /** The file's bytes, empty when it does not exist. */
  bytes: Uint8Array;
  mode: number;
  env: EnvText;
}

async function readEnv(facts: HostFacts): Promise<EnvFile> {
  const path = join(facts.archonHome, ENV_FILE);
  const file = Bun.file(path);
  if (!(await file.exists())) return { path, exists: false, bytes: new Uint8Array(), mode: 0o600, env: EnvText.fromBytes(new Uint8Array()) };
  const bytes = await file.bytes();
  const mode = (await stat(path)).mode & 0o777;
  return { path, exists: true, bytes, mode, env: EnvText.fromBytes(bytes) };
}

/**
 * Copies the env file's bytes to `backups/env-<UTC time>` in the skill's state folder, mode 0600,
 * never replacing an earlier backup. Returns the backup's name.
 */
async function backupEnv(paths: StatePaths, bytes: Uint8Array): Promise<string> {
  const dir = join(paths.dir, 'backups');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = utcStamp();
  for (let n = 0; ; n++) {
    const name = n === 0 ? `env-${stamp}` : `env-${stamp}-${String(n)}`;
    try {
      await writeFile(join(dir, name), bytes, { flag: 'wx', mode: 0o600 });
      await chmod(join(dir, name), 0o600);
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/** Replaces the env file through a uniquely named temporary file beside it, keeping its mode. */
async function writeEnv(file: EnvFile, bytes: Uint8Array): Promise<void> {
  const temp = `${file.path}.archon-pgsql-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: file.mode });
    await chmod(temp, file.mode);
    await rename(temp, file.path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The database a PostgreSQL URL names, or undefined when it is not one. */
export function urlDatabase(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname.replace(/^\//, '')) || undefined;
  } catch {
    return undefined;
  }
}

function warnShellOverrides(facts: HostFacts, out: Output): void {
  const where = [
    facts.shellDatabaseUrl === undefined ? [] : ['your shell environment'],
    facts.userDatabaseUrl === undefined ? [] : ['your user environment'],
  ].flat();
  if (where.length > 0) {
    out.warn(
      `DATABASE_URL is also set in ${where.join(' and ')}. An Archon started from there may use that value ` +
        `instead of ${ENV_FILE}. Check the active database after the restart.`,
    );
  }
}

function tooManyLines(facts: HostFacts, file: EnvFile, out: Output): boolean {
  if (file.env.databaseUrlLineCount() <= 1) return false;
  out.refuse(
    `${hostPath(facts, ENV_FILE)} assigns DATABASE_URL on more than one line, so the skill cannot tell which one ` +
      'Archon uses. Leave one line, then try again.',
  );
  return true;
}

export interface SwitchOptions {
  /** Switch even when the databases have Diverged, without copying anything. */
  useExistingTarget: boolean;
}

/**
 * Points Archon at the Target database: sets the `DATABASE_URL` line of the Archon home's env
 * file to the Target's URL, after a backup. Refuses when the databases have Diverged since the
 * last Migration, Switch or Revert, unless `options.useExistingTarget`. Before it changes a line
 * the skill did not write, it records that line, or its absence, in the state file for Revert.
 * Afterwards it records both sides. Returns the exit code.
 */
export async function switchToTarget(facts: HostFacts, out: Output, options: SwitchOptions = { useExistingTarget: false }): Promise<number> {
  const paths = statePaths(facts.archonHome);
  const credentials = await readCredentials(paths);
  const state = await readState(paths);
  if (!credentials || !state) {
    out.refuse("The skill's PostgreSQL container is not set up yet. Run preflight first.");
    return 1;
  }
  if (!state.target) {
    out.refuse('There is no Target database yet. A Migration fills one; a Switch copies no data.');
    return 1;
  }
  if (!(await targetIsReady(facts, credentials, state.target, out))) return 1;

  const file = await readEnv(facts);
  if (tooManyLines(facts, file, out)) return 1;
  const envPath = hostPath(facts, ENV_FILE);
  const current = file.env.databaseUrlLine();
  const currentValue = current === null ? '' : databaseUrlValue(current);
  const url = databaseUrl({ ...credentials, host: '127.0.0.1', port: state.port }, state.target.database);
  if (currentValue === url) {
    out.info(`${envPath} already points Archon at the Target database ${state.target.database}. Nothing changed.`);
    warnShellOverrides(facts, out);
    return 0;
  }
  const ownLine = currentValue !== '' && isOwnDatabaseUrl(currentValue, credentials, state);
  if (currentValue !== '' && !ownLine) {
    out.refuse(
      `${envPath} sets DATABASE_URL to a database this skill did not configure. The skill never overrides a ` +
        'database you chose. Remove that setting first if you want Archon moved to the skill\'s PostgreSQL container.',
    );
    return 1;
  }
  if (ownLine && !state.originalDatabaseUrl) {
    out.refuse(
      `${envPath} already points at the skill's container, but the state file does not record the line it ` +
        'replaced, so a Revert could not restore it. Set DATABASE_URL back to what you had, then switch again.',
    );
    return 1;
  }

  const sides = await readSides(facts, out, credentials, state.target.database);
  const diverged = divergence(state.sync, state.target.database, sides);
  if (diverged.kind !== 'same') {
    if (!options.useExistingTarget) {
      refuseDiverged(out, diverged, state.target.database);
      return 1;
    }
    out.warn(
      `Switching to the existing Target ${state.target.database} although ` +
        (diverged.kind === 'diverged' ? 'the databases have Diverged' : `the skill cannot tell whether they have Diverged (${diverged.reason})`) +
        '. Nothing is copied.',
    );
  }

  if (!ownLine) {
    // Archon is on the Source database: this line, or its absence, is what Revert returns to.
    const latest = (await readState(paths)) ?? state;
    await writeState(paths, { ...latest, originalDatabaseUrl: { line: current, fileExisted: file.exists } });
  }
  const backup = file.exists ? await backupEnv(paths, file.bytes) : undefined;
  file.env.setDatabaseUrl(url);
  await writeEnv(file, file.env.toBytes());
  await recordSync(facts, 'switch', state.target.database, sides);

  out.info(`Switched: ${envPath} now points Archon at the Target database ${state.target.database}.`);
  if (backup) out.info(`Backup of the previous file: ${hostPath(facts, 'archon-pgsql', 'backups', backup)}`);
  out.info('Restart Archon, then confirm it is on PostgreSQL.');
  warnShellOverrides(facts, out);
  return 0;
}

/** True when the skill's container is running and holds the Target database with Archon's schema. */
async function targetIsReady(
  facts: HostFacts,
  credentials: Credentials,
  target: TargetRecord,
  out: Output,
): Promise<boolean> {
  const container = await docker.inspectContainer(facts.containerName);
  if (!container || container.labels[MANAGED_LABEL] !== 'true' || !container.running) {
    out.refuse(`The skill's container "${facts.containerName}" is not running. Run preflight first.`);
    return false;
  }
  const login = innerLogin(credentials);
  const admin = connect(login, ADMIN_DATABASE);
  try {
    if (!(await databaseExists(admin, target.database))) {
      out.refuse(`The Target database ${target.database} is not in the skill's container.`);
      return false;
    }
  } finally {
    await admin.close();
  }
  const sql = connect(login, target.database);
  try {
    if (!(await archonBuiltSchema(sql))) {
      out.refuse(`The Target database ${target.database} holds no Archon schema.`);
      return false;
    }
  } finally {
    await sql.close();
  }
  return true;
}

/**
 * Points Archon back at the Source database: restores the `DATABASE_URL` line recorded at the
 * Switch, or removes the line when there was none, after a backup. First reports how many
 * workflow runs and conversations exist only in PostgreSQL. Returns the exit code.
 */
export async function revertToSource(facts: HostFacts, out: Output): Promise<number> {
  const paths = statePaths(facts.archonHome);
  const state = await readState(paths);
  const original = state?.originalDatabaseUrl;
  if (!state || !original) {
    out.refuse('This skill has not switched Archon to PostgreSQL, so there is nothing to revert.');
    return 1;
  }
  const credentials = await readCredentials(paths);
  const file = await readEnv(facts);
  if (tooManyLines(facts, file, out)) return 1;
  const envPath = hostPath(facts, ENV_FILE);
  const current = file.env.databaseUrlLine();
  if (current === original.line) {
    out.info(`${envPath} already has the DATABASE_URL line it had before the Switch. Nothing changed.`);
    return 0;
  }
  const currentValue = current === null ? '' : databaseUrlValue(current);
  if (current !== null && !isOwnDatabaseUrl(currentValue, credentials, state)) {
    out.refuse(
      `${envPath} sets DATABASE_URL to something this skill did not write, so the skill leaves it alone. ` +
        'Change it yourself if you want Archon back on SQLite.',
    );
    return 1;
  }

  if (current !== null && credentials) await reportOnlyInTarget(facts, credentials, state, currentValue, out);
  // Both sides as Archon leaves them, recorded once the Revert is done.
  const left = (current === null ? undefined : urlDatabase(currentValue)) ?? state.target?.database;
  const sides = left === undefined ? undefined : await readSides(facts, out, credentials, left);

  const backup = file.exists ? await backupEnv(paths, file.bytes) : undefined;
  if (original.line === null) file.env.removeDatabaseUrlLine();
  else file.env.restoreDatabaseUrlLine(original.line);
  if (!original.fileExisted && file.env.isEmpty()) {
    // The Switch created the file to hold its one line; there was no file before.
    await rm(file.path, { force: true });
  } else {
    await writeEnv(file, file.env.toBytes());
  }

  if (left !== undefined && sides) await recordSync(facts, 'revert', left, sides);
  out.info(
    original.line === null
      ? `Reverted: removed the DATABASE_URL line from ${envPath}; Archon will use its SQLite database.`
      : `Reverted: restored the DATABASE_URL line ${envPath} had before the Switch; Archon will use its SQLite database.`,
  );
  if (backup) out.info(`Backup of the previous file: ${hostPath(facts, 'archon-pgsql', 'backups', backup)}`);
  out.info('Restart Archon, then confirm it is on SQLite.');
  warnShellOverrides(facts, out);
  return 0;
}

/**
 * Prints how many workflow runs and conversations the database `url` names holds that its
 * Snapshot does not: rows Archon wrote while on PostgreSQL, which it will not see on SQLite.
 * Warns, and carries on, when it cannot count them.
 */
async function reportOnlyInTarget(
  facts: HostFacts,
  credentials: Credentials,
  state: SkillState,
  url: string,
  out: Output,
): Promise<void> {
  const database = urlDatabase(url);
  const target = state.target;
  if (database === undefined || !target || target.database !== database) {
    out.warn(`Could not count what exists only in PostgreSQL: ${database ?? 'that database'} is not the recorded Target.`);
    return;
  }
  const snapshotPath = join(statePaths(facts.archonHome).dir, 'attempts', target.attempt, 'snapshot', 'archon.db');
  if (!(await Bun.file(snapshotPath).exists())) {
    out.warn(
      `Could not count what exists only in PostgreSQL: the Target's Snapshot ` +
        `(${hostPath(facts, 'archon-pgsql', 'attempts', target.attempt, 'snapshot')}) is gone.`,
    );
    return;
  }
  let counts: string[];
  try {
    counts = await countOnlyInTarget(credentials, database, snapshotPath);
  } catch (error) {
    out.warn(
      `Could not count what exists only in PostgreSQL: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  out.info(
    `Only in PostgreSQL (database ${database}): ${counts.join(', ')}. ` +
      'They stay there; Archon will not see them on SQLite.',
  );
}

async function countOnlyInTarget(credentials: Credentials, database: string, snapshotPath: string): Promise<string[]> {
  const snapshot = openSnapshot(snapshotPath);
  const sql = connect(innerLogin(credentials), database);
  try {
    const counts: string[] = [];
    for (const [table, label] of COUNTED_TABLES) {
      const exists = snapshot.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      const known = new Set(
        exists
          ? (snapshot.query(`SELECT lower(id) AS id FROM ${quoteIdent(table)}`).all() as { id: string }[]).map((r) => r.id)
          : [],
      );
      const rows: { id: string }[] = await sql.unsafe(`SELECT id::text AS id FROM ${quoteIdent(table)}`);
      const only = rows.filter((row) => !known.has(row.id.toLowerCase())).length;
      counts.push(`${String(only)} ${label}`);
    }
    return counts;
  } finally {
    snapshot.close();
    await sql.close();
  }
}
