/**
 * A throwaway PostgreSQL container for tests that need a real server, reached from the host on a
 * port Docker picks.
 */
import { SQL } from 'bun';
import { docker } from './docker';

export interface TestPostgres {
  name: string;
  url: string;
  stop(): Promise<void>;
}

export async function startPostgres(label: string): Promise<TestPostgres> {
  const name = `apg-test-${crypto.randomUUID().slice(0, 8)}-${label}`;
  const password = crypto.randomUUID();
  await docker(
    'run',
    '-d',
    '--name',
    name,
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-e',
    'POSTGRES_USER=test',
    '-e',
    'POSTGRES_DB=test',
    '-p',
    '127.0.0.1::5432',
    'postgres:17.12-alpine',
  );
  const port = (await docker('port', name, '5432/tcp')).split('\n')[0]?.split(':').pop() ?? '';
  const url = `postgresql://test:${password}@127.0.0.1:${port}/test`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const sql = new SQL({ url, max: 1, connectionTimeout: 5 });
      await sql`SELECT 1`;
      await sql.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(500);
    }
  }
  return {
    name,
    url,
    stop: async () => {
      await docker('rm', '-f', '-v', name).catch(() => undefined);
    },
  };
}
