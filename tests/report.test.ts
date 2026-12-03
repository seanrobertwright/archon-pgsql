/** The Verification report: its sections, the failure signature and the append-only file. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendSection, failureSignature, renderSection, type VerificationFailure } from '../skills/archon-pgsql/src/report';
import { isSensitive } from '../skills/archon-pgsql/src/verify';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'apg-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const failure: VerificationFailure = {
  counts: [{ table: 'remote_agent_messages', source: 2, target: 1 }],
  checksums: [
    {
      table: 'remote_agent_conversations',
      onlyInSource: 0,
      onlyInTarget: 0,
      changed: 1,
      columns: ['hidden'],
      samples: [{ key: [{ column: 'id', value: 'c0ffee' }], presence: 'both', differing: [{ column: 'hidden', source: 'true', target: 'false' }] }],
    },
  ],
};

const context = {
  attempt: 2,
  folder: '/home/a/.archon/archon-pgsql/attempts/rehearsal-x',
  archonVersion: 'Archon CLI v0.17.1',
  archonCommit: 'abc',
  skillVersion: 'src-0123456789abcdef',
  writtenAt: '2026-12-03T00:00:00.000Z',
};

test('the signature names the check, the table and the columns, independent of order', () => {
  const signature = failureSignature(failure);
  expect(signature).toBe('checksum:remote_agent_conversations[hidden] count:remote_agent_messages');
  expect(failureSignature({ counts: [...failure.counts].reverse(), checksums: [...failure.checksums].reverse() })).toBe(signature);
});

test('a section names the Attempt, the failing tables, the sample and the signature, with headings for the agent', () => {
  const section = renderSection(failure, context);
  expect(section).toContain('## Attempt 2: Verification failed');
  expect(section).toContain('| remote_agent_messages | row count | 2 rows in SQLite, 1 in PostgreSQL |');
  expect(section).toContain('| remote_agent_conversations | checksum | 1 row(s) differ; columns: hidden |');
  expect(section).toContain('- id = `"c0ffee"`: hidden: SQLite `"true"`, PostgreSQL `"false"`');
  expect(section).toContain('Failure signature: `checksum:remote_agent_conversations[hidden] count:remote_agent_messages`');
  expect(section).toContain('### Attempt 2: root-cause analysis');
  expect(section).toContain('### Attempt 2: recommended fixes');
});

test('later sections are appended, never written over earlier ones', async () => {
  const path = join(dir, 'verification-report.md');
  await appendSection(path, renderSection(failure, { ...context, attempt: 1 }));
  // The agent adds its analysis to the first section.
  await Bun.write(path, `${await Bun.file(path).text()}\nThe agent's analysis.\n`);
  await appendSection(path, renderSection(failure, context));
  const report = await Bun.file(path).text();
  expect(report.match(/^# Verification report$/gm)?.length).toBe(1);
  const first = report.indexOf('## Attempt 1:');
  const analysis = report.indexOf("The agent's analysis.");
  const second = report.indexOf('## Attempt 2:');
  expect(first).toBeGreaterThan(0);
  expect(analysis).toBeGreaterThan(first);
  expect(second).toBeGreaterThan(analysis);
});

test('credential-like columns and tables are sensitive', () => {
  expect(isSensitive('remote_agent_codebase_env_vars', 'key')).toBe(true);
  expect(isSensitive('remote_agent_user_github_tokens', 'id')).toBe(true);
  expect(isSensitive('remote_agent_auth_account', 'password')).toBe(true);
  expect(isSensitive('remote_agent_user_provider_keys', 'kind')).toBe(true);
  expect(isSensitive('remote_agent_sessions', 'refresh_token')).toBe(true);
  expect(isSensitive('remote_agent_conversations', 'hidden')).toBe(false);
});

test("a Migration's Archon-level failures enter the signature and the table, without values", () => {
  const archon: VerificationFailure = {
    counts: [],
    checksums: [],
    archon: [
      { check: 'workflow runs', detail: '1 run(s) differ (fields: status)' },
      { check: 'doctor', detail: 'Database: ✓ on SQLite, ✗ on PostgreSQL' },
    ],
  };
  expect(failureSignature(archon)).toBe('archon:doctor archon:workflow-runs');
  const section = renderSection(archon, context);
  expect(section).toContain('| (Archon) | workflow runs | 1 run(s) differ (fields: status) |');
  expect(section).toContain('| (Archon) | doctor | Database: ✓ on SQLite, ✗ on PostgreSQL |');
});
