/**
 * Reads dotenv-style text into a map. A later assignment to the same key replaces an earlier one.
 * Blank lines, `#` comments and lines that are not assignments are skipped. An optional `export `
 * prefix is accepted. Matching single or double quotes around a value are removed, and any value
 * loses a trailing ` # comment`.
 */
export function parseEnvFile(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key = '', value = ''] = match;
    vars.set(key, unquote(value));
  }
  return vars;
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(value);
  if (quoted) return quoted[2] ?? '';
  return value.replace(/\s+#.*$/, '').trim();
}

/** The value of `key` in the env file at `path`, or undefined when the file or the key is absent. */
export async function readEnvFileValue(path: string, key: string): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return parseEnvFile(await file.text()).get(key);
}

/** One line of an env file and the terminator that followed it: `\n`, `\r\n`, or none at the end. */
interface EnvLine {
  text: string;
  eol: string;
}

/** A UTF-8 byte-order mark, as it reads when every byte is one character. */
const LATIN1_BOM = 'ï»¿';
const DATABASE_URL_LINE = new RegExp(`^((?:${LATIN1_BOM})?\\s*(?:export\\s+)?DATABASE_URL\\s*=)`);

/**
 * An env file held as text in which every byte is one character (latin1), so that writing it
 * back reproduces every byte, whatever the encoding, line endings or trailing newline.
 */
export class EnvText {
  private constructor(private readonly lines: EnvLine[]) {}

  static fromBytes(bytes: Uint8Array): EnvText {
    const text = Buffer.from(bytes).toString('latin1');
    const lines = (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((raw) => {
      if (raw.endsWith('\r\n')) return { text: raw.slice(0, -2), eol: '\r\n' };
      if (raw.endsWith('\n')) return { text: raw.slice(0, -1), eol: '\n' };
      return { text: raw, eol: '' };
    });
    return new EnvText(lines);
  }

  toBytes(): Uint8Array {
    return Buffer.from(this.lines.map((line) => line.text + line.eol).join(''), 'latin1');
  }

  /** The indexes of the lines that assign `DATABASE_URL`, commented-out lines excluded. */
  private databaseUrlIndexes(): number[] {
    return this.lines.flatMap((line, index) => (DATABASE_URL_LINE.test(line.text) ? [index] : []));
  }

  /** How many lines assign `DATABASE_URL`. */
  databaseUrlLineCount(): number {
    return this.databaseUrlIndexes().length;
  }

  /** The one line that assigns `DATABASE_URL`, without its terminator, or null when there is none. */
  databaseUrlLine(): string | null {
    const [index, extra] = this.databaseUrlIndexes();
    if (extra !== undefined) throw new Error('more than one line assigns DATABASE_URL');
    return index === undefined ? null : (this.lines[index]?.text ?? null);
  }

  /**
   * Sets the `DATABASE_URL` line's value to `value`, keeping what precedes the `=`, or appends a
   * new line when there is none. An appended line takes the file's line ending; when the file had
   * no trailing newline, it still has none afterwards.
   */
  setDatabaseUrl(value: string): void {
    this.replaceDatabaseUrlLine((prefix) => `${prefix}${value}`, `DATABASE_URL=${value}`);
  }

  /** Replaces the `DATABASE_URL` line's text with `text` exactly, or appends it when there is none. */
  restoreDatabaseUrlLine(text: string): void {
    this.replaceDatabaseUrlLine(() => text, text);
  }

  private replaceDatabaseUrlLine(replace: (prefix: string) => string, append: string): void {
    const [index, extra] = this.databaseUrlIndexes();
    if (extra !== undefined) throw new Error('more than one line assigns DATABASE_URL');
    const line = index === undefined ? undefined : this.lines[index];
    if (line) {
      line.text = replace(DATABASE_URL_LINE.exec(line.text)?.[1] ?? '');
      return;
    }
    const last = this.lines.at(-1);
    const eol = this.lines.some((l) => l.eol === '\r\n') ? '\r\n' : '\n';
    if (last && last.eol === '') {
      last.eol = eol;
      this.lines.push({ text: append, eol: '' });
    } else {
      this.lines.push({ text: append, eol });
    }
  }

  /**
   * Removes the `DATABASE_URL` line. When it was the last line and had no terminator, the line
   * before it loses its terminator too, undoing what `setDatabaseUrl` did on appending.
   */
  removeDatabaseUrlLine(): void {
    const [index, extra] = this.databaseUrlIndexes();
    if (extra !== undefined) throw new Error('more than one line assigns DATABASE_URL');
    if (index === undefined) return;
    const [removed] = this.lines.splice(index, 1);
    const previous = this.lines[index - 1];
    if (removed?.eol === '' && index === this.lines.length && previous) previous.eol = '';
  }

  isEmpty(): boolean {
    return this.lines.length === 0;
  }
}

/** The value a `DATABASE_URL` line assigns, unquoted and without a trailing comment. */
export function databaseUrlValue(line: string): string {
  return parseEnvFile(line.startsWith(LATIN1_BOM) ? line.slice(LATIN1_BOM.length) : line).get('DATABASE_URL') ?? '';
}
