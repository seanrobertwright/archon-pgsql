/**
 * Installs a real Archon release for the fixture matrix: downloads the CLI binary for this
 * platform from the release's GitHub assets, checks it against the release's `checksums.txt`, and
 * keeps it in a cache folder. No token is sent, so the public download URLs need no credentials.
 */
import { chmod, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

const RELEASES = 'https://github.com/coleam00/Archon/releases/download';
const DOWNLOAD_TIMEOUT_MS = 300_000;

/** Parses an Archon release version such as `0.17.2`; throws on anything else. */
export function parseReleaseVersion(value: string | undefined): string {
  if (value === undefined || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) {
    throw new Error(`An Archon release version must look like 0.17.2; got "${String(value)}".`);
  }
  return value;
}

/** The release asset name of the Archon CLI for this platform. */
export function archonAssetName(platform: string = process.platform, arch: string = process.arch): string {
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : undefined;
  if (platform === 'win32' && cpu === 'x64') return 'archon-windows-x64.exe';
  if ((platform === 'linux' || platform === 'darwin') && cpu) return `archon-${platform}-${cpu}`;
  throw new Error(`Archon publishes no release binary for ${platform}-${arch}.`);
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${String(response.status)}.`);
  return new Uint8Array(await response.arrayBuffer());
}

/** The sha256 that `checksums.txt` lists for `asset`, or undefined when it lists none. */
export function checksumFor(checksums: string, asset: string): string | undefined {
  for (const line of checksums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (match?.[2] === asset) return match[1];
  }
  return undefined;
}

/**
 * Returns the path of Archon `version`'s CLI binary under `cacheDir`, downloading and verifying it
 * first when the cache does not hold it yet.
 */
export async function installArchon(version: string, cacheDir: string): Promise<string> {
  const release = parseReleaseVersion(version);
  const asset = archonAssetName();
  const dir = join(cacheDir, `archon-${release}`);
  const bin = join(dir, asset);
  if (await Bun.file(bin).exists()) return bin;

  await mkdir(dir, { recursive: true });
  const base = `${RELEASES}/v${release}`;
  const checksums = new TextDecoder().decode(await download(`${base}/checksums.txt`));
  const expected = checksumFor(checksums, asset);
  if (!expected) throw new Error(`Archon ${release}'s checksums.txt lists no ${asset}.`);
  const bytes = await download(`${base}/${asset}`);
  const actual = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new Error(`Archon ${release}'s ${asset} has sha256 ${actual}, but checksums.txt lists ${expected}.`);
  }
  const partial = `${bin}.partial`;
  await Bun.write(partial, bytes);
  await chmod(partial, 0o755);
  await rename(partial, bin);
  return bin;
}
