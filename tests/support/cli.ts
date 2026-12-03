/** Runs the skill's real entry point for this platform, the way the agent does. */
import { join } from 'node:path';

export const isWindows = process.platform === 'win32';
/** The skill folder in this repository. */
export const SKILL_DIR = join(import.meta.dir, '..', '..', 'skills', 'archon-pgsql');

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Names {
  container: string;
  volume: string;
}

/** The test stand-in for the installed Archon; see tests/fixtures/fake-archon. */
export const FAKE_ARCHON = join(import.meta.dir, '..', 'fixtures', 'fake-archon', isWindows ? 'archon.cmd' : 'archon');

/** The test runner's environment without anything that would leak the operator's own setup in. */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value === undefined) continue;
    if (key === 'DATABASE_URL' || key === 'BETTER_AUTH_SECRET' || key.startsWith('ARCHON')) continue;
    env[key] = value;
  }
  return env;
}

/** Runs the entry point of the skill in `skillDir`, by default this repository's. */
export async function runCli(
  home: string,
  names: Names,
  args: string[],
  extra: Record<string, string> = {},
  skillDir: string = SKILL_DIR,
): Promise<Run> {
  const binDir = join(skillDir, 'bin');
  const cmd = isWindows
    ? ['pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(binDir, 'archon-pgsql.ps1'), ...args]
    : ['bash', join(binDir, 'archon-pgsql'), ...args];
  const proc = Bun.spawn(cmd, {
    env: {
      ...baseEnv(),
      ARCHON_HOME: home,
      ARCHON_PGSQL_CONTAINER: names.container,
      ARCHON_PGSQL_VOLUME: names.volume,
      // Keep the host's real Archon (and its registered projects) out of these tests.
      ARCHON_PGSQL_ARCHON_BIN: 'archon-pgsql-test-no-archon',
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
