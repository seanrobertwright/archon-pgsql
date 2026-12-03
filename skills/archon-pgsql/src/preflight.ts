import { join } from 'node:path';
import { formatVersion, isTestedArchonVersion, parseArchonVersion, TESTED_ARCHON_RANGE } from './archon-version';
import { hostPath, type HostFacts } from './config';
import * as docker from './docker';
import { readEnvFileValue } from './env-file';
import {
  createCredentials,
  newCredentials,
  readCredentials,
  readState,
  statePaths,
  writeState,
  type Credentials,
  type SkillState,
  type StatePaths,
} from './state';
import { buildTar } from './tar';

export const POSTGRES_IMAGE = 'postgres:17.12-alpine';
export const MANAGED_LABEL = 'archon-pgsql.managed';
const FIRST_PORT = 5432;
const PORT_ATTEMPTS = 100;
const READY_TIMEOUT_MS = 120_000;
/** The postgres user's uid and gid in the alpine image. */
const POSTGRES_UID = 70;
const PASSWORD_DIR = '/run/archon-pgsql';

export interface Output {
  info(line: string): void;
  warn(line: string): void;
  refuse(line: string): void;
}

function isManaged(labels: Record<string, string>): boolean {
  return labels[MANAGED_LABEL] === 'true';
}

/**
 * True when `url` is the address of this skill's own container with its own login: a PostgreSQL
 * URL for 127.0.0.1 or localhost on the recorded port, with the stored user and password.
 */
export function isOwnDatabaseUrl(url: string, credentials: Credentials | null, state: SkillState | null): boolean {
  if (!credentials || !state) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    parsed.port === String(state.port) &&
    decodeURIComponent(parsed.username) === credentials.user &&
    decodeURIComponent(parsed.password) === credentials.password
  );
}

async function checkDatabaseUrls(facts: HostFacts, paths: StatePaths, out: Output): Promise<boolean> {
  const credentials = await readCredentials(paths);
  const state = await readState(paths);
  const envFile = hostPath(facts, '.env');
  const sources: [string, string | undefined][] = [
    ['your shell environment', facts.shellDatabaseUrl],
    ['your user environment', facts.userDatabaseUrl],
    [envFile, await readEnvFileValue(join(facts.archonHome, '.env'), 'DATABASE_URL')],
  ];
  let ok = true;
  for (const [where, value] of sources) {
    if (value === undefined || value === '') continue;
    if (isOwnDatabaseUrl(value, credentials, state)) continue;
    out.refuse(
      `DATABASE_URL is set in ${where} to a database this skill did not configure. ` +
        'The skill never overrides a database you chose. Remove that setting first if you want Archon moved to the ' +
        "skill's PostgreSQL container.",
    );
    ok = false;
  }
  return ok;
}

async function checkStore(facts: HostFacts, out: Output): Promise<boolean> {
  const path = join(facts.archonHome, 'config.yaml');
  const file = Bun.file(path);
  if (!(await file.exists())) return true;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(await file.text());
  } catch (error) {
    out.refuse(`${hostPath(facts, 'config.yaml')} could not be read as YAML: ${String(error)}`);
    return false;
  }
  if (typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'store')) {
    const store = (parsed as { store?: unknown }).store;
    if (store === 'files') {
      out.refuse(
        `${hostPath(facts, 'config.yaml')} selects "store: files". Archon refuses DATABASE_URL with ` +
          'the files store, so this installation cannot be moved to PostgreSQL.',
      );
      return false;
    }
  }
  return true;
}

async function checkDockerNames(facts: HostFacts, out: Output): Promise<boolean> {
  let ok = true;
  const container = await docker.inspectContainer(facts.containerName);
  if (container && !isManaged(container.labels)) {
    out.refuse(
      `A container named "${facts.containerName}" exists but was not created by this skill. ` +
        'The skill never touches containers it did not create. Rename or remove it yourself, then run preflight again.',
    );
    ok = false;
  }
  const volume = await docker.inspectVolume(facts.volumeName);
  if (volume && !isManaged(volume.labels)) {
    out.refuse(
      `A volume named "${facts.volumeName}" exists but was not created by this skill. ` +
        'The skill never touches volumes it did not create. Rename or remove it yourself, then run preflight again.',
    );
    ok = false;
  }
  return ok;
}

async function warnings(facts: HostFacts, out: Output): Promise<void> {
  const range = `${formatVersion(TESTED_ARCHON_RANGE.min)} up to but not including ${formatVersion(TESTED_ARCHON_RANGE.below)}`;
  const version = parseArchonVersion(facts.archonVersionLine);
  if (!version) {
    out.warn(
      `Could not read the Archon version (is "archon" on PATH?). The skill is tested with Archon ${range}; ` +
        'the Rehearsal is the main safety net.',
    );
  } else if (!isTestedArchonVersion(version)) {
    out.warn(
      `Archon ${formatVersion(version)} is outside the tested range (${range}). The Rehearsal is the main safety net.`,
    );
  }

  for (const project of facts.projectEnvFiles) {
    const value = await readEnvFileValue(project.mountedPath, 'DATABASE_URL');
    if (value !== undefined && value !== '') {
      out.warn(`${project.hostPath} sets DATABASE_URL; that project will keep using its own database after a Switch.`);
    }
  }

  const betterAuth = [...facts.betterAuthSources];
  const envSecret = await readEnvFileValue(join(facts.archonHome, '.env'), 'BETTER_AUTH_SECRET');
  if (envSecret !== undefined && envSecret !== '') betterAuth.push(hostPath(facts, '.env'));
  if (betterAuth.length > 0) {
    out.warn(
      `BETTER_AUTH_SECRET is set (in ${betterAuth.join(', ')}). Web UI login becomes active once Archon runs on PostgreSQL.`,
    );
  }
}

function passwordArchive(password: string): Uint8Array {
  return buildTar([
    { name: 'archon-pgsql/', mode: 0o700, uid: POSTGRES_UID, gid: POSTGRES_UID },
    {
      name: 'archon-pgsql/password',
      mode: 0o400,
      uid: POSTGRES_UID,
      gid: POSTGRES_UID,
      content: new TextEncoder().encode(password),
    },
  ]);
}

function isPortClash(error: unknown): boolean {
  return (
    error instanceof docker.DockerApiError &&
    /port is already allocated|address already in use|ports are not available|bind/i.test(error.message)
  );
}

async function createOnFreePort(facts: HostFacts, credentials: Credentials): Promise<{ id: string; port: number }> {
  for (let port = FIRST_PORT; port < FIRST_PORT + PORT_ATTEMPTS; port++) {
    const id = await docker.createContainer(facts.containerName, {
      image: POSTGRES_IMAGE,
      cmd: ['postgres', '-c', 'max_connections=200'],
      env: [
        `POSTGRES_USER=${credentials.user}`,
        'POSTGRES_DB=archon',
        `POSTGRES_PASSWORD_FILE=${PASSWORD_DIR}/password`,
      ],
      labels: { [MANAGED_LABEL]: 'true' },
      volume: facts.volumeName,
      volumeTarget: '/var/lib/postgresql/data',
      hostIp: '127.0.0.1',
      hostPort: port,
    });
    await docker.putArchive(id, '/run', passwordArchive(credentials.password));
    try {
      await docker.startContainer(id);
      return { id, port };
    } catch (error) {
      // The container was created a moment ago and never started, so it holds no data.
      await docker.removeContainer(id);
      if (!isPortClash(error)) throw error;
    }
  }
  throw new Error(
    `No free port between ${String(FIRST_PORT)} and ${String(FIRST_PORT + PORT_ATTEMPTS - 1)} on 127.0.0.1.`,
  );
}

async function waitReady(id: string, user: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // TCP, not the Unix socket: the image's first-boot setup server listens on the socket only.
    const code = await docker.execExitCode(id, ['pg_isready', '-q', '-h', '127.0.0.1', '-U', user, '-d', 'archon']);
    if (code === 0) return;
    await Bun.sleep(500);
  }
  throw new Error(`PostgreSQL did not become ready within ${String(READY_TIMEOUT_MS / 1000)} seconds.`);
}

async function ensureContainer(facts: HostFacts, paths: StatePaths, out: Output): Promise<boolean> {
  let credentials = await readCredentials(paths);
  const volume = await docker.inspectVolume(facts.volumeName);
  const existing = await docker.inspectContainer(facts.containerName);
  if (!credentials && (volume || existing)) {
    out.refuse(
      `The skill's ${existing ? `container "${facts.containerName}"` : `volume "${facts.volumeName}"`} exists, ` +
        `but its credentials file ${hostPath(facts, 'archon-pgsql', 'credentials.json')} is missing, ` +
        'so the database cannot be reached. Restore that file, or remove the container and volume yourself.',
    );
    return false;
  }
  if (!volume) await docker.createVolume(facts.volumeName, { [MANAGED_LABEL]: 'true' });
  credentials ??= await createCredentials(paths, newCredentials());

  let id: string;
  let port: number;
  if (existing) {
    if (existing.hostPort === undefined) {
      out.refuse(`The skill's container "${facts.containerName}" has no host port bound to 5432.`);
      return false;
    }
    id = existing.id;
    port = existing.hostPort;
    if (!existing.running) await docker.startContainer(id);
    out.info(`Reusing container ${facts.containerName}.`);
  } else {
    await docker.ensureImage(POSTGRES_IMAGE);
    ({ id, port } = await createOnFreePort(facts, credentials));
    out.info(`Created container ${facts.containerName} from ${POSTGRES_IMAGE}.`);
  }

  await waitReady(id, credentials.user);
  // Keep what other commands recorded, such as the last passed Rehearsal.
  const previous = await readState(paths);
  await writeState(paths, {
    ...previous,
    container: facts.containerName,
    volume: facts.volumeName,
    image: POSTGRES_IMAGE,
    port,
  });
  out.info(
    `PostgreSQL is ready on 127.0.0.1:${String(port)}. ` +
      `Credentials: ${hostPath(facts, 'archon-pgsql', 'credentials.json')}`,
  );
  return true;
}

/**
 * Checks the installation and brings up the skill's PostgreSQL container. Reports every refusal
 * it finds before returning 1; returns 0 when the container is ready.
 */
export async function preflight(facts: HostFacts, out: Output): Promise<number> {
  await docker.ping();
  const paths = statePaths(facts.archonHome);
  const checks = [
    await checkDatabaseUrls(facts, paths, out),
    await checkStore(facts, out),
    await checkDockerNames(facts, out),
  ];
  await warnings(facts, out);
  if (checks.includes(false)) return 1;
  return (await ensureContainer(facts, paths, out)) ? 0 : 1;
}

