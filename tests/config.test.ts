/**
 * Windows path handling in the facts the host entry point hands to the CLI container. CI runs on
 * Linux, so these cover the Windows shapes the PowerShell entry point produces: drive-letter and
 * UNC Archon homes, trailing separators, and project env file lists joined with CRLF.
 */
import { describe, expect, test } from 'bun:test';
import { hostPath, readHostFacts } from '../skills/archon-pgsql/src/config';

function facts(env: Record<string, string>): ReturnType<typeof readHostFacts> {
  return readHostFacts({ ARCHON_PGSQL_HOST_HOME: 'C:\\Users\\op\\.archon', ...env });
}

describe('hostPath', () => {
  test('joins with backslashes under a drive-letter Archon home', () => {
    expect(hostPath(facts({}), 'archon-pgsql', 'attempts', 'rehearsal-20261203T000000000Z')).toBe(
      'C:\\Users\\op\\.archon\\archon-pgsql\\attempts\\rehearsal-20261203T000000000Z',
    );
  });

  test('drops trailing separators from the home, so no doubled separator appears', () => {
    expect(hostPath(facts({ ARCHON_PGSQL_HOST_HOME: 'C:\\Users\\op\\.archon\\' }), '.env')).toBe('C:\\Users\\op\\.archon\\.env');
    expect(hostPath(facts({ ARCHON_PGSQL_HOST_HOME: 'D:\\' }), 'archon.db')).toBe('D:\\archon.db');
  });

  test('keeps a UNC home intact', () => {
    expect(hostPath(facts({ ARCHON_PGSQL_HOST_HOME: '\\\\server\\share\\archon' }), 'archon.db')).toBe(
      '\\\\server\\share\\archon\\archon.db',
    );
  });

  test('keeps spaces and non-ASCII characters in the home', () => {
    expect(hostPath(facts({ ARCHON_PGSQL_HOST_HOME: 'C:\\Users\\Zoë Op\\.archon' }), '.env')).toBe('C:\\Users\\Zoë Op\\.archon\\.env');
  });

  test('joins with slashes under a POSIX home', () => {
    expect(hostPath(facts({ ARCHON_PGSQL_HOST_HOME: '/home/op/.archon/' }), 'archon-pgsql', 'state.json')).toBe(
      '/home/op/.archon/archon-pgsql/state.json',
    );
  });
});

describe('readHostFacts', () => {
  test('splits a CRLF-joined list of Windows project env files and numbers their mounts', () => {
    const f = facts({ ARCHON_PGSQL_PROJECT_ENVS: 'C:\\work\\a b\\.archon\\.env\r\nD:\\repo\\.archon\\.env\r\n' });
    expect(f.projectEnvFiles).toEqual([
      { hostPath: 'C:\\work\\a b\\.archon\\.env', mountedPath: '/host/projects/0.env' },
      { hostPath: 'D:\\repo\\.archon\\.env', mountedPath: '/host/projects/1.env' },
    ]);
  });

  test('keeps the Windows home for messages and uses the container mount for files', () => {
    const f = facts({});
    expect(f.hostArchonHome).toBe('C:\\Users\\op\\.archon');
    expect(f.archonHome).toBe('/archon-home');
  });

  test('records DATABASE_URL and BETTER_AUTH_SECRET found in the Windows user environment', () => {
    const f = facts({ ARCHON_PGSQL_USER_DATABASE_URL: 'postgresql://x', ARCHON_PGSQL_USER_BETTER_AUTH: '1' });
    expect(f.userDatabaseUrl).toBe('postgresql://x');
    expect(f.betterAuthSources).toEqual(['the user environment']);
  });

  test('refuses to run without the host home', () => {
    expect(() => readHostFacts({})).toThrow('ARCHON_PGSQL_HOST_HOME is not set');
  });
});
