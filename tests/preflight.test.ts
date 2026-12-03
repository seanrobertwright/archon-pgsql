/**
 * CLI-seam tests for `archon-pgsql preflight`. They run the real entry point for this platform
 * against a real Docker daemon, with a scratch Archon home and container and volume names of
 * their own, and check only what an operator can observe: the exit code, Docker's view of the
 * container, and the files in the state folder.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWindows, runCli, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const runId = crypto.randomUUID().slice(0, 8);
const TIMEOUT_MS = 180_000;

const homes: string[] = [];
const containers: string[] = [];
const volumes: string[] = [];

function names(label: string): Names {
  const n = { container: `apg-test-${runId}-${label}-pg`, volume: `apg-test-${runId}-${label}-vol` };
  containers.push(n.container);
  volumes.push(n.volume);
  return n;
}

async function scratchHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  homes.push(home);
  return home;
}

async function preflight(home: string, n: Names, extra: Record<string, string> = {}): Promise<Run> {
  return runCli(home, n, ['preflight'], extra);
}

async function containerFacts(name: string): Promise<Record<string, unknown>> {
  const raw = await docker(
    'inspect',
    name,
    '--format',
    '{"id":{{json .Id}},"ports":{{json .HostConfig.PortBindings}},"restart":{{json .HostConfig.RestartPolicy.Name}},' +
      '"cmd":{{json .Config.Cmd}},"labels":{{json .Config.Labels}},"image":{{json .Config.Image}}}',
  );
  return JSON.parse(raw) as Record<string, unknown>;
}

async function containerExists(name: string): Promise<boolean> {
  try {
    await docker('inspect', name);
    return true;
  } catch {
    return false;
  }
}

afterAll(async () => {
  for (const name of containers) await docker('rm', '-f', name).catch(() => undefined);
  for (const name of volumes) await docker('volume', 'rm', '-f', name).catch(() => undefined);
  for (const home of homes) await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

describe('preflight refuses', () => {
  test(
    'when Docker is not running',
    async () => {
      const home = await scratchHome();
      const host = isWindows ? 'npipe:////./pipe/archon_pgsql_no_docker' : 'unix:///nonexistent/archon-pgsql.sock';
      const run = await preflight(home, names('nodocker'), { DOCKER_HOST: host });
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('Docker');
    },
    TIMEOUT_MS,
  );

  test(
    'when DATABASE_URL is set in the shell to a database the skill did not write',
    async () => {
      const home = await scratchHome();
      const n = names('shellurl');
      const run = await preflight(home, n, { DATABASE_URL: 'postgresql://someone:pw@127.0.0.1:1/theirs' });
      expect(run.code).not.toBe(0);
      expect(run.stderr).not.toContain('postgresql://');
      expect(await containerExists(n.container)).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'when ~/.archon/.env sets DATABASE_URL to a database the skill did not write',
    async () => {
      const home = await scratchHome();
      const n = names('envfileurl');
      await writeFile(join(home, '.env'), 'export DATABASE_URL="postgresql://someone:pw@127.0.0.1:1/theirs"\n');
      const run = await preflight(home, n);
      expect(run.code).not.toBe(0);
      expect(await containerExists(n.container)).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'when config.yaml selects store: files',
    async () => {
      const home = await scratchHome();
      const n = names('filestore');
      await writeFile(join(home, 'config.yaml'), 'defaultAssistant: claude\nstore: files\n');
      const run = await preflight(home, n);
      expect(run.code).not.toBe(0);
      expect(await containerExists(n.container)).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'when a container with its name exists without its label',
    async () => {
      const home = await scratchHome();
      const n = names('foreignpg');
      await docker('create', '--name', n.container, 'postgres:17.12-alpine');
      const before = await containerFacts(n.container);
      const run = await preflight(home, n);
      expect(run.code).not.toBe(0);
      expect(await containerFacts(n.container)).toEqual(before);
    },
    TIMEOUT_MS,
  );

  test(
    'when a volume with its name exists without its label',
    async () => {
      const home = await scratchHome();
      const n = names('foreignvol');
      await docker('volume', 'create', n.volume);
      const run = await preflight(home, n);
      expect(run.code).not.toBe(0);
      expect(await docker('volume', 'inspect', n.volume, '--format', '{{json .Labels}}')).not.toContain('archon-pgsql');
      expect(await containerExists(n.container)).toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe('preflight brings up the managed container', () => {
  test(
    'and reuses its own labelled container on a second run',
    async () => {
      const home = await scratchHome();
      const n = names('reuse');
      const credentialsPath = join(home, 'archon-pgsql', 'credentials.json');

      const first = await preflight(home, n);
      expect(first.code).toBe(0);
      const created = await containerFacts(n.container);
      const credentials = await Bun.file(credentialsPath).text();
      const state = (await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()) as { port: number };

      expect(created.labels).toMatchObject({ 'archon-pgsql.managed': 'true' });
      expect(created.image).toBe('postgres:17.12-alpine');
      expect(created.restart).toBe('unless-stopped');
      expect(created.cmd).toEqual(['postgres', '-c', 'max_connections=200']);
      expect(created.ports).toEqual({ '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: String(state.port) }] });
      expect(state.port).toBeGreaterThanOrEqual(5432);
      expect(await docker('volume', 'inspect', n.volume, '--format', '{{index .Labels "archon-pgsql.managed"}}')).toBe(
        'true',
      );
      const password = (JSON.parse(credentials) as { password: string }).password;
      expect(password).toMatch(/^[0-9a-f]{64}$/);
      expect(first.stdout + first.stderr).not.toContain(password);
      if (!isWindows) expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);

      const second = await preflight(home, n);
      expect(second.code).toBe(0);
      expect(second.stdout + second.stderr).not.toContain(password);
      expect((await containerFacts(n.container)).id).toBe(created.id);
      expect(await Bun.file(credentialsPath).text()).toBe(credentials);
      expect(await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()).toEqual(state);
    },
    TIMEOUT_MS,
  );
});
