/**
 * Property tests for the conversion module, the second seam: for every PostgreSQL type Archon's
 * schema uses, a SQLite value converted, loaded into a real PostgreSQL with COPY and read back has
 * the same canonical text as the SQLite value itself.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import fc from 'fast-check';
import {
  canonicalFromPg,
  canonicalFromSqlite,
  ConversionError,
  copyField,
  toPg,
  type PgType,
  type SqliteValue,
} from '../skills/archon-pgsql/src/convert';
import { startPostgres, type TestPostgres } from './support/postgres';

const TIMEOUT_MS = 120_000;
let pg: TestPostgres;
let sql: SQL;

beforeAll(async () => {
  pg = await startPostgres('convert');
  sql = new SQL({ url: pg.url, max: 1 });
  await sql`SET TimeZone = 'UTC'`;
}, TIMEOUT_MS);

afterAll(async () => {
  await sql.close();
  await pg.stop();
}, TIMEOUT_MS);

const two = (n: number): string => String(n).padStart(2, '0');

const timestampText = fc
  .record({
    year: fc.integer({ min: 1970, max: 2200 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
    hour: fc.integer({ min: 0, max: 23 }),
    minute: fc.integer({ min: 0, max: 59 }),
    second: fc.integer({ min: 0, max: 59 }),
    fraction: fc.stringMatching(/^\d{0,6}$/),
    separator: fc.constantFrom(' ', 'T'),
    zone: fc.oneof(
      fc.constant(''),
      fc.constant('Z'),
      fc
        .record({ sign: fc.constantFrom('+', '-'), hours: fc.integer({ min: 0, max: 14 }), minutes: fc.constantFrom(0, 30, 45) })
        .map(({ sign, hours, minutes }) => `${sign}${two(hours)}:${two(minutes)}`),
    ),
  })
  .map(
    (t) =>
      `${String(t.year)}-${two(t.month)}-${two(t.day)}${t.separator}${two(t.hour)}:${two(t.minute)}:${two(t.second)}` +
      `${t.fraction === '' ? '' : `.${t.fraction}`}${t.zone}`,
  );

const noNul = (text: string): boolean => !text.includes('\0');
const unicodeText = fc.string({ unit: 'grapheme', maxLength: 40 }).filter(noNul);
const jsonText = fc
  .jsonValue({ stringUnit: 'grapheme', maxDepth: 3 })
  .map((value) => JSON.stringify(value))
  .filter(noNul)
  .filter((text) => !text.includes('\\u0000'));

const ARBITRARIES: Record<PgType, fc.Arbitrary<SqliteValue>> = {
  // Archon's SQLite defaults make ids as 32 hex digits with no dashes; others are dashed.
  uuid: fc.tuple(fc.uuid(), fc.boolean(), fc.boolean()).map(([id, upper, bare]) => {
    const text = bare ? id.replaceAll('-', '') : id;
    return upper ? text.toUpperCase() : text;
  }),
  timestamptz: timestampText,
  timestamp: timestampText,
  jsonb: jsonText,
  json: jsonText,
  boolean: fc.constantFrom(0n, 1n),
  smallint: fc.bigInt({ min: -32768n, max: 32767n }),
  integer: fc.bigInt({ min: -2147483648n, max: 2147483647n }),
  bigint: fc.bigInt({ min: -9223372036854775808n, max: 9223372036854775807n }),
  text: unicodeText,
};

async function roundTrip(type: PgType, values: SqliteValue[]): Promise<(string | null)[]> {
  const table = `rt_${type}`;
  await sql.unsafe(`DROP TABLE IF EXISTS ${table}; CREATE TABLE ${table} (id integer PRIMARY KEY, v ${type})`).simple();
  const writer = sql.unsafe(`COPY ${table} (id, v) FROM STDIN`).writable().getWriter();
  await writer.write(values.map((value, i) => `${String(i)}\t${copyField(toPg(value, type))}\n`).join(''));
  await writer.close();
  const rows: { v: string | null }[] = await sql.unsafe(`SELECT v::text AS v FROM ${table} ORDER BY id`);
  return rows.map((row) => row.v);
}

describe('canonical text survives the PostgreSQL round trip', () => {
  for (const type of Object.keys(ARBITRARIES) as PgType[]) {
    test(
      type,
      async () => {
        await fc.assert(
          fc.asyncProperty(fc.array(fc.option(ARBITRARIES[type], { nil: null }), { maxLength: 40 }), async (values) => {
            const back = await roundTrip(type, values);
            expect(back.map((text) => canonicalFromPg(text, type))).toEqual(
              values.map((value) => canonicalFromSqlite(value, type)),
            );
          }),
          { numRuns: 25 },
        );
      },
      TIMEOUT_MS,
    );
  }
});

describe('conversion', () => {
  test('keeps NULL distinct from an empty string', () => {
    expect(toPg(null, 'text')).toBeNull();
    expect(toPg('', 'text')).toBe('');
    expect(copyField(null)).not.toBe(copyField(''));
  });

  test('lowercases UUIDs', () => {
    expect(toPg('9F1C2A3B-0000-4ABC-8DEF-ABCDEF012345', 'uuid')).toBe('9f1c2a3b-0000-4abc-8def-abcdef012345');
  });

  test("writes an id of 32 hex digits, as Archon's SQLite defaults make it, as a dashed UUID", () => {
    expect(toPg('9DB29F49A096D5D046778F7B8768791C', 'uuid')).toBe('9db29f49-a096-d5d0-4677-8f7b8768791c');
    expect(canonicalFromSqlite('9db29f49a096d5d046778f7b8768791c', 'uuid')).toBe(
      canonicalFromPg('9db29f49-a096-d5d0-4677-8f7b8768791c', 'uuid'),
    );
  });

  test('reads a timestamp without a zone as UTC', () => {
    expect(toPg('2026-03-29 01:30:00', 'timestamptz')).toBe('2026-03-29T01:30:00Z');
    expect(toPg('2026-03-29T03:30:00.5+02:00', 'timestamp')).toBe('2026-03-29 01:30:00.5');
  });

  test('maps 0 and 1 to booleans', () => {
    expect(toPg(0n, 'boolean')).toBe('false');
    expect(toPg(1n, 'boolean')).toBe('true');
  });

  test.each<[SqliteValue, PgType]>([
    ['not-a-uuid', 'uuid'],
    ['9db29f49a096d5d046778f7b8768791', 'uuid'],
    ['9db29f49-a096d5d046778f7b8768791c', 'uuid'],
    ['yesterday', 'timestamptz'],
    ['2026-02-30 00:00:00', 'timestamp'],
    ['{"a":', 'jsonb'],
    [2n, 'boolean'],
    [40000n, 'smallint'],
    ['a\0b', 'text'],
    [new Uint8Array([1, 2]), 'text'],
  ])('refuses %p as %s', (value, type) => {
    expect(() => toPg(value, type)).toThrow(ConversionError);
  });
});
