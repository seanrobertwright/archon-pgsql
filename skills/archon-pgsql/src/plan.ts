/**
 * Matches the Snapshot's live schema against the Target's live schema (ADR-0002): which columns
 * are copied, and every Schema mismatch.
 */
import { pgTypeOf, type PgType } from './convert';
import type { SourceTable } from './source';

export interface TargetColumn {
  name: string;
  /** `information_schema.columns.data_type`. */
  dataType: string;
  nullable: boolean;
  /** A default, identity or generated value fills the column when the copy leaves it out. */
  hasDefault: boolean;
}

export interface TargetTable {
  name: string;
  columns: TargetColumn[];
  /** The primary key's columns in key order; empty when the table has none. */
  primaryKey: string[];
}

export interface CopyColumn {
  name: string;
  type: PgType;
}

export interface TablePlan {
  /** The table's name on both sides. */
  table: string;
  columns: CopyColumn[];
  /**
   * The columns that order the rows for the checksums: the Target's primary key when every one of
   * its columns is copied, otherwise every copied column.
   */
  key: string[];
  sourceRows: number;
}

export interface Mismatch {
  table: string;
  /** Undefined when the whole table has no counterpart. */
  column: string | undefined;
  problem: string;
  /** Rows in the Source table. */
  rows: number;
}

/** A SQLite-only column the skill leaves out knowingly, because it holds nothing Archon uses. */
export interface KnownDrift {
  table: string;
  column: string;
  reason: string;
}

/**
 * The reviewed list of SQLite columns that Archon's PostgreSQL schema lacks and that hold nothing
 * Archon reads. Each is left out of the copy only when the Target has no such column, and every
 * one left out is reported. Any other column with no Target counterpart is a Schema mismatch.
 */
export const KNOWN_DRIFT: readonly KnownDrift[] = [
  {
    table: 'remote_agent_isolation_environments',
    column: 'updated_at',
    reason:
      "SQLite-only since Archon's first SQLite schema (default datetime('now')); no Archon code reads or writes it, " +
      'and the PostgreSQL schema never had it',
  },
];

export interface SkippedColumn extends KnownDrift {
  /** Rows in the Source table. */
  rows: number;
}

export interface CopyPlan {
  tables: TablePlan[];
  mismatches: Mismatch[];
  /** Known-drift columns left out of the copy. */
  skipped: SkippedColumn[];
}

/**
 * Plans the copy of every Source table into the Target table of the same name. A Source table or
 * column with no Target counterpart (other than a listed known-drift column), a required Target
 * column the Source cannot fill, and a Target column type the skill cannot convert to are Schema mismatches. Target tables with no Source
 * counterpart are left as Archon created them.
 */
export function planCopy(source: SourceTable[], target: TargetTable[], knownDrift: readonly KnownDrift[] = KNOWN_DRIFT): CopyPlan {
  const targets = new Map(target.map((table) => [table.name, table]));
  const tables: TablePlan[] = [];
  const mismatches: Mismatch[] = [];
  const skipped: SkippedColumn[] = [];
  for (const table of source) {
    const into = targets.get(table.name);
    if (!into) {
      mismatches.push({ table: table.name, column: undefined, problem: 'no PostgreSQL table of this name', rows: table.rows });
      continue;
    }
    const targetColumns = new Map(into.columns.map((column) => [column.name, column]));
    const sourceNames = new Set(table.columns.map((column) => column.name));
    const columns: CopyColumn[] = [];
    for (const { name } of table.columns) {
      const column = targetColumns.get(name);
      if (!column) {
        const drift = knownDrift.find((d) => d.table === table.name && d.column === name);
        if (drift) {
          skipped.push({ ...drift, rows: table.rows });
          continue;
        }
        mismatches.push({ table: table.name, column: name, problem: 'no PostgreSQL column of this name', rows: table.rows });
        continue;
      }
      const type = pgTypeOf(column.dataType);
      if (!type) {
        mismatches.push({
          table: table.name,
          column: name,
          problem: `PostgreSQL type "${column.dataType}" is not one the skill converts to`,
          rows: table.rows,
        });
        continue;
      }
      columns.push({ name, type });
    }
    for (const column of into.columns) {
      if (!sourceNames.has(column.name) && !column.nullable && !column.hasDefault) {
        mismatches.push({
          table: table.name,
          column: column.name,
          problem: 'required PostgreSQL column (NOT NULL, no default) that SQLite has no column for',
          rows: table.rows,
        });
      }
    }
    const copied = new Set(columns.map((column) => column.name));
    const key =
      into.primaryKey.length > 0 && into.primaryKey.every((name) => copied.has(name))
        ? into.primaryKey
        : columns.map((column) => column.name);
    tables.push({ table: table.name, columns, key, sourceRows: table.rows });
  }
  return { tables, mismatches, skipped };
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export interface MismatchContext {
  archonVersion: string;
  archonCommit: string;
  snapshot: string;
  createdAt: string;
}

/** The Mismatch report, as markdown. */
export function renderMismatchReport(mismatches: Mismatch[], context: MismatchContext): string {
  const lines = [
    '# Mismatch report',
    '',
    `- Archon version: ${context.archonVersion === '' ? 'unknown' : context.archonVersion}`,
    `- Archon commit: ${context.archonCommit === '' ? 'unknown' : context.archonCommit}`,
    `- Snapshot: ${context.snapshot}`,
    `- Written: ${context.createdAt}`,
    '',
    'The SQLite schema and the PostgreSQL schema this Archon version builds do not match, so no ' +
      'data was copied. Each row below is one Schema mismatch.',
    '',
    '| Table | Column | Problem | Rows in SQLite |',
    '| --- | --- | --- | --- |',
    ...mismatches.map(
      (m) => `| ${cell(m.table)} | ${m.column === undefined ? '(whole table)' : cell(m.column)} | ${cell(m.problem)} | ${String(m.rows)} |`,
    ),
    '',
  ];
  return lines.join('\n');
}
