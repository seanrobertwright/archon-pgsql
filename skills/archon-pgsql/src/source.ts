/** Reads the Snapshot: its live schema, row counts and rows. Never used on the live file. */
import { Database } from 'bun:sqlite';
import type { SqliteValue } from './convert';

export interface SourceColumn {
  name: string;
}

export interface SourceTable {
  name: string;
  columns: SourceColumn[];
  rows: number;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function openSnapshot(path: string): Database {
  return new Database(path, { readonly: true, safeIntegers: true });
}

/** Every user table in the Snapshot (SQLite's own `sqlite_*` tables excluded), by name. */
export function readSourceSchema(db: Database): SourceTable[] {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => {
    const columns = db.query('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name) as { name: string }[];
    return { name, columns: columns.map((c) => ({ name: c.name })), rows: countSourceRows(db, name) };
  });
}

/** The rows of `table`, as arrays of the named columns' values, read one at a time. */
export function* sourceRows(db: Database, table: string, columns: string[]): Generator<SqliteValue[]> {
  const statement = db.query(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`);
  for (const row of statement.iterate() as IterableIterator<Record<string, SqliteValue>>) {
    yield columns.map((column) => row[column] ?? null);
  }
}

export function countSourceRows(db: Database, table: string): number {
  const count = db.query(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).get() as { n: bigint };
  return Number(count.n);
}
