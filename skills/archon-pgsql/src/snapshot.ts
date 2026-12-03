/**
 * Takes a Snapshot of the live SQLite database without opening it (ADR-0004).
 *
 * The live `archon.db` and `archon.db-wal` are read as plain bytes into the attempt folder. Only
 * the copy is ever opened as a database. SQLite's file locks and the `-shm` memory map are not
 * shared between the host and this container on Docker Desktop, so opening the live file here
 * would be neither safe nor read-only.
 *
 * Archon may write while the copy runs. In WAL mode the database file changes only when a
 * checkpoint runs, and the WAL changes by appending frames, or by restarting from its start with
 * a new salt in its header. A copy is accepted when the database file's size and modification
 * time and the WAL's header are the same after the copy as before it. A torn final frame in the
 * WAL copy fails its checksum, and SQLite discards it when it opens the copy. The `-shm` file is
 * not copied, so SQLite rebuilds the WAL index from the copied WAL.
 */
import { Database } from 'bun:sqlite';
import { copyFile, mkdir, open, stat } from 'node:fs/promises';
import { join } from 'node:path';

const WAL_HEADER_BYTES = 32;
const MAX_COPIES = 5;

export interface SnapshotResult {
  /** The Snapshot file, a single self-contained SQLite database. */
  path: string;
  /** How many times the files were copied before a stable copy was made. */
  copies: number;
}

interface FileMark {
  size: bigint;
  mtimeNs: bigint;
  header: string;
}

async function mark(path: string, headerBytes: number): Promise<FileMark | null> {
  let info;
  try {
    info = await stat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let header = '';
  if (headerBytes > 0) {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(headerBytes);
      const { bytesRead } = await handle.read(buffer, 0, headerBytes, 0);
      header = buffer.subarray(0, bytesRead).toString('hex');
    } finally {
      await handle.close();
    }
  }
  return { size: info.size, mtimeNs: info.mtimeNs, header };
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

function same(a: FileMark | null, b: FileMark | null, compareSize: boolean): boolean {
  if (a === null || b === null) return a === b;
  if (a.header !== b.header) return false;
  return !compareSize || (a.size === b.size && a.mtimeNs === b.mtimeNs);
}

/**
 * Copies `liveDb` (and its WAL, if any) into `dir`, then opens only the copy, checkpoints it into
 * a single file and checks its integrity. Throws when no stable copy could be made or the copy is
 * damaged; the live files are only ever read.
 */
export async function takeSnapshot(liveDb: string, dir: string): Promise<SnapshotResult> {
  const liveWal = `${liveDb}-wal`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const copyDb = join(dir, 'archon.db');
  const copyWal = `${copyDb}-wal`;

  for (let copies = 1; copies <= MAX_COPIES; copies++) {
    const dbBefore = await mark(liveDb, 0);
    if (dbBefore === null) throw new Error(`${liveDb} does not exist.`);
    const walBefore = await mark(liveWal, WAL_HEADER_BYTES);
    await copyFile(liveDb, copyDb);
    // When Archon's last connection closes, SQLite checkpoints and deletes the WAL; the marks
    // taken next then differ, and the copy is retried.
    if (walBefore !== null) await copyFile(liveWal, copyWal).catch(ignoreMissing);
    const dbAfter = await mark(liveDb, 0);
    const walAfter = await mark(liveWal, WAL_HEADER_BYTES);
    // The WAL may grow during the copy; only a restart (new header) or a checkpoint into the
    // database file (new size or time) makes the copy inconsistent.
    if (same(dbBefore, dbAfter, true) && same(walBefore, walAfter, false)) {
      finishCopy(copyDb);
      return { path: copyDb, copies };
    }
    await Bun.file(copyWal).delete().catch(() => undefined);
  }
  throw new Error(
    `Archon checkpointed its database during each of ${String(MAX_COPIES)} copies, so no consistent Snapshot ` +
      'could be taken. Try again when Archon is less busy.',
  );
}

/** Folds the copied WAL into the copied database and checks the result. */
function finishCopy(path: string): void {
  const db = new Database(path);
  try {
    db.run('PRAGMA journal_mode = DELETE');
    const rows = db.query('PRAGMA integrity_check').values();
    const problems = rows.map((row) => String(row[0])).filter((line) => line !== 'ok');
    if (problems.length > 0) {
      throw new Error(`The Snapshot failed SQLite's integrity check: ${problems.slice(0, 5).join('; ')}`);
    }
  } finally {
    db.close();
  }
}
