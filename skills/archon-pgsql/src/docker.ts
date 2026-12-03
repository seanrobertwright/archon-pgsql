/**
 * A minimal Docker Engine API client over the daemon's Unix socket, which the entry point mounts
 * into the CLI container. It covers only the calls the skill makes.
 */

const SOCKET_PATH = '/var/run/docker.sock';
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ContainerInfo {
  id: string;
  labels: Record<string, string>;
  running: boolean;
  /** The host port bound to the container's 5432/tcp, or undefined when none is bound. */
  hostPort: number | undefined;
}

export interface VolumeInfo {
  labels: Record<string, string>;
}

export interface ContainerSpec {
  image: string;
  cmd: string[];
  env: string[];
  labels: Record<string, string>;
  volume: string;
  volumeTarget: string;
  hostIp: string;
  hostPort: number;
}

interface RequestOptions {
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
}

async function request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  let body: string | Uint8Array | undefined;
  if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/octet-stream';
    body = options.body;
  }
  return fetch(`http://docker${path}`, {
    method,
    headers,
    body,
    unix: SOCKET_PATH,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function failure(response: Response, action: string): Promise<DockerApiError> {
  const text = await response.text();
  let message = text.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && typeof parsed.message === 'string') message = parsed.message;
  } catch {
    // Not JSON; keep the raw text.
  }
  return new DockerApiError(response.status, `${action} failed (HTTP ${String(response.status)}): ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function labelsOf(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const labels: Record<string, string> = {};
  for (const [key, label] of Object.entries(value)) {
    if (typeof label === 'string') labels[key] = label;
  }
  return labels;
}

function hostPortOf(hostConfig: unknown): number | undefined {
  if (!isRecord(hostConfig) || !isRecord(hostConfig.PortBindings)) return undefined;
  const bindings = hostConfig.PortBindings['5432/tcp'];
  if (!Array.isArray(bindings)) return undefined;
  const first: unknown = bindings[0];
  if (!isRecord(first) || typeof first.HostPort !== 'string') return undefined;
  const port = Number.parseInt(first.HostPort, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** The daemon answers at all. */
export async function ping(): Promise<void> {
  const response = await request('GET', '/_ping');
  if (!response.ok) throw await failure(response, 'Docker ping');
  await response.text();
}

/** The container named `name`, or null when there is none. */
export async function inspectContainer(name: string): Promise<ContainerInfo | null> {
  const response = await request('GET', `/containers/${encodeURIComponent(name)}/json`);
  if (response.status === 404) {
    await response.text();
    return null;
  }
  if (!response.ok) throw await failure(response, `Inspecting container ${name}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.Id !== 'string') {
    throw new Error(`Docker returned an unexpected description of container ${name}`);
  }
  const config = isRecord(body.Config) ? body.Config : {};
  const state = isRecord(body.State) ? body.State : {};
  return {
    id: body.Id,
    labels: labelsOf(config.Labels),
    running: state.Running === true,
    hostPort: hostPortOf(body.HostConfig),
  };
}

/** The volume named `name`, or null when there is none. */
export async function inspectVolume(name: string): Promise<VolumeInfo | null> {
  const response = await request('GET', `/volumes/${encodeURIComponent(name)}`);
  if (response.status === 404) {
    await response.text();
    return null;
  }
  if (!response.ok) throw await failure(response, `Inspecting volume ${name}`);
  const body: unknown = await response.json();
  return { labels: labelsOf(isRecord(body) ? body.Labels : undefined) };
}

export async function createVolume(name: string, labels: Record<string, string>): Promise<void> {
  const response = await request('POST', '/volumes/create', { json: { Name: name, Labels: labels } });
  if (!response.ok) throw await failure(response, `Creating volume ${name}`);
  await response.text();
}

/** Pulls `image` unless the daemon already has it. */
export async function ensureImage(image: string): Promise<void> {
  const inspect = await request('GET', `/images/${encodeURIComponent(image)}/json`);
  await inspect.text();
  if (inspect.ok) return;
  if (inspect.status !== 404) throw new DockerApiError(inspect.status, `Inspecting image ${image} failed`);
  const response = await request('POST', `/images/create?fromImage=${encodeURIComponent(image)}`);
  if (!response.ok) throw await failure(response, `Pulling ${image}`);
  // The pull streams JSON progress lines; an error arrives as a line with an "error" field.
  for (const line of (await response.text()).split('\n')) {
    if (line.trim() === '') continue;
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed) && typeof parsed.error === 'string') {
      throw new Error(`Pulling ${image} failed: ${parsed.error}`);
    }
  }
}

/** Creates a stopped container and returns its id. */
export async function createContainer(name: string, spec: ContainerSpec): Promise<string> {
  const response = await request('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
    json: {
      Image: spec.image,
      Cmd: spec.cmd,
      Env: spec.env,
      Labels: spec.labels,
      ExposedPorts: { '5432/tcp': {} },
      HostConfig: {
        Binds: [`${spec.volume}:${spec.volumeTarget}`],
        PortBindings: { '5432/tcp': [{ HostIp: spec.hostIp, HostPort: String(spec.hostPort) }] },
        RestartPolicy: { Name: 'unless-stopped' },
      },
    },
  });
  if (!response.ok) throw await failure(response, `Creating container ${name}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.Id !== 'string') throw new Error('Docker did not return a container id');
  return body.Id;
}

/** Extracts the tar archive `tar` into `path` inside container `id`. */
export async function putArchive(id: string, path: string, tar: Uint8Array): Promise<void> {
  const response = await request('PUT', `/containers/${id}/archive?path=${encodeURIComponent(path)}`, {
    body: tar,
    contentType: 'application/x-tar',
  });
  if (!response.ok) throw await failure(response, 'Copying files into the container');
  await response.text();
}

export async function startContainer(id: string): Promise<void> {
  const response = await request('POST', `/containers/${id}/start`);
  // 304 means it is already running.
  if (!response.ok && response.status !== 304) throw await failure(response, 'Starting the container');
  await response.text();
}

export async function removeContainer(id: string): Promise<void> {
  const response = await request('DELETE', `/containers/${id}?force=true`);
  if (!response.ok && response.status !== 404) throw await failure(response, 'Removing the container');
  await response.text();
}

/** Runs `cmd` inside running container `id` and returns its exit code. */
export async function execExitCode(id: string, cmd: string[]): Promise<number> {
  const create = await request('POST', `/containers/${id}/exec`, {
    json: { Cmd: cmd, AttachStdout: false, AttachStderr: false },
  });
  if (!create.ok) throw await failure(create, 'Creating an exec');
  const created: unknown = await create.json();
  if (!isRecord(created) || typeof created.Id !== 'string') throw new Error('Docker did not return an exec id');
  const execId = created.Id;
  const start = await request('POST', `/exec/${execId}/start`, { json: { Detach: true } });
  if (!start.ok) throw await failure(start, 'Starting an exec');
  await start.text();
  for (;;) {
    const inspect = await request('GET', `/exec/${execId}/json`);
    if (!inspect.ok) throw await failure(inspect, 'Inspecting an exec');
    const state: unknown = await inspect.json();
    if (isRecord(state) && state.Running === false && typeof state.ExitCode === 'number') return state.ExitCode;
    await Bun.sleep(200);
  }
}
