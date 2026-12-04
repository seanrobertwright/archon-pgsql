import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SideSummary } from './summary';

/** The login the skill created in its PostgreSQL container. Never printed or logged. */
export interface Credentials {
  user: string;
  password: string;
}

/** The last Rehearsal that passed, and the code and Archon it passed with. */
export interface PassedRehearsal {
  folder: string;
  attempt: number;
  passedAt: string;
  skillVersion: string;
  archonVersion: string;
  archonCommit: string;
}

/** The Target database: the database in the skill's container that a Switch points Archon at. */
export interface TargetRecord {
  database: string;
  /** The attempt folder, under `attempts`, whose Snapshot the Target was copied from. */
  attempt: string;
}

/**
 * The line that assigned `DATABASE_URL` in the Archon home's env file before the first Switch,
 * which Revert restores: its exact text, or null when there was none. `fileExisted` is false when
 * there was no env file at all.
 */
export interface OriginalDatabaseUrl {
  line: string | null;
  fileExisted: boolean;
}

/**
 * Both sides as they were at the last Migration, Switch or Revert, for the Target `database`. A
 * side is null when it could not be read then (no SQLite file, or the container was down).
 */
export interface SyncRecord {
  event: 'migration' | 'switch' | 'revert';
  at: string;
  database: string;
  sqlite: SideSummary | null;
  postgresql: SideSummary | null;
}

/** What the skill records about its container, the Target, and the last passed Rehearsal. */
export interface SkillState {
  container: string;
  volume: string;
  image: string;
  port: number;
  lastPassedRehearsal?: PassedRehearsal;
  target?: TargetRecord;
  /** Targets a later Migration replaced, oldest first. The skill never drops them (ADR-0004). */
  retiredTargets?: TargetRecord[];
  originalDatabaseUrl?: OriginalDatabaseUrl;
  sync?: SyncRecord;
}

export interface StatePaths {
  dir: string;
  credentials: string;
  state: string;
}

/** The skill's state folder under the Archon home, and the files in it. */
export function statePaths(archonHome: string): StatePaths {
  const dir = join(archonHome, 'archon-pgsql');
  return { dir, credentials: join(dir, 'credentials.json'), state: join(dir, 'state.json') };
}

async function readJson(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new Error(`${path} is not valid JSON. Fix or move it aside, then run preflight again.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored credentials, or null when none were written yet. Throws on a malformed file. */
export async function readCredentials(paths: StatePaths): Promise<Credentials | null> {
  const raw = await readJson(paths.credentials);
  if (raw === undefined) return null;
  if (!isRecord(raw) || typeof raw.user !== 'string' || typeof raw.password !== 'string' || raw.password === '') {
    throw new Error(`${paths.credentials} does not hold a user and a password.`);
  }
  return { user: raw.user, password: raw.password };
}

/** The recorded state, or null when none was written yet. Throws on a malformed file. */
export async function readState(paths: StatePaths): Promise<SkillState | null> {
  const raw = await readJson(paths.state);
  if (raw === undefined) return null;
  if (
    !isRecord(raw) ||
    typeof raw.container !== 'string' ||
    typeof raw.volume !== 'string' ||
    typeof raw.image !== 'string' ||
    typeof raw.port !== 'number' ||
    !Number.isInteger(raw.port)
  ) {
    throw new Error(`${paths.state} is not a state file this skill wrote.`);
  }
  const state: SkillState = { container: raw.container, volume: raw.volume, image: raw.image, port: raw.port };
  if (raw.lastPassedRehearsal !== undefined) {
    const passed = parsePassedRehearsal(raw.lastPassedRehearsal);
    if (!passed) throw new Error(`${paths.state} has a lastPassedRehearsal this skill did not write.`);
    state.lastPassedRehearsal = passed;
  }
  if (raw.target !== undefined) {
    const target = parseTarget(raw.target);
    if (!target) throw new Error(`${paths.state} has a target this skill did not write.`);
    state.target = target;
  }
  if (raw.retiredTargets !== undefined) {
    const retired = Array.isArray(raw.retiredTargets) ? raw.retiredTargets.map(parseTarget) : [undefined];
    if (retired.some((t) => t === undefined)) throw new Error(`${paths.state} has retiredTargets this skill did not write.`);
    state.retiredTargets = retired as TargetRecord[];
  }
  if (raw.originalDatabaseUrl !== undefined) {
    const original = raw.originalDatabaseUrl;
    if (
      !isRecord(original) ||
      (original.line !== null && typeof original.line !== 'string') ||
      typeof original.fileExisted !== 'boolean'
    ) {
      throw new Error(`${paths.state} has an originalDatabaseUrl this skill did not write.`);
    }
    state.originalDatabaseUrl = { line: original.line, fileExisted: original.fileExisted };
  }
  if (raw.sync !== undefined) {
    const sync = parseSync(raw.sync);
    if (!sync) throw new Error(`${paths.state} has a sync record this skill did not write.`);
    state.sync = sync;
  }
  return state;
}

function isCountMap(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0);
}

function parseSummary(raw: unknown): SideSummary | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || !isCountMap(raw.tables) || !isRecord(raw.latest)) return undefined;
  const { maxEventOrder } = raw;
  if (maxEventOrder !== null && (typeof maxEventOrder !== 'string' || !/^-?\d+$/.test(maxEventOrder))) return undefined;
  const latest = raw.latest;
  if (!Object.values(latest).every((v) => typeof v === 'string')) return undefined;
  return { tables: raw.tables, maxEventOrder, latest: latest as Record<string, string> };
}

function parseSync(raw: unknown): SyncRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const { event, at, database } = raw;
  if ((event !== 'migration' && event !== 'switch' && event !== 'revert') || typeof at !== 'string' || typeof database !== 'string') {
    return undefined;
  }
  const sqlite = parseSummary(raw.sqlite);
  const postgresql = parseSummary(raw.postgresql);
  if (sqlite === undefined || postgresql === undefined) return undefined;
  return { event, at, database, sqlite, postgresql };
}

function parseTarget(raw: unknown): TargetRecord | undefined {
  if (!isRecord(raw) || typeof raw.database !== 'string' || raw.database === '' || typeof raw.attempt !== 'string') {
    return undefined;
  }
  return { database: raw.database, attempt: raw.attempt };
}

function parsePassedRehearsal(raw: unknown): PassedRehearsal | undefined {
  if (!isRecord(raw)) return undefined;
  const { folder, attempt, passedAt, skillVersion, archonVersion, archonCommit } = raw;
  if (
    typeof folder !== 'string' ||
    typeof attempt !== 'number' ||
    !Number.isInteger(attempt) ||
    typeof passedAt !== 'string' ||
    typeof skillVersion !== 'string' ||
    typeof archonVersion !== 'string' ||
    typeof archonCommit !== 'string'
  ) {
    return undefined;
  }
  return { folder, attempt, passedAt, skillVersion, archonVersion, archonCommit };
}

/**
 * Writes `data` to `path` through a uniquely named temporary file in the same folder, created with
 * mode 0600, then renames it into place. The folder is created with mode 0700 if missing.
 */
async function writePrivate(dir: string, path: string, data: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${crypto.randomUUID()}.tmp`);
  await Bun.write(temp, data, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, path);
}

/**
 * Creates the credentials file, mode 0600, holding `credentials`, unless one already exists. The
 * file is opened with O_EXCL, so of two runs racing here exactly one writes it. Returns the
 * credentials the file holds afterwards, which are the other run's when that run won.
 */
export async function createCredentials(paths: StatePaths, credentials: Credentials): Promise<Credentials> {
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(paths.credentials, `${JSON.stringify(credentials, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = await readCredentials(paths);
    if (!existing) throw new Error(`${paths.credentials} vanished while it was being read.`, { cause: error });
    return existing;
  }
  await chmod(paths.credentials, 0o600);
  return credentials;
}

export async function writeState(paths: StatePaths, state: SkillState): Promise<void> {
  await writePrivate(paths.dir, paths.state, `${JSON.stringify(state, null, 2)}\n`);
}

/** A new login with a random 32-byte password, hex-encoded. */
export function newCredentials(): Credentials {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return { user: 'archon', password: Buffer.from(bytes).toString('hex') };
}
