/**
 * A summary of one side's data, recorded at every Migration, Switch and Revert so that the next
 * Switch can tell whether either side has gained data since (Diverged): per-table row counts, the
 * highest workflow event order, and each table's latest timestamp. Each side is only ever compared
 * with its own earlier summary, so the two backends' formats never meet.
 */
import type { Database } from 'bun:sqlite';
import type { SQL } from 'bun';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { takeSnapshot } from './snapshot';
import { openSnapshot, quoteIdent } from './source';
import { compareUtc, formatUtcIso, parseUtcTimestamp } from './timestamps';

export interface SideSummary {
  /** Rows per table. */
  tables: Record<string, number>;
  /** The highest `event_order` in the workflow events and their archive, or null when there is none. */
  maxEventOrder: string | null;
  /** Per table, the latest value of any `*_at` column, as a UTC instant; tables with none are absent. */
  latest: Record<string, string>;
}

const EVENT_TABLES = ['remote_agent_workflow_events', 'remote_agent_workflow_event_archive'];
const EVENT_ORDER = 'event_order';
/** Archon rewrites this table whenever it starts; a change there is not data the user wrote. */
const IGNORED_TABLES = new Set(['remote_agent_schema_version']);
const TIMESTAMP_COLUMN = /_at$/;

function higher(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return BigInt(b) > BigInt(a) ? b : a;
}

function later(a: string | undefined, b: string): string {
  return a === undefined || compareUtc(b, a) > 0 ? b : a;
}

/** Summarizes a SQLite database: a Snapshot, never the live file. */
export function summarizeSqlite(db: Database): SideSummary {
  const summary: SideSummary = { tables: {}, maxEventOrder: null, latest: {} };
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const table = quoteIdent(name);
    const count = db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number | bigint };
    summary.tables[name] = Number(count.n);
    const columns = (db.query('SELECT name FROM pragma_table_info(?)').all(name) as { name: string }[]).map((c) => c.name);
    for (const column of columns.filter((c) => TIMESTAMP_COLUMN.test(c))) {
      // SQLite's julianday() orders every format Archon writes, with or without a zone; the value
      // itself is read through the skill's date helper.
      const row = db
        .query(`SELECT ${quoteIdent(column)} AS v FROM ${table} WHERE julianday(${quoteIdent(column)}) IS NOT NULL
                 ORDER BY julianday(${quoteIdent(column)}) DESC LIMIT 1`)
        .get() as { v: unknown } | null;
      const instant = typeof row?.v === 'string' ? parseUtcTimestamp(row.v) : undefined;
      if (instant) summary.latest[name] = later(summary.latest[name], formatUtcIso(instant));
    }
    if (EVENT_TABLES.includes(name) && columns.includes(EVENT_ORDER)) {
      const max = db.query(`SELECT CAST(max(${EVENT_ORDER}) AS TEXT) AS m FROM ${table}`).get() as { m: string | null };
      summary.maxEventOrder = higher(summary.maxEventOrder, max.m);
    }
  }
  return summary;
}

/**
 * Summarizes the live SQLite database through a Snapshot taken into a scratch folder under
 * `scratchRoot` and removed afterwards. The live files are only ever copied (ADR-0004).
 */
export async function summarizeLiveSqlite(liveDb: string, scratchRoot: string): Promise<SideSummary> {
  const dir = await mkdtemp(join(scratchRoot, 'summary-'));
  try {
    const snapshot = await takeSnapshot(liveDb, dir);
    const db = openSnapshot(snapshot.path);
    try {
      return summarizeSqlite(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Summarizes a PostgreSQL database's `public` tables. */
export async function summarizePg(sql: SQL): Promise<SideSummary> {
  const summary: SideSummary = { tables: {}, maxEventOrder: null, latest: {} };
  const columns: { table_name: string; column_name: string; data_type: string }[] = await sql`
    SELECT c.table_name, c.column_name, c.data_type
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`;
  const byTable = new Map<string, { name: string; type: string }[]>();
  for (const c of columns) byTable.set(c.table_name, [...(byTable.get(c.table_name) ?? []), { name: c.column_name, type: c.data_type }]);
  for (const [name, cols] of byTable) {
    const table = quoteIdent(name);
    const count: { n: string }[] = await sql.unsafe(`SELECT count(*)::text AS n FROM ${table}`);
    summary.tables[name] = Number(count[0]?.n ?? 0);
    for (const col of cols.filter((c) => TIMESTAMP_COLUMN.test(c.name) && c.type.startsWith('timestamp'))) {
      // A timestamp without time zone holds UTC wall-clock digits, as the skill writes them.
      const zone = col.type === 'timestamp with time zone' ? ` AT TIME ZONE 'UTC'` : '';
      const rows: { v: string | null }[] = await sql.unsafe(
        `SELECT to_char(max(${quoteIdent(col.name)})${zone}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ${table}`,
      );
      const instant = rows[0]?.v ? parseUtcTimestamp(rows[0].v) : undefined;
      if (instant) summary.latest[name] = later(summary.latest[name], formatUtcIso(instant));
    }
    if (EVENT_TABLES.includes(name) && cols.some((c) => c.name === EVENT_ORDER)) {
      const rows: { m: string | null }[] = await sql.unsafe(`SELECT max(${EVENT_ORDER})::text AS m FROM ${table}`);
      summary.maxEventOrder = higher(summary.maxEventOrder, rows[0]?.m ?? null);
    }
  }
  return summary;
}

/**
 * What one side gained since `before`, as short descriptions; empty when nothing changed. Archon's
 * own schema-version table is left out.
 */
export function changesSince(before: SideSummary, now: SideSummary): string[] {
  const changes: string[] = [];
  const tables = [...new Set([...Object.keys(before.tables), ...Object.keys(now.tables)])].filter((t) => !IGNORED_TABLES.has(t)).sort();
  for (const table of tables) {
    const delta = (now.tables[table] ?? 0) - (before.tables[table] ?? 0);
    const was = before.latest[table];
    const is = now.latest[table];
    if (delta !== 0) changes.push(`${table} ${delta > 0 ? '+' : ''}${String(delta)} row(s)`);
    else if (is !== undefined && (was === undefined || compareUtc(is, was) > 0)) changes.push(`${table} rows updated`);
  }
  if (now.maxEventOrder !== null && (before.maxEventOrder === null || BigInt(now.maxEventOrder) > BigInt(before.maxEventOrder))) {
    changes.push(`workflow events up to order ${now.maxEventOrder} (was ${before.maxEventOrder ?? 'none'})`);
  }
  return changes;
}
