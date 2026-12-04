/**
 * The skill's one date helper. Every timestamp the skill reads, writes or compares goes through
 * here; nothing else parses date strings.
 *
 * Timestamps are handled as digits, not as JavaScript `Date` values, so that fractions finer than
 * a millisecond survive. A string with no zone is read as UTC, which is how Archon writes them to
 * SQLite (`datetime('now')`: "YYYY-MM-DD HH:MM:SS").
 */

/** A UTC instant as calendar digits, with the fraction of a second kept as written (0–6 digits). */
export interface UtcTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Fractional-second digits with trailing zeros removed; empty for a whole second. */
  fraction: string;
}

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(?:([zZ])|([+-])(\d{2})(?::?(\d{2}))?)?$/;

/** PostgreSQL keeps microseconds; a finer fraction would be rounded there and no longer match. */
const MAX_FRACTION_DIGITS = 6;

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * Reads `text` as an instant and returns it in UTC. Accepts `YYYY-MM-DD`, then optionally a `T`
 * or a space, `HH:MM`, `:SS`, a fraction of up to six digits, and a zone (`Z`, `+HH`, `+HHMM` or
 * `+HH:MM`). No zone means UTC. Returns undefined for anything else, including impossible dates.
 */
export function parseUtcTimestamp(text: string): UtcTimestamp | undefined {
  const match = TIMESTAMP.exec(text.trim());
  if (!match) return undefined;
  const [, y, mo, d, h = '0', mi = '0', s = '0', rawFraction = '', , sign, offH, offM = '0'] = match;
  if (rawFraction.length > MAX_FRACTION_DIGITS) return undefined;
  const fields = [y, mo, d, h, mi, s].map(Number) as [number, number, number, number, number, number];
  const [year, month, day, hour, minute, second] = fields;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return undefined;
  // Date.UTC normalises overflow (31 February becomes 3 March), so a changed day means invalid.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return undefined;

  const fraction = rawFraction.replace(/0+$/, '');
  if (sign === undefined) return { year, month, day, hour, minute, second, fraction };

  const offsetMinutes = (Number(offH) * 60 + Number(offM)) * (sign === '-' ? -1 : 1);
  if (Number(offH) > 15 || Number(offM) > 59) return undefined;
  const shifted = new Date(Date.UTC(year, month - 1, day, hour, minute - offsetMinutes, second));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    fraction,
  };
}

/** `YYYY-MM-DD HH:MM:SS[.ffffff]`: UTC wall-clock digits, for a `timestamp without time zone`. */
export function formatUtcDigits(t: UtcTimestamp): string {
  const base =
    `${pad(t.year, 4)}-${pad(t.month, 2)}-${pad(t.day, 2)} ` +
    `${pad(t.hour, 2)}:${pad(t.minute, 2)}:${pad(t.second, 2)}`;
  return t.fraction === '' ? base : `${base}.${t.fraction}`;
}

/** `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`: the canonical text of an instant. */
export function formatUtcIso(t: UtcTimestamp): string {
  return `${formatUtcDigits(t).replace(' ', 'T')}Z`;
}

/** The current UTC time to the millisecond as `YYYYMMDDTHHMMSSmmmZ`, for naming attempt folders and backups. */
export function utcStamp(now: Date = new Date()): string {
  return (
    `${pad(now.getUTCFullYear(), 4)}${pad(now.getUTCMonth() + 1, 2)}${pad(now.getUTCDate(), 2)}T` +
    `${pad(now.getUTCHours(), 2)}${pad(now.getUTCMinutes(), 2)}${pad(now.getUTCSeconds(), 2)}` +
    `${pad(now.getUTCMilliseconds(), 3)}Z`
  );
}

/** The current UTC time as ISO-8601, for records the skill writes. */
export function utcNowIso(now: Date = new Date()): string {
  return now.toISOString();
}

/**
 * Orders two instants written as `parseUtcTimestamp` accepts them: negative when `a` is earlier,
 * positive when later, 0 when equal. A string that is not an instant sorts before every instant.
 */
export function compareUtc(a: string, b: string): number {
  const x = parseUtcTimestamp(a);
  const y = parseUtcTimestamp(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  const fields = [
    [x.year, y.year],
    [x.month, y.month],
    [x.day, y.day],
    [x.hour, y.hour],
    [x.minute, y.minute],
    [x.second, y.second],
  ] as const;
  for (const [p, q] of fields) if (p !== q) return p - q;
  // Fractions are digits after the point, trailing zeros removed: compare them padded alike.
  const width = Math.max(x.fraction.length, y.fraction.length);
  const [f, g] = [x.fraction.padEnd(width, '0'), y.fraction.padEnd(width, '0')];
  return f < g ? -1 : f > g ? 1 : 0;
}
