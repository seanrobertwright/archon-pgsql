/**
 * The load against a real PostgreSQL holding Archon 0.17.1's schema: the rows that arrive, and
 * the sequences afterwards. The Rehearsal drops its database, so the CLI tests cannot look at
 * these; this test runs the same plan and load on a database it keeps.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { SQL } from 'bun';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planCopy } from '../skills/archon-pgsql/src/plan';
import { openSnapshot, readSourceSchema } from '../skills/archon-pgsql/src/source';
import { loadTable, readTargetSchema, resetSequences } from '../skills/archon-pgsql/src/target';
import { buildArchonFixture } from './support/archon-fixture';
import { startPostgres, type TestPostgres } from './support/postgres';

const TIMEOUT_MS = 120_000;

async function first(query: PromiseLike<unknown[]>): Promise<unknown> {
  return (await query)[0];
}
let pg: TestPostgres;
let sql: SQL;
let home: string;
let source: Database;

beforeAll(async () => {
  pg = await startPostgres('load');
  sql = new SQL({ url: pg.url, max: 1 });
  const schema = await Bun.file(join(import.meta.dir, 'fixtures', 'archon-0.17.1', 'postgres-schema.sql')).text();
  await sql.unsafe(schema).simple();
  await sql`INSERT INTO remote_agent_schema_version (id, created_app_version, app_version) VALUES (1, 'x', 'x')`;
  home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  (await buildArchonFixture(home)).close();
  source = openSnapshot(join(home, 'archon.db'));

  const plan = planCopy(readSourceSchema(source), await readTargetSchema(sql));
  expect(plan.mismatches).toEqual([]);
  for (const table of plan.tables) await loadTable(sql, source, table);
  await resetSequences(sql);
  await sql`SET TimeZone = 'UTC'`;
}, TIMEOUT_MS);

afterAll(async () => {
  source.close();
  await sql.close();
  await pg.stop();
  await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

test('converts values by column type', async () => {
  const user = await first(sql`SELECT id::text, display_name, email, created_at::text FROM remote_agent_users`);
  expect(user).toEqual({
    id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    display_name: 'Zoë 🚀 ünïcødé',
    email: null,
    created_at: '2026-01-02 03:04:05+00',
  });
  const codebase = await first(sql`SELECT repository_url, default_branch, commands FROM remote_agent_codebases`);
  expect(codebase).toEqual({ repository_url: '', default_branch: null, commands: { a: [1, 2, { y: 'ç', z: null }], b: 1 } });
  const conversation = await first(sql`SELECT hidden, created_at::text, last_activity_at::text FROM remote_agent_conversations`);
  expect(conversation).toEqual({
    hidden: true,
    created_at: '2026-03-29 01:30:00',
    last_activity_at: '2026-03-29 01:30:00+00',
  });
  const messages: unknown = await sql`SELECT content, metadata FROM remote_agent_messages ORDER BY created_at`;
  expect(messages).toEqual([
    { content: 'tab\there\nnew line \\ backslash', metadata: null },
    { content: '', metadata: { model: '日本語', tokens: 42 } },
  ]);
});

test('replaces the rows Archon seeded with the copied ones', async () => {
  const version = await first(sql`SELECT created_app_version, schema_fingerprint FROM remote_agent_schema_version`);
  expect(version).toEqual({ created_app_version: '0.16.0', schema_fingerprint: 'sqlite-fingerprint' });
});

test('sets every sequence to its copied maximum, and new events continue after the copied ones', async () => {
  const seq = await first(sql`SELECT last_value::text, is_called FROM remote_agent_workflow_events_event_order_seq`);
  expect(seq).toEqual({ last_value: '3', is_called: true });
  const highWater = await first(sql`SELECT value::text FROM remote_agent_workflow_event_sequence`);
  expect(highWater).toEqual({ value: '3' });
  const rulings = await first(sql`SELECT last_value::text, is_called FROM remote_agent_item_rulings_seq_seq`);
  expect(rulings).toEqual({ last_value: '1', is_called: true });
  const unused = await first(sql`SELECT last_value::text, is_called FROM remote_agent_item_links_seq_seq`);
  expect(unused).toEqual({ last_value: '1', is_called: false });

  const run = await first(sql`SELECT id FROM remote_agent_workflow_runs`);
  await sql.begin(async (tx) => {
    await tx`INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type)
             VALUES (gen_random_uuid(), ${(run as { id: string }).id}, 'node_started')`;
  });
  const latest = await first(sql`SELECT max(event_order)::text AS m FROM remote_agent_workflow_events`);
  // The column default reserves one value and Archon's deferred trigger draws the next.
  expect(Number((latest as { m: string }).m)).toBeGreaterThan(3);
});
