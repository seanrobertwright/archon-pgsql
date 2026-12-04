/** How one side of the migration has changed since its recorded summary. */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { changesSince, summarizeSqlite, type SideSummary } from '../skills/archon-pgsql/src/summary';

const before: SideSummary = {
  tables: { remote_agent_messages: 2, remote_agent_workflow_runs: 1, remote_agent_schema_version: 1 },
  maxEventOrder: '7',
  latest: { remote_agent_messages: '2026-03-29T01:32:00.5Z', remote_agent_workflow_runs: '2026-04-01T10:05:00Z' },
};

describe('changesSince', () => {
  test('an unchanged side has no changes', () => {
    expect(changesSince(before, structuredClone(before))).toEqual([]);
  });

  test('names tables that gained or lost rows, tables written later, and newer events', () => {
    const now: SideSummary = {
      tables: { ...before.tables, remote_agent_messages: 5, remote_agent_codebases: 1 },
      maxEventOrder: '12',
      latest: { ...before.latest, remote_agent_workflow_runs: '2026-04-01T10:05:00.000001Z' },
    };
    expect(changesSince(before, now)).toEqual([
      'remote_agent_codebases +1 row(s)',
      'remote_agent_messages +3 row(s)',
      'remote_agent_workflow_runs rows updated',
      'workflow events up to order 12 (was 7)',
    ]);
  });

  test("ignores Archon's own schema-version bookkeeping", () => {
    const now: SideSummary = { ...before, tables: { ...before.tables, remote_agent_schema_version: 2 } };
    expect(changesSince(before, now)).toEqual([]);
  });

  test('a fraction finer than a whole second is still later', () => {
    const now: SideSummary = { ...before, latest: { ...before.latest, remote_agent_messages: '2026-03-29T01:32:01Z' } };
    expect(changesSince(before, now)).toEqual(['remote_agent_messages rows updated']);
    const earlier: SideSummary = { ...before, latest: { ...before.latest, remote_agent_messages: '2026-03-29T01:32:00Z' } };
    expect(changesSince(before, earlier)).toEqual([]);
  });
});

describe('summarizeSqlite', () => {
  test('counts rows and finds the latest timestamp whatever its format, and the highest event order', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE remote_agent_messages (id TEXT, created_at TEXT, note TEXT)');
    db.run(
      `INSERT INTO remote_agent_messages VALUES ('a', '2026-03-29 01:31:00', NULL), ('b', '2026-03-29T03:30:00+02:00', NULL),
         ('c', '2026-03-29T01:31:30Z', NULL), ('d', NULL, NULL), ('e', 'not a time', NULL)`,
    );
    db.run('CREATE TABLE remote_agent_workflow_events (id TEXT, event_order INTEGER)');
    db.run('INSERT INTO remote_agent_workflow_events VALUES (\'x\', 3), (\'y\', 11), (\'z\', NULL)');
    db.run('CREATE TABLE remote_agent_workflow_event_archive (id TEXT, event_order INTEGER)');
    db.run('INSERT INTO remote_agent_workflow_event_archive VALUES (\'w\', 40)');
    expect(summarizeSqlite(db)).toEqual({
      tables: { remote_agent_messages: 5, remote_agent_workflow_events: 3, remote_agent_workflow_event_archive: 1 },
      maxEventOrder: '40',
      latest: { remote_agent_messages: '2026-03-29T01:31:30Z' },
    });
    db.close();
  });
});
