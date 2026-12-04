/**
 * The tested Archon releases are one list, `skills/archon-pgsql/tested-archon-versions.json`. The
 * CI fixture matrix builds a fixture for each entry, and preflight's "tested range" warning is
 * derived from the same entries.
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  isTestedArchonVersion,
  parseArchonVersion,
  TESTED_ARCHON_RANGE,
  TESTED_ARCHON_VERSIONS,
} from '../skills/archon-pgsql/src/archon-version';
import { SKILL_DIR } from './support/cli';

const listed = (await Bun.file(join(SKILL_DIR, 'tested-archon-versions.json')).json()) as unknown;

test('the list is non-empty x.y.z strings, one per minor release, oldest first', () => {
  expect(Array.isArray(listed)).toBe(true);
  const versions = listed as string[];
  expect(versions.length).toBeGreaterThan(0);
  for (const v of versions) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  const minors = versions.map((v) => v.split('.').slice(0, 2).join('.'));
  expect(new Set(minors).size).toBe(minors.length);
  const sorted = [...versions].sort((a, b) => {
    const [x, y] = [a, b].map((v) => v.split('.').map(Number));
    for (let i = 0; i < 3; i++) if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) - (y?.[i] ?? 0);
    return 0;
  });
  expect(versions).toEqual(sorted);
});

test('the skill reads the same list', () => {
  expect(TESTED_ARCHON_VERSIONS.map((v) => v.join('.'))).toEqual(listed as string[]);
});

test('every listed release, and every patch of a listed minor, is in the tested range', () => {
  for (const version of TESTED_ARCHON_VERSIONS) {
    expect(isTestedArchonVersion(version)).toBe(true);
    expect(isTestedArchonVersion([version[0], version[1], 0])).toBe(true);
    expect(isTestedArchonVersion([version[0], version[1], 99])).toBe(true);
  }
});

test('the range runs from the oldest listed minor to just before the minor after the newest', () => {
  const oldest = TESTED_ARCHON_VERSIONS[0];
  const newest = TESTED_ARCHON_VERSIONS.at(-1);
  if (!oldest || !newest) throw new Error('empty list');
  expect(TESTED_ARCHON_RANGE.min).toEqual([oldest[0], oldest[1], 0]);
  expect(TESTED_ARCHON_RANGE.below).toEqual([newest[0], newest[1] + 1, 0]);
  expect(isTestedArchonVersion([oldest[0], oldest[1] - 1, 99])).toBe(oldest[1] === 0);
  expect(isTestedArchonVersion([newest[0], newest[1] + 1, 0])).toBe(false);
});

test('reads the version from the first line `archon version` prints', () => {
  expect(parseArchonVersion('Archon CLI v0.17.2')).toEqual([0, 17, 2]);
  expect(parseArchonVersion('Archon CLI')).toBeUndefined();
});
