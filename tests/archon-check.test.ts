/** The Archon-level comparison of a Migration: `archon workflow runs --json` and `archon doctor`. */
import { describe, expect, test } from 'bun:test';
import { compareDoctor, compareRuns, runningRuns } from '../skills/archon-pgsql/src/archon-check';

const RUN_A = 'e1e2e3e4-aaaa-4bbb-8ccc-dddddddddddd';
const RUN_B = 'f1e2e3e4-aaaa-4bbb-8ccc-dddddddddddd';

function runs(list: Record<string, unknown>[], counts: Record<string, number> = { all: list.length }): string {
  return JSON.stringify({ runs: list, total: list.length, counts }, null, 2);
}

describe('compareRuns', () => {
  test('the same runs in another order, with case, zone and JSON-text differences, are the same', () => {
    const sqlite = runs([
      { id: RUN_A.toUpperCase(), status: 'paused', started_at: '2026-04-01 10:00:00', metadata: '{"b":1,"a":2}' },
      { id: RUN_B, status: 'completed', started_at: '2026-04-01T12:00:00+02:00', metadata: null },
    ]);
    const pg = runs([
      { id: RUN_B, status: 'completed', started_at: '2026-04-01T10:00:00.000Z', metadata: null },
      { id: RUN_A, status: 'paused', started_at: '2026-04-01T10:00:00Z', metadata: { a: 2, b: 1 } },
    ]);
    expect(compareRuns(sqlite, pg)).toBeNull();
  });

  test("an id of 32 hex digits, as Archon's SQLite defaults make it, matches its dashed PostgreSQL form", () => {
    const bare = '9db29f49a096d5d046778f7b8768791c';
    const dashed = '9db29f49-a096-d5d0-4677-8f7b8768791c';
    const sqlite = runs([{ id: bare.toUpperCase(), codebase_id: bare, status: 'paused' }]);
    const pg = runs([{ id: dashed, codebase_id: dashed, status: 'paused' }]);
    expect(compareRuns(sqlite, pg)).toBeNull();
  });

  test('names the differing fields and runs, never the values', () => {
    const sqlite = runs([{ id: RUN_A, status: 'paused', user_message: 'secret words' }]);
    const pg = runs([{ id: RUN_A, status: 'failed', user_message: 'other words' }]);
    const detail = compareRuns(sqlite, pg);
    expect(detail).toContain('1 run(s) differ (fields: status, user_message)');
    expect(detail).toContain(RUN_A);
    expect(detail).not.toContain('secret');
    expect(detail).not.toContain('paused');
  });

  test('reports runs on one side only and differing counts', () => {
    const detail = compareRuns(runs([{ id: RUN_A }, { id: RUN_B }], { all: 2 }), runs([{ id: RUN_A }], { all: 1 }));
    expect(detail).toContain('1 run(s) only in SQLite');
    expect(detail).toContain('counts differ');
  });

  test('ignores log lines before the JSON and fails on output that is not a run list', () => {
    expect(compareRuns(`{"level":30,"msg":"x"}\n${runs([])}`, runs([]))).toBeNull();
    expect(compareRuns('not json', runs([]))).toContain('SQLite');
  });
});

describe('compareDoctor', () => {
  const ok = [
    'archon doctor — verifying your setup',
    '',
    '✓ Config files: valid (default assistant: claude)',
    '✓ Database: reachable (sqlite); schema created by 0.11.1, last applied by dev',
    '○ Slack: no SLACK_BOT_TOKEN set',
    '✓ Workspace: /tmp/a is writable',
    '',
    'All checks passed.',
  ].join('\n');

  test('the same checks with the same results are the same, whatever the detail text', () => {
    const pg = ok.replace('reachable (sqlite); schema created by 0.11.1', 'reachable (postgresql)').replace('/tmp/a', '/tmp/b');
    expect(compareDoctor(ok, 0, pg, 0)).toBeNull();
  });

  test('names a check whose result differs, and a different exit code', () => {
    const pg = ok.replace('✓ Database', '✗ Database');
    expect(compareDoctor(ok, 0, pg, 1)).toBe('Database: ✓ on SQLite, ✗ on PostgreSQL; exit code 0 on SQLite, 1 on PostgreSQL');
  });

  test('tells apart checks that share a name, as Archon prints them per provider', () => {
    const lines = ['✓ codex: Codex binary: ok', '✓ codex: Codex setup environment: ok', '✓ Database: reachable'].join('\n');
    const pg = lines.replace('✓ codex: Codex setup', '✗ codex: Codex setup');
    expect(compareDoctor(lines, 0, pg, 0)).toBe('codex (2): ✓ on SQLite, ✗ on PostgreSQL');
  });

  test('fails when PostgreSQL does not report its database reachable, or prints no checks', () => {
    const bothBad = ok.replace('✓ Database', '✗ Database');
    expect(compareDoctor(bothBad, 0, bothBad, 0)).toBe('Database: ✗ on PostgreSQL');
    expect(compareDoctor(ok, 0, 'crashed', 1)).toContain('printed no checks on PostgreSQL');
  });
});

describe('runningRuns', () => {
  test('lists only running runs and refuses output that is not a run list', () => {
    const text = runs([
      { id: RUN_A, status: 'running', workflow_name: 'fix', started_at: '2026-04-01 10:00:00' },
      { id: RUN_B, status: 'paused', workflow_name: 'plan' },
    ]);
    expect(runningRuns(text)).toEqual([{ id: RUN_A, workflow: 'fix', startedAt: '2026-04-01 10:00:00' }]);
    expect(runningRuns('')).toBeUndefined();
  });
});
