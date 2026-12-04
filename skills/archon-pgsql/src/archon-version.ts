import listed from '../tested-archon-versions.json';

type Version = readonly [number, number, number];

/** The `x.y.z` version in a line such as `Archon CLI v0.17.1`, or undefined when there is none. */
export function parseArchonVersion(line: string): Version | undefined {
  const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(line);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Parses `tested-archon-versions.json`: a non-empty array of `x.y.z` strings. */
function parseTestedVersions(value: unknown): Version[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('tested-archon-versions.json must be a non-empty array of "x.y.z" strings.');
  }
  return value.map((entry) => {
    const version = typeof entry === 'string' && /^\d+\.\d+\.\d+$/.test(entry) ? parseArchonVersion(entry) : undefined;
    if (!version) throw new Error(`tested-archon-versions.json holds "${String(entry)}", which is not an "x.y.z" version.`);
    return version;
  });
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The Archon releases CI builds fixture databases with and rehearses against, oldest first, from
 * `tested-archon-versions.json`. The CI matrix reads the same file.
 */
export const TESTED_ARCHON_VERSIONS: readonly Version[] = parseTestedVersions(listed).sort(compare);

const oldest = TESTED_ARCHON_VERSIONS[0] ?? [0, 0, 0];
const newest = TESTED_ARCHON_VERSIONS.at(-1) ?? oldest;

/**
 * Archon versions this skill is tested against: from `min` up to, but not including, `below`.
 * It covers every patch release of each minor release in TESTED_ARCHON_VERSIONS.
 */
export const TESTED_ARCHON_RANGE: { readonly min: Version; readonly below: Version } = {
  min: [oldest[0], oldest[1], 0],
  below: [newest[0], newest[1] + 1, 0],
};

export function isTestedArchonVersion(version: Version): boolean {
  return compare(version, TESTED_ARCHON_RANGE.min) >= 0 && compare(version, TESTED_ARCHON_RANGE.below) < 0;
}

export function formatVersion(version: Version): string {
  return version.join('.');
}
