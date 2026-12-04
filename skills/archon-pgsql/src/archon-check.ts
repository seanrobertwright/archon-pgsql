/**
 * The Archon-level part of a Migration's Verification: what the installed Archon itself reports
 * from a copy of the Snapshot and from the Target. The host runs `archon workflow runs --all
 * --json` and `archon doctor` on each side; these pure functions compare the outputs. Details
 * name runs, fields and checks, never stored values.
 */
import { asUuid } from './convert';
import { formatUtcIso, parseUtcTimestamp } from './timestamps';

const SHOWN_IDS = 5;
const DATE_LIKE = /^\d{4}-\d{2}-\d{2}/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type Run = Record<string, Json> & { id: string };

interface RunList {
  runs: Run[];
  total?: Json;
  counts?: Json;
}

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The JSON document in `text`: the whole text, or, when Archon wrote log lines first, everything
 * from the first line that is a lone `{`. Undefined when there is none.
 */
function parseDocument(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const start = trimmed.search(/^\{\s*$/m);
  if (start > 0) candidates.push(trimmed.slice(start));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function parseRunList(text: string): RunList | undefined {
  const doc = parseDocument(text);
  if (!isObject(doc) || !Array.isArray(doc.runs)) return undefined;
  const runs = doc.runs;
  if (!runs.every((run) => isObject(run) && typeof run.id === 'string')) return undefined;
  return { runs: runs as Run[], total: doc.total, counts: doc.counts };
}

/**
 * One value as both backends should agree on it: timestamps as UTC instants, UUIDs lower case and
 * dashed (SQLite's default ids are 32 bare hex digits, which PostgreSQL prints dashed),
 * JSON text parsed, object keys sorted. SQLite stores timestamps and JSON as text where
 * PostgreSQL has typed columns, so Archon may print the same value differently from each.
 */
function normalize(value: Json): Json {
  if (typeof value === 'string') {
    if (DATE_LIKE.test(value)) {
      const instant = parseUtcTimestamp(value);
      if (instant) return formatUtcIso(instant);
    }
    const uuid = asUuid(value);
    if (uuid !== undefined) return uuid;
    const first = value.trimStart()[0];
    if (first === '{' || first === '[') {
      try {
        return normalize(JSON.parse(value) as Json);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (isObject(value)) {
    const out: Record<string, Json> = {};
    for (const key of Object.keys(value).sort()) out[key] = normalize(value[key] ?? null);
    return out;
  }
  return value;
}

function same(a: Json, b: Json): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function ids(list: string[]): string {
  const shown = list.slice(0, SHOWN_IDS).join(', ');
  return list.length > SHOWN_IDS ? `${shown}, …` : shown;
}

/**
 * Compares `archon workflow runs --all --json` from the Snapshot and from the Target. Returns null
 * when they agree, or what differs.
 */
export function compareRuns(sqliteText: string, pgText: string): string | null {
  const sqlite = parseRunList(sqliteText);
  const pg = parseRunList(pgText);
  const unreadable = [sqlite ? [] : ['SQLite'], pg ? [] : ['PostgreSQL']].flat();
  if (!sqlite || !pg) return `Archon printed no run list on ${unreadable.join(' and ')}`;

  const byId = (list: RunList): Map<string, Record<string, Json>> =>
    new Map(list.runs.map((run) => [asUuid(run.id) ?? run.id.toLowerCase(), run]));
  const left = byId(sqlite);
  const right = byId(pg);
  const onlySqlite = [...left.keys()].filter((id) => !right.has(id)).sort();
  const onlyPg = [...right.keys()].filter((id) => !left.has(id)).sort();
  const changed: string[] = [];
  const fields = new Set<string>();
  for (const [id, run] of left) {
    const other = right.get(id);
    if (!other) continue;
    let differs = false;
    for (const key of new Set([...Object.keys(run), ...Object.keys(other)])) {
      if (!same(run[key] ?? null, other[key] ?? null)) {
        fields.add(key);
        differs = true;
      }
    }
    if (differs) changed.push(id);
  }
  changed.sort();

  const parts: string[] = [];
  if (onlySqlite.length > 0) parts.push(`${String(onlySqlite.length)} run(s) only in SQLite (${ids(onlySqlite)})`);
  if (onlyPg.length > 0) parts.push(`${String(onlyPg.length)} run(s) only in PostgreSQL (${ids(onlyPg)})`);
  if (changed.length > 0) {
    parts.push(`${String(changed.length)} run(s) differ (fields: ${[...fields].sort().join(', ')}) (${ids(changed)})`);
  }
  if (!same(sqlite.counts ?? null, pg.counts ?? null) || !same(sqlite.total ?? null, pg.total ?? null)) {
    parts.push('counts differ');
  }
  return parts.length === 0 ? null : parts.join('; ');
}

/**
 * `archon doctor`'s checks: each line `<mark> <name>: <detail>`, as name to mark. Archon prints
 * several checks under one name (one per provider), so the second and later of a name are keyed
 * `<name> (<n>)`, in the order printed.
 */
function doctorChecks(text: string): Map<string, string> {
  const checks = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([^\p{L}\p{N}\s{}[\]"]{1,2})\s+([^:]{1,80}):/u.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const name = match[2].trim();
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    checks.set(n === 1 ? name : `${name} (${String(n)})`, match[1]);
  }
  return checks;
}

/**
 * Compares `archon doctor` from the Snapshot and from the Target: every check must have the same
 * result on both sides (the detail text may differ), the exit codes must match, and PostgreSQL's
 * Database check must pass. Returns null when they agree, or what differs.
 */
export function compareDoctor(sqliteText: string, sqliteExit: number, pgText: string, pgExit: number): string | null {
  const sqlite = doctorChecks(sqliteText);
  const pg = doctorChecks(pgText);
  const empty = [sqlite.size === 0 ? ['SQLite'] : [], pg.size === 0 ? ['PostgreSQL'] : []].flat();
  if (empty.length > 0) return `Archon doctor printed no checks on ${empty.join(' and ')}`;

  const parts: string[] = [];
  for (const name of [...new Set([...sqlite.keys(), ...pg.keys()])].sort()) {
    const left = sqlite.get(name) ?? 'missing';
    const right = pg.get(name) ?? 'missing';
    if (left !== right) parts.push(`${name}: ${left} on SQLite, ${right} on PostgreSQL`);
  }
  const database = pg.get('Database');
  if (database !== '✓' && sqlite.get('Database') === database) parts.push(`Database: ${database ?? 'missing'} on PostgreSQL`);
  if (sqliteExit !== pgExit) parts.push(`exit code ${String(sqliteExit)} on SQLite, ${String(pgExit)} on PostgreSQL`);
  return parts.length === 0 ? null : parts.join('; ');
}

export interface RunningRun {
  id: string;
  workflow: string;
  startedAt: string;
}

/**
 * The runs with status `running` in `archon workflow runs --json` output, or undefined when the
 * text is not a run list.
 */
export function runningRuns(text: string): RunningRun[] | undefined {
  const list = parseRunList(text);
  if (!list) return undefined;
  return list.runs
    .filter((run) => run.status === 'running')
    .map((run) => ({
      id: run.id,
      workflow: typeof run.workflow_name === 'string' ? run.workflow_name : 'unknown workflow',
      startedAt: typeof run.started_at === 'string' ? run.started_at : 'unknown time',
    }));
}
