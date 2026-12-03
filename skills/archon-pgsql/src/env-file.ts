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
