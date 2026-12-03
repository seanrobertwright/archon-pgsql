/**
 * The PostgreSQL side: the skill's own databases, the Target's live schema, the load and the
 * sequence reset. The skill writes no DDL here beyond CREATE and DROP DATABASE (ADR-0002).
 */
import type { Database } from 'bun:sqlite';
import { SQL } from 'bun';
import { ConversionError, copyField, toPg } from './convert';
import type { TablePlan, TargetTable } from './plan';
import { quoteIdent, sourceRows } from './source';

const CONNECT_TIMEOUT_S = 10;
/** Rows are sent to COPY in chunks of about this many characters. */
const COPY_CHUNK_CHARS = 1 << 20;

/** Archon's event-order column, its archive, and the event-sequence high-water row. */
const EVENTS_TABLE = 'remote_agent_workflow_events';
const EVENTS_ORDER_COLUMN = 'event_order';
const EVENT_ARCHIVE_TABLE = 'remote_agent_workflow_event_archive';
const EVENT_SEQUENCE_TABLE = 'remote_agent_workflow_event_sequence';

export interface PgLogin {
  host: string;
  port: number;
  user: string;
  password: string;
}

/** A PostgreSQL URL for `database`. Holds the password: never print or log it. */
export function databaseUrl(login: PgLogin, database: string): string {
  return (
    `postgresql://${encodeURIComponent(login.user)}:${encodeURIComponent(login.password)}` +
    `@${login.host}:${String(login.port)}/${encodeURIComponent(database)}`
  );
}

export function connect(login: PgLogin, database: string): SQL {
  return new SQL({ url: databaseUrl(login, database), max: 1, connectionTimeout: CONNECT_TIMEOUT_S });
}

export async function databaseExists(admin: SQL, name: string): Promise<boolean> {
  const rows: unknown[] = await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`;
  return rows.length > 0;
}

export async function createDatabase(admin: SQL, name: string): Promise<void> {
  await admin.unsafe(`CREATE DATABASE ${quoteIdent(name)}`);
}

export async function dropDatabase(admin: SQL, name: string): Promise<void> {
  await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
}

/** Every base table in the `public` schema, with its columns and primary key. */
export async function readTargetSchema(sql: SQL): Promise<TargetTable[]> {
  const rows: {
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
    is_identity: string;
    is_generated: string;
  }[] = await sql`
    SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default, c.is_identity, c.is_generated
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`;
  const tables = new Map<string, TargetTable>();
  for (const row of rows) {
    let table = tables.get(row.table_name);
    if (!table) {
      table = { name: row.table_name, columns: [], primaryKey: [] };
      tables.set(row.table_name, table);
    }
    table.columns.push({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === 'YES',
      hasDefault: row.column_default !== null || row.is_identity === 'YES' || row.is_generated === 'ALWAYS',
    });
  }
  const keys: { table_name: string; column_name: string }[] = await sql`
    SELECT t.relname AS table_name, a.attname AS column_name
      FROM pg_index i
      JOIN pg_class t ON t.oid = i.indrelid
      CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
     WHERE i.indisprimary AND t.relnamespace = 'public'::regnamespace
     ORDER BY t.relname, k.ord`;
  for (const key of keys) tables.get(key.table_name)?.primaryKey.push(key.column_name);
  return [...tables.values()];
}

export class LoadError extends Error {}

/**
 * Replaces the rows of one Target table with the Source table's, in one transaction with triggers
 * and foreign-key checks off (`session_replication_role = replica`). Returns the rows sent.
 *
 * Bun's PostgreSQL client supports `COPY ... FROM STDIN` (`Query.writable()`), so the rows are
 * streamed with COPY in text format rather than sent as batched multi-row INSERTs.
 */
export async function loadTable(sql: SQL, db: Database, plan: TablePlan): Promise<number> {
  const names = plan.columns.map((column) => column.name);
  const columnList = names.map(quoteIdent).join(', ');
  let sent = 0;
  await sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    // Archon seeds a few rows when it builds the schema; the Source's rows replace them.
    await tx.unsafe(`DELETE FROM ${quoteIdent(plan.table)}`);
    if (names.length === 0) return;
    const writer = tx.unsafe(`COPY ${quoteIdent(plan.table)} (${columnList}) FROM STDIN`).writable().getWriter();
    try {
      let chunk = '';
      for (const values of sourceRows(db, plan.table, names)) {
        const fields = values.map((value, i) => {
          const column = plan.columns[i];
          if (!column) throw new Error('column index out of range');
          try {
            return copyField(toPg(value, column.type));
          } catch (error) {
            if (error instanceof ConversionError) {
              throw new LoadError(`${plan.table}.${column.name}, row ${String(sent + 1)}: ${error.message}`);
            }
            throw error;
          }
        });
        chunk += `${fields.join('\t')}\n`;
        sent++;
        if (chunk.length >= COPY_CHUNK_CHARS) {
          await writer.write(chunk);
          chunk = '';
        }
      }
      if (chunk !== '') await writer.write(chunk);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
  });
  return sent;
}

async function tableExists(sql: SQL, table: string): Promise<boolean> {
  const rows: { exists: boolean }[] = await sql`SELECT to_regclass(${`public.${quoteIdent(table)}`}) IS NOT NULL AS exists`;
  return rows[0]?.exists === true;
}

async function maxOf(sql: SQL, table: string, column: string): Promise<bigint> {
  const rows: { m: string | null }[] = await sql.unsafe(
    `SELECT max(${quoteIdent(column)})::text AS m FROM ${quoteIdent(table)}`,
  );
  const max = rows[0]?.m;
  return max === null || max === undefined ? 0n : BigInt(max);
}

/**
 * Sets every sequence owned by a column to that column's copied maximum. The event-order
 * sequence also covers the event archive and the copied event-sequence high-water row, and that
 * row is raised to match, so new events continue after the copied ones.
 */
export async function resetSequences(sql: SQL): Promise<void> {
  const owned: { seq: string; tbl: string; col: string }[] = await sql`
    SELECT s.relname AS seq, t.relname AS tbl, a.attname AS col
      FROM pg_class s
      JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.deptype IN ('a', 'i')
      JOIN pg_class t ON t.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
     WHERE s.relkind = 'S' AND t.relnamespace = 'public'::regnamespace`;
  await sql.begin(async (tx) => {
    for (const { seq, tbl, col } of owned) {
      let high = await maxOf(tx, tbl, col);
      if (tbl === EVENTS_TABLE && col === EVENTS_ORDER_COLUMN) {
        if (await tableExists(tx, EVENT_ARCHIVE_TABLE)) high = max(high, await maxOf(tx, EVENT_ARCHIVE_TABLE, col));
        if (await tableExists(tx, EVENT_SEQUENCE_TABLE)) {
          high = max(high, await maxOf(tx, EVENT_SEQUENCE_TABLE, 'value'));
          await tx.unsafe(
            `INSERT INTO ${quoteIdent(EVENT_SEQUENCE_TABLE)} (id, value) VALUES (1, $1)
               ON CONFLICT (id) DO UPDATE SET value = GREATEST(${quoteIdent(EVENT_SEQUENCE_TABLE)}.value, EXCLUDED.value)`,
            [high.toString()],
          );
        }
      }
      const qualified = `public.${quoteIdent(seq)}`;
      if (high > 0n) await tx`SELECT setval(${qualified}::regclass, ${high.toString()}::bigint, true)`;
      else await tx`SELECT setval(${qualified}::regclass, 1, false)`;
    }
  });
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export async function countTargetRows(sql: SQL, table: string): Promise<number> {
  const rows: { n: string }[] = await sql.unsafe(`SELECT count(*)::text AS n FROM ${quoteIdent(table)}`);
  return Number(rows[0]?.n ?? 0);
}

/** True when Archon has applied its schema to this database (it records its schema version). */
export async function archonBuiltSchema(sql: SQL): Promise<boolean> {
  return tableExists(sql, 'remote_agent_schema_version');
}
