/**
 * The skill version: a digest of the skill's own code, so that a Rehearsal passed with one version
 * of the conversion and mapping code says nothing about another.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** `src-<16 hex digits>`: SHA-256 over the name and bytes of every `.ts` file in `dir`, by name. */
export async function skillVersion(dir: string = import.meta.dir): Promise<string> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.ts')).sort();
  const hasher = new Bun.CryptoHasher('sha256');
  for (const name of names) {
    hasher.update(`${name}\0`);
    hasher.update(await Bun.file(join(dir, name)).bytes());
    hasher.update('\0');
  }
  return `src-${hasher.digest('hex').slice(0, 16)}`;
}
