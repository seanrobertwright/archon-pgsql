/**
 * The facts the host entry point (`bin/archon-pgsql`, `bin/archon-pgsql.ps1`) hands to the CLI
 * container through environment variables, parsed and checked in one place.
 */
export interface HostFacts {
  /** The Archon home as mounted inside this container. */
  archonHome: string;
  /** The Archon home as the host names it, for messages. */
  hostArchonHome: string;
  /** `DATABASE_URL` from the shell that ran the entry point, if set and not empty. */
  shellDatabaseUrl: string | undefined;
  /** `DATABASE_URL` from the persistent user environment (Windows only), if set and not empty. */
  userDatabaseUrl: string | undefined;
  /** Where `BETTER_AUTH_SECRET` was found outside `~/.archon/.env`. */
  betterAuthSources: string[];
  /** The first line `archon version` printed, or empty when Archon could not be run. */
  archonVersionLine: string;
  /** The commit `archon version` printed on its `Git commit:` line, or empty. */
  archonCommit: string;
  /** Registered projects' `.archon/.env` files: host path, and where each is mounted here. */
  projectEnvFiles: { hostPath: string; mountedPath: string }[];
  containerName: string;
  volumeName: string;
}

/** A path under the host's Archon home, joined with the host's own separator. */
export function hostPath(facts: HostFacts, ...parts: string[]): string {
  const sep = facts.hostArchonHome.includes('\\') ? '\\' : '/';
  return [facts.hostArchonHome.replace(/[\\/]+$/, ''), ...parts].join(sep);
}

const DOCKER_NAME =/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function dockerName(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = optional(env, name) ?? fallback;
  if (!DOCKER_NAME.test(value)) {
    throw new Error(`${name} must be a Docker object name (letters, digits, '_', '.', '-'); got "${value}".`);
  }
  return value;
}

/** Reads the entry point's environment. Throws with a clear message on anything malformed. */
export function readHostFacts(env: NodeJS.ProcessEnv): HostFacts {
  const hostArchonHome = optional(env, 'ARCHON_PGSQL_HOST_HOME');
  if (hostArchonHome === undefined) {
    throw new Error('ARCHON_PGSQL_HOST_HOME is not set. Run this command through bin/archon-pgsql.');
  }
  const betterAuthSources: string[] = [];
  if (env.ARCHON_PGSQL_SHELL_BETTER_AUTH === '1') betterAuthSources.push('the shell environment');
  if (env.ARCHON_PGSQL_USER_BETTER_AUTH === '1') betterAuthSources.push('the user environment');
  const projectEnvFiles = (env.ARCHON_PGSQL_PROJECT_ENVS ?? '')
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((hostPath, index) => ({ hostPath, mountedPath: `/host/projects/${String(index)}.env` }));
  return {
    archonHome: optional(env, 'ARCHON_PGSQL_ARCHON_HOME') ?? '/archon-home',
    hostArchonHome,
    shellDatabaseUrl: optional(env, 'ARCHON_PGSQL_SHELL_DATABASE_URL'),
    userDatabaseUrl: optional(env, 'ARCHON_PGSQL_USER_DATABASE_URL'),
    betterAuthSources,
    archonVersionLine: (env.ARCHON_PGSQL_ARCHON_VERSION ?? '').trim(),
    archonCommit: (env.ARCHON_PGSQL_ARCHON_COMMIT ?? '').trim(),
    projectEnvFiles,
    containerName: dockerName(env, 'ARCHON_PGSQL_CONTAINER', 'archon-postgres'),
    volumeName: dockerName(env, 'ARCHON_PGSQL_VOLUME', 'archon-pgdata'),
  };
}
