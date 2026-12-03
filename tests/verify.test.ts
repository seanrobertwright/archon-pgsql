/**
 * The content checksums against a real PostgreSQL holding Archon 0.17.1's schema: a clean copy
 * matches in every table, and a changed value is caught, located and sampled without showing a
 * credential, even though every row count still matches.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { SQL } from 'bun';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planCopy, type TablePlan } from '../skills/archon-pgsql/src/plan';
import { openSnapshot, readSourceSchema } from '../skills/archon-pgsql/src/source';
import { loadTable, readTargetSchema } from '../skills/archon-pgsql/src/target';
import { compareChecksums } from '../skills/archon-pgsql/src/verify';
import { buildArchonFixture, FIXTURE_SECRET } from './support/archon-fixture';
import { startPostgres, type TestPostgres } from './support/postgres';

const TIMEOUT_MS = 120_000;
let pg: TestPostgres;
let sql: SQL;
let home: string;
let source: Database;
let tables: TablePlan[];

beforeAll(async () => {
  pg = await startPostgres('verify');
  sql = new SQL({ url: pg.url, max: 1 });
  const schema = await Bun.file(join(import.meta.dir, 'fixtures', 'archon-0.17.1', 'postgres-schema.sql')).text();
  await sql.unsafe(schema).simple();
  home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  (await buildArchonFixture(home)).close();
  source = openSnapshot(join(home, 'archon.db'));
  const plan = planCopy(readSourceSchema(source), await readTargetSchema(sql));
  expect(plan.mismatches).toEqual([]);
  tables = plan.tables;
  for (const table of tables) await loadTable(sql, source, table);
}, TIMEOUT_MS);

afterAll(async () => {
  source.close();
  await sql.close();
  await pg.stop();
  await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

test('orders rows by the primary key, or by every column when a table has none', () => {
  const keyOf = (name: string): string[] | undefined => tables.find((t) => t.table === name)?.key;
  expect(keyOf('remote_agent_messages')).toEqual(['id']);
  expect(keyOf('remote_agent_workflow_run_node_sessions')).toEqual(['workflow_run_id', 'node_id']);
  const archive = tables.find((t) => t.table === 'remote_agent_workflow_event_archive');
  expect(archive?.key).toEqual(archive?.columns.map((c) => c.name));
});

test('a clean copy has the same checksum in every table', async () => {
  const result = await compareChecksums(source, sql, tables);
  expect(result.failures).toEqual([]);
  expect(result.checksums.length).toBe(tables.length);
  for (const checksum of result.checksums) expect(checksum.target).toBe(checksum.source);
});

test('a changed value fails the checksum of its table only, and the sample hides credentials', async () => {
  await sql`UPDATE remote_agent_conversations SET hidden = NOT hidden`;
  await sql`UPDATE remote_agent_codebase_env_vars SET value = value || 'x'`;
  await sql`DELETE FROM remote_agent_item_rulings`;
  try {
    const result = await compareChecksums(source, sql, tables);
    const failed = Object.fromEntries(result.failures.map((f) => [f.table, f]));
    expect(Object.keys(failed).sort()).toEqual([
      'remote_agent_codebase_env_vars',
      'remote_agent_conversations',
      'remote_agent_item_rulings',
    ]);

    const conversation = failed.remote_agent_conversations;
    expect(conversation?.changed).toBe(1);
    expect(conversation?.columns).toEqual(['hidden']);
    expect(conversation?.samples).toEqual([
      {
        key: [{ column: 'id', value: 'c0ffee00-1111-4222-8333-444455556666' }],
        presence: 'both',
        differing: [{ column: 'hidden', source: 'true', target: 'false' }],
      },
    ]);

    const rulings = failed.remote_agent_item_rulings;
    expect(rulings?.onlyInSource).toBe(1);
    expect(rulings?.samples[0]?.presence).toBe('source only');

    const envVars = failed.remote_agent_codebase_env_vars;
    expect(envVars?.columns).toEqual(['value']);
    expect(JSON.stringify(envVars)).not.toContain(FIXTURE_SECRET);
    expect(envVars?.samples[0]?.differing[0]?.source).toMatch(/^\(hidden: \d+ characters\)$/);
  } finally {
    // Put the rows back for any test that runs after this one.
    for (const table of tables) await loadTable(sql, source, table);
  }
});
