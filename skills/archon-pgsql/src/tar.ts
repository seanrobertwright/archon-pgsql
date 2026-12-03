/** One entry of a tar archive: a directory when `content` is omitted, otherwise a regular file. */
export interface TarEntry {
  name: string;
  mode: number;
  uid: number;
  gid: number;
  content?: Uint8Array;
}

const BLOCK = 512;

/** Builds an uncompressed ustar archive holding `entries`, in the order given. */
export function buildTar(entries: TarEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const content = entry.content ?? new Uint8Array(0);
    parts.push(header(entry, content.length));
    if (content.length > 0) {
      const padded = new Uint8Array(Math.ceil(content.length / BLOCK) * BLOCK);
      padded.set(content);
      parts.push(padded);
    }
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function header(entry: TarEntry, size: number): Uint8Array {
  if (entry.name.length > 100) throw new Error(`tar entry name too long: ${entry.name}`);
  const block = new Uint8Array(BLOCK);
  const put = (offset: number, text: string): void => {
    block.set(new TextEncoder().encode(text), offset);
  };
  const octal = (value: number, width: number): string =>
    value.toString(8).padStart(width - 1, '0') + '\0';
  const isDir = entry.content === undefined;
  put(0, entry.name);
  put(100, octal(entry.mode, 8));
  put(108, octal(entry.uid, 8));
  put(116, octal(entry.gid, 8));
  put(124, octal(size, 12));
  put(136, octal(Math.floor(Date.now() / 1000), 12));
  put(148, '        ');
  put(156, isDir ? '5' : '0');
  put(257, 'ustar\0');
  put(263, '00');
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  put(148, checksum.toString(8).padStart(6, '0') + '\0 ');
  return block;
}
