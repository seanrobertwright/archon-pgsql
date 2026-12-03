/**
 * The content checksums of Verification: for every copied table, a digest over its rows in
 * primary-key order, computed from the canonical text of the conversion module on both the
 * Snapshot and the Target. Any difference fails Verification. For a table that differs, the rows
 * that differ are found and a few of them are kept as a sample for the Verification report.
 */
import type { Database } from 'bun:sqlite';
import type { SQL } from 'bun';
import { canonicalFromPg, canonicalFromSqlite } from './convert';
import type { TablePlan } from './plan';
import { quoteIdent, sourceRows } from './source';

/** Rows fetched from the Target per round trip. */
const FETCH_ROWS = 1000;
/** Differing rows kept per table for the Verification report. */
export const SAMPLE_ROWS = 5;
/** Longest value shown in a sample; longer ones are cut. */
const SAMPLE_VALUE_CHARS = 200;

/** A row as canonical text, one entry per copied column, null for NULL. */
type CanonicalRow = (string | null)[];

export interface TableChecksum {
  table: string;
  source: string;
  target: string;
}

/** One column of a row present on both sides, whose values differ. */
export interface SampleValue {
  column: string;
  source: string | null;
  target: string | null;
}

export interface SampleRow {
  /** The key columns' values, which identify the row. */
  key: { column: string; value: string | null }[];
  /** Which side holds the row. */
  presence: 'both' | 'source only' | 'target only';
  /** The non-key columns whose values differ, when both sides hold the row. */
  differing: SampleValue[];
}

export interface ChecksumFailure {
  table: string;
  onlyInSource: number;
  onlyInTarget: number;
  /** Rows present on both sides whose values differ. */
  changed: number;
  /** The columns that differ in the sampled rows. */
  columns: string[];
  samples: SampleRow[];
}

export interface ChecksumResult {
  checksums: TableChecksum[];
  failures: ChecksumFailure[];
}

/** Column names and tables whose values are never written to a report, whatever they hold. */
const SENSITIVE_COLUMN = /token|password|secret|cred|encrypted|api_?key|private|p256dh|^auth$|^value$/i;
const SENSITIVE_TABLE = /env_vars|_auth_|github_tokens|provider_keys|web_push/i;

/** True when a value of `table.column` may be a credential and must not appear in a report. */
export function isSensitive(table: string, column: string): boolean {
  return SENSITIVE_TABLE.test(table) || SENSITIVE_COLUMN.test(column);
}

function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

interface Entry {
  key: string;
  hash: string;
}

function keyIndexes(plan: TablePlan): number[] {
  return plan.key.map((name) => {
    const index = plan.columns.findIndex((column) => column.name === name);
    if (index < 0) throw new Error(`${plan.table}: key column ${name} is not copied`);
    return index;
  });
}

function entryOf(row: CanonicalRow, keys: number[]): Entry {
  return { key: JSON.stringify(keys.map((i) => row[i] ?? null)), hash: sha256(JSON.stringify(row)) };
}

function compareEntries(a: Entry, b: Entry): number {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0;
}

/** The digest of a table: every row's key and hash, in key order. */
function digest(entries: Entry[]): string {
  const hasher = new Bun.CryptoHasher('sha256');
  for (const entry of entries) hasher.update(`${entry.key}\t${entry.hash}\n`);
  return hasher.digest('hex');
}

function visitSource(db: Database, plan: TablePlan, visit: (row: CanonicalRow) => void): void {
  const names = plan.columns.map((column) => column.name);
  for (const values of sourceRows(db, plan.table, names)) {
    visit(
      values.map((value, i) => {
        const column = plan.columns[i];
        if (!column) throw new Error('column index out of range');
        return canonicalFromSqlite(value, column.type);
      }),
    );
  }
}

/** Reads the Target table through a cursor, every column as `::text` with the time zone at UTC. */
async function visitTarget(sql: SQL, plan: TablePlan, visit: (row: CanonicalRow) => void): Promise<void> {
  const select = plan.columns.map((column) => `${quoteIdent(column.name)}::text`).join(', ');
  await sql.begin(async (tx) => {
    await tx`SET LOCAL TimeZone = 'UTC'`;
    await tx.unsafe(`DECLARE archon_pgsql_verify NO SCROLL CURSOR FOR SELECT ${select} FROM ${quoteIdent(plan.table)}`);
    for (;;) {
      const rows = (await tx.unsafe(`FETCH ${String(FETCH_ROWS)} FROM archon_pgsql_verify`).values()) as (string | null)[][];
      for (const values of rows) {
        visit(
          values.map((text, i) => {
            const column = plan.columns[i];
            if (!column) throw new Error('column index out of range');
            return canonicalFromPg(text, column.type);
          }),
        );
      }
      if (rows.length < FETCH_ROWS) break;
    }
  });
}

/** The keys whose rows differ, walking both sorted entry lists together. */
function differences(source: Entry[], target: Entry[]): { onlyInSource: string[]; onlyInTarget: string[]; changed: string[] } {
  const result = { onlyInSource: [] as string[], onlyInTarget: [] as string[], changed: [] as string[] };
  let i = 0;
  let j = 0;
  while (i < source.length || j < target.length) {
    const s = source[i];
    const t = target[j];
    if (s && t && s.key === t.key) {
      if (s.hash !== t.hash) result.changed.push(s.key);
      i++;
      j++;
    } else if (s && (!t || s.key < t.key)) {
      result.onlyInSource.push(s.key);
      i++;
    } else if (t) {
      result.onlyInTarget.push(t.key);
      j++;
    }
  }
  return result;
}

function shown(table: string, column: string, value: string | null): string | null {
  if (value === null) return value;
  if (isSensitive(table, column)) return `(hidden: ${String(value.length)} characters)`;
  return value.length > SAMPLE_VALUE_CHARS ? `${value.slice(0, SAMPLE_VALUE_CHARS)}...` : value;
}

function sampleRow(plan: TablePlan, keys: number[], source: CanonicalRow | undefined, target: CanonicalRow | undefined): SampleRow {
  const either = source ?? target ?? [];
  const key = keys.map((i) => {
    const column = plan.columns[i]?.name ?? '';
    return { column, value: shown(plan.table, column, either[i] ?? null) };
  });
  const presence = source && target ? 'both' : source ? 'source only' : 'target only';
  const differing: SampleValue[] = [];
  if (source && target) {
    const keySet = new Set(keys);
    plan.columns.forEach((column, i) => {
      const before = source[i] ?? null;
      const after = target[i] ?? null;
      if (keySet.has(i) || before === after) return;
      differing.push({ column: column.name, source: shown(plan.table, column.name, before), target: shown(plan.table, column.name, after) });
    });
  }
  return { key, presence, differing };
}

/**
 * Computes and compares the checksum of every table in `plans`. Reads each table twice on both
 * sides when its checksums differ: once for the digest, once for the sample.
 */
export async function compareChecksums(db: Database, sql: SQL, plans: TablePlan[]): Promise<ChecksumResult> {
  const checksums: TableChecksum[] = [];
  const failures: ChecksumFailure[] = [];
  for (const plan of plans) {
    const keys = keyIndexes(plan);
    const sourceEntries: Entry[] = [];
    const targetEntries: Entry[] = [];
    visitSource(db, plan, (row) => sourceEntries.push(entryOf(row, keys)));
    await visitTarget(sql, plan, (row) => targetEntries.push(entryOf(row, keys)));
    sourceEntries.sort(compareEntries);
    targetEntries.sort(compareEntries);
    const checksum = { table: plan.table, source: digest(sourceEntries), target: digest(targetEntries) };
    checksums.push(checksum);
    if (checksum.source === checksum.target) continue;

    const diff = differences(sourceEntries, targetEntries);
    const wanted = new Set([...diff.changed, ...diff.onlyInSource, ...diff.onlyInTarget].slice(0, SAMPLE_ROWS));
    const sourceSample = new Map<string, CanonicalRow>();
    const targetSample = new Map<string, CanonicalRow>();
    visitSource(db, plan, (row) => {
      const { key } = entryOf(row, keys);
      if (wanted.has(key)) sourceSample.set(key, row);
    });
    await visitTarget(sql, plan, (row) => {
      const { key } = entryOf(row, keys);
      if (wanted.has(key)) targetSample.set(key, row);
    });
    const samples = [...wanted].map((key) => sampleRow(plan, keys, sourceSample.get(key), targetSample.get(key)));
    const columns = [...new Set(samples.flatMap((sample) => sample.differing.map((value) => value.column)))].sort();
    failures.push({
      table: plan.table,
      onlyInSource: diff.onlyInSource.length,
      onlyInTarget: diff.onlyInTarget.length,
      changed: diff.changed.length,
      columns,
      samples,
    });
  }
  return { checksums, failures };
}
