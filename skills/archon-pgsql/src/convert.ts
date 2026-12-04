/**
 * The conversion module: SQLite values to PostgreSQL values, chosen by the PostgreSQL column type,
 * and the canonical text that the row checks compare on both sides.
 *
 * - UUIDs are lowercased; an id of 32 hex digits with no dashes, as Archon's SQLite defaults make
 *   it, is written in PostgreSQL's dashed form.
 * - Timestamps without a zone are read as UTC.
 * - JSON is validated; its canonical text has sorted keys.
 * - 0 and 1 become false and true.
 * - NULL stays NULL, distinct from an empty string.
 */
import { formatUtcDigits, formatUtcIso, parseUtcTimestamp } from './timestamps';

/** The PostgreSQL column types the skill converts to. */
export type PgType =
  | 'uuid'
  | 'timestamptz'
  | 'timestamp'
  | 'jsonb'
  | 'json'
  | 'boolean'
  | 'smallint'
  | 'integer'
  | 'bigint'
  | 'text';

/** A value as `bun:sqlite` returns it with `safeIntegers` on. */
export type SqliteValue = string | bigint | number | boolean | Uint8Array | null;

export class ConversionError extends Error {}

const DATA_TYPES: Record<string, PgType> = {
  uuid: 'uuid',
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  jsonb: 'jsonb',
  json: 'json',
  boolean: 'boolean',
  smallint: 'smallint',
  integer: 'integer',
  bigint: 'bigint',
  text: 'text',
  'character varying': 'text',
  character: 'text',
};

/** The PgType for an `information_schema.columns.data_type`, or undefined when unsupported. */
export function pgTypeOf(dataType: string): PgType | undefined {
  return Object.hasOwn(DATA_TYPES, dataType) ? DATA_TYPES[dataType] : undefined;
}

const UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$|^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i;

/**
 * `text` as PostgreSQL prints a uuid (lower case, dashed) when it is a UUID, dashed or as 32 bare
 * hex digits; otherwise undefined.
 */
export function asUuid(text: string): string | undefined {
  const match = UUID.exec(text);
  if (!match) return undefined;
  const groups = match[1] === undefined ? match.slice(6, 11) : match.slice(1, 6);
  return groups.join('-').toLowerCase();
}
const INTEGER_TEXT = /^-?\d+$/;
const RANGES: Record<'smallint' | 'integer' | 'bigint', [bigint, bigint]> = {
  smallint: [-32768n, 32767n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-9223372036854775808n, 9223372036854775807n],
};

function describe(value: SqliteValue): string {
  if (value instanceof Uint8Array) return `a ${String(value.length)}-byte blob`;
  if (typeof value === 'string') return `"${value.length > 60 ? `${value.slice(0, 60)}...` : value}"`;
  return String(value);
}

function fail(value: SqliteValue, type: PgType, why: string): never {
  throw new ConversionError(`cannot convert ${describe(value)} to ${type}: ${why}`);
}

function asText(value: SqliteValue, type: PgType): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fail(value, type, 'blobs are not supported');
}

function toInteger(value: SqliteValue, type: 'smallint' | 'integer' | 'bigint'): bigint {
  let n: bigint;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && INTEGER_TEXT.test(value)) n = BigInt(value);
  else return fail(value, type, 'not an integer');
  const [min, max] = RANGES[type];
  if (n < min || n > max) fail(value, type, 'out of range');
  return n;
}

function toBoolean(value: SqliteValue): boolean {
  if (value === 0 || value === 0n || value === false || value === 'false') return false;
  if (value === 1 || value === 1n || value === true || value === 'true') return true;
  return fail(value, 'boolean', 'expected 0 or 1');
}

function toTimestamp(value: SqliteValue, type: 'timestamp' | 'timestamptz'): string {
  const parsed = typeof value === 'string' ? parseUtcTimestamp(value) : undefined;
  if (!parsed) return fail(value, type, 'not a timestamp (YYYY-MM-DD HH:MM:SS, optional fraction and zone)');
  return type === 'timestamptz' ? formatUtcIso(parsed) : formatUtcDigits(parsed);
}

function parseJson(text: string, value: SqliteValue, type: PgType): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail(value, type, 'not valid JSON');
  }
}

/**
 * The PostgreSQL text input for `value` in a column of `type`, or null for SQL NULL. Throws a
 * ConversionError when the value cannot be represented.
 */
export function toPg(value: SqliteValue, type: PgType): string | null {
  if (value === null) return null;
  let text: string;
  switch (type) {
    case 'uuid':
      text = asUuid(asText(value, type)) ?? fail(value, type, 'not a UUID');
      break;
    case 'timestamp':
    case 'timestamptz':
      text = toTimestamp(value, type);
      break;
    case 'json':
    case 'jsonb':
      text = asText(value, type);
      parseJson(text, value, type);
      break;
    case 'boolean':
      text = String(toBoolean(value));
      break;
    case 'smallint':
    case 'integer':
    case 'bigint':
      text = toInteger(value, type).toString();
      break;
    case 'text':
      text = asText(value, type);
      break;
  }
  if (text.includes('\0')) fail(value, type, 'PostgreSQL text cannot hold a NUL character');
  return text;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    return sorted;
  }
  return value;
}

function canonicalTimestamp(text: string, type: PgType): string {
  const parsed = parseUtcTimestamp(text);
  if (!parsed) throw new ConversionError(`cannot read "${text}" as ${type}`);
  return formatUtcIso(parsed);
}

function canonicalOf(text: string, type: PgType): string {
  switch (type) {
    case 'uuid':
      return asUuid(text) ?? text.toLowerCase();
    case 'timestamp':
    case 'timestamptz':
      return canonicalTimestamp(text, type);
    case 'json':
    case 'jsonb':
      return JSON.stringify(sortKeys(JSON.parse(text)));
    case 'boolean':
      if (text === 't' || text === 'true') return 'true';
      if (text === 'f' || text === 'false') return 'false';
      throw new ConversionError(`cannot read "${text}" as boolean`);
    case 'smallint':
    case 'integer':
    case 'bigint':
      return BigInt(text).toString();
    case 'text':
      return text;
  }
}

/** The canonical text of a SQLite value bound for a column of `type`; null for NULL. */
export function canonicalFromSqlite(value: SqliteValue, type: PgType): string | null {
  if (value === null) return null;
  if (type === 'boolean') return String(toBoolean(value));
  if (type === 'timestamp' || type === 'timestamptz') {
    return canonicalTimestamp(typeof value === 'string' ? value : asText(value, type), type);
  }
  return canonicalOf(asText(value, type), type);
}

/**
 * The canonical text of a PostgreSQL value read back as `column::text` with the session time
 * zone set to UTC; null for NULL.
 */
export function canonicalFromPg(text: string | null, type: PgType): string | null {
  return text === null ? null : canonicalOf(text, type);
}

/** `text` escaped for one field of `COPY ... FROM STDIN` in text format; `\N` for NULL. */
export function copyField(text: string | null): string {
  if (text === null) return '\\N';
  return text.replace(/[\\\n\r\t]/g, (c) => (c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : '\\t'));
}
