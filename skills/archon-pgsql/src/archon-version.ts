/** Archon versions this skill is tested against: from `min` up to, but not including, `below`. */
export const TESTED_ARCHON_RANGE = { min: [0, 15, 0], below: [0, 18, 0] } as const;

type Version = readonly [number, number, number];

/** The `x.y.z` version in a line such as `Archon CLI v0.17.1`, or undefined when there is none. */
export function parseArchonVersion(line: string): Version | undefined {
  const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(line);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isTestedArchonVersion(version: Version): boolean {
  return compare(version, TESTED_ARCHON_RANGE.min) >= 0 && compare(version, TESTED_ARCHON_RANGE.below) < 0;
}

export function formatVersion(version: Version): string {
  return version.join('.');
}
