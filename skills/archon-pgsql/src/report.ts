/**
 * The Verification report: one markdown file per Migration or Rehearsal, in its attempt folder.
 * Every failed Attempt appends one section; nothing already in the file is rewritten. The agent
 * then adds its root-cause analysis and recommended fixes under that section's headings.
 */
import { appendFile, writeFile } from 'node:fs/promises';
import type { ChecksumFailure, SampleRow } from './verify';

export const VERIFICATION_REPORT = 'verification-report.md';

export interface CountFailure {
  table: string;
  source: number;
  target: number;
}

/** A difference in what Archon itself reports from the Snapshot and from the Target (Migration only). */
export interface ArchonFailure {
  check: 'workflow runs' | 'doctor';
  /** What differs, by run id, field name or check name; never a stored value. */
  detail: string;
}

export interface VerificationFailure {
  counts: CountFailure[];
  checksums: ChecksumFailure[];
  archon?: ArchonFailure[];
}

export interface SectionContext {
  attempt: number;
  folder: string;
  archonVersion: string;
  archonCommit: string;
  skillVersion: string;
  writtenAt: string;
}

/**
 * The failure signature: which check failed in which table, and for checksums which columns and
 * whether rows went missing, then which of Archon's own reports differed. Two Attempts that fail the same way have the same signature.
 */
export function failureSignature(failure: VerificationFailure): string {
  const parts = [
    ...failure.counts.map((f) => `count:${f.table}`),
    ...failure.checksums.map((f) => {
      const what = [...f.columns];
      if (f.onlyInSource > 0) what.push('(missing in target)');
      if (f.onlyInTarget > 0) what.push('(extra in target)');
      return `checksum:${f.table}[${what.join(',')}]`;
    }),
    ...(failure.archon ?? []).map((f) => `archon:${f.check.replace(/ /g, '-')}`),
  ];
  return parts.sort().join(' ');
}

/** `text` as an inline code span, fenced so that backticks inside it survive. */
function code(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}

function value(text: string | null): string {
  return text === null ? 'NULL' : code(JSON.stringify(text));
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function sampleLine(sample: SampleRow): string {
  const key = sample.key.map((k) => `${k.column} = ${value(k.value)}`).join(', ');
  if (sample.presence === 'source only') return `- ${key}: in SQLite, missing in PostgreSQL`;
  if (sample.presence === 'target only') return `- ${key}: in PostgreSQL, not in SQLite`;
  const diffs = sample.differing.map((d) => `${d.column}: SQLite ${value(d.source)}, PostgreSQL ${value(d.target)}`);
  return `- ${key}: ${diffs.join('; ')}`;
}

function rowsSummary(f: ChecksumFailure): string {
  const parts: string[] = [];
  if (f.changed > 0) parts.push(`${String(f.changed)} row(s) differ`);
  if (f.onlyInSource > 0) parts.push(`${String(f.onlyInSource)} missing in PostgreSQL`);
  if (f.onlyInTarget > 0) parts.push(`${String(f.onlyInTarget)} only in PostgreSQL`);
  if (f.columns.length > 0) parts.push(`columns: ${f.columns.join(', ')}`);
  return parts.join('; ');
}

/** One failed Attempt's section. Sample values of credential columns are already hidden. */
export function renderSection(failure: VerificationFailure, ctx: SectionContext): string {
  const lines = [
    `## Attempt ${String(ctx.attempt)}: Verification failed`,
    '',
    `- Folder: ${ctx.folder}`,
    `- Written: ${ctx.writtenAt}`,
    `- Archon version: ${ctx.archonVersion === '' ? 'unknown' : ctx.archonVersion}`,
    `- Archon commit: ${ctx.archonCommit === '' ? 'unknown' : ctx.archonCommit}`,
    `- Skill version: ${ctx.skillVersion}`,
    `- Failure signature: ${code(failureSignature(failure))}`,
    '',
    `### Attempt ${String(ctx.attempt)}: failing tables`,
    '',
    '| Table | Check | Detail |',
    '| --- | --- | --- |',
    ...failure.counts.map(
      (f) => `| ${cell(f.table)} | row count | ${String(f.source)} rows in SQLite, ${String(f.target)} in PostgreSQL |`,
    ),
    ...failure.checksums.map((f) => `| ${cell(f.table)} | checksum | ${cell(rowsSummary(f))} |`),
    ...(failure.archon ?? []).map((f) => `| (Archon) | ${f.check} | ${cell(f.detail)} |`),
    '',
  ];
  if (failure.checksums.length > 0) {
    lines.push(`### Attempt ${String(ctx.attempt)}: sample of differing rows`, '');
    lines.push('Values are canonical text. Values of columns that may hold credentials are hidden.', '');
    for (const f of failure.checksums) {
      lines.push(`#### ${f.table}`, '', ...f.samples.map(sampleLine), '');
    }
  }
  lines.push(
    `### Attempt ${String(ctx.attempt)}: root-cause analysis`,
    '',
    '_The agent writes this._',
    '',
    `### Attempt ${String(ctx.attempt)}: recommended fixes`,
    '',
    '_The agent writes this._',
    '',
  );
  return lines.join('\n');
}

const HEADER = [
  '# Verification report',
  '',
  'Each failed Attempt of this Migration or Rehearsal adds a section below. Earlier sections are ' +
    'never rewritten.',
  '',
].join('\n');

/** Appends `section` to the report at `path`, creating the file with its header if needed. */
export async function appendSection(path: string, section: string): Promise<void> {
  try {
    await writeFile(path, HEADER, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await appendFile(path, `\n${section}`);
}
