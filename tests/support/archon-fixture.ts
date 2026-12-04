/**
 * Builds a SQLite database in a scratch Archon home with Archon 0.17.1's schema and a small set of
 * representative rows: mixed-case UUIDs, timestamps with and without a zone, JSON, 0/1 booleans,
 * unicode, NULLs and empty strings. The connection is left open with checkpoints off, like a
 * running Archon, so the live `-wal` and `-shm` files exist while the skill rehearses.
 */
import { Database } from 'bun:sqlite';
import { join } from 'node:path';

const SCHEMA = join(import.meta.dir, '..', 'fixtures', 'archon-0.17.1', 'sqlite-schema.sql');

export interface FixtureOptions {
  /** Adds a column Archon's PostgreSQL schema does not have, to cause a Schema mismatch. */
  extraColumn?: boolean;
}

const USER = '0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D';
const CODEBASE = 'b7e4c1d2-0000-4000-8000-000000000001';
const CONVERSATION = 'C0FFEE00-1111-4222-8333-444455556666';
const RUN = 'e1e2e3e4-aaaa-4bbb-8ccc-dddddddddddd';
const ITEM = 'f0f1f2f3-1234-4567-89ab-cdef01234567';
/** A stand-in credential, stored in a project env var. No report may ever contain it. */
export const FIXTURE_SECRET = 'fixture-secret-value-0123456789';

export async function buildArchonFixture(home: string, options: FixtureOptions = {}): Promise<Database> {
  const db = new Database(join(home, 'archon.db'), { create: true, strict: true });
  try {
    await fill(db, options);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

async function fill(db: Database, options: FixtureOptions): Promise<void> {
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA wal_autocheckpoint = 0');
  db.run(await Bun.file(SCHEMA).text());
  if (options.extraColumn) db.run('ALTER TABLE remote_agent_codebases ADD COLUMN legacy_note TEXT');

  db.run(
    `INSERT INTO remote_agent_schema_version (id, created_app_version, app_version, created_at, applied_at, schema_fingerprint)
     VALUES (1, '0.16.0', '0.17.1', '2026-01-01 00:00:00', '2026-11-30 12:00:00', 'sqlite-fingerprint')`,
  );
  db.run('INSERT INTO remote_agent_workflow_event_sequence (id, value) VALUES (1, 0)');
  db.query(
    `INSERT INTO remote_agent_users (id, display_name, email, role, created_at, updated_at)
     VALUES ($id, $name, NULL, 'admin', '2026-01-02 03:04:05', '2026-01-02T03:04:05.123456Z')`,
  ).run({ id: USER, name: 'Zoë 🚀 ünïcødé' });
  db.query(
    `INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd, default_branch, kind, commands, created_at, updated_at)
     VALUES ($id, 'demo', '', '/work/demo', NULL, 'repo', $commands, '2026-02-03 04:05:06', '2026-02-03 04:05:06')`,
  ).run({ id: CODEBASE, commands: '{"b":1,"a":[1,2,{"z":null,"y":"ç"}]}' });
  db.query(
    `INSERT INTO remote_agent_codebase_env_vars (id, codebase_id, key, value, created_at, updated_at)
     VALUES ('d00d0000-0000-4000-8000-000000000001', $codebase, 'API_TOKEN', $value, '2026-02-03 04:05:06', '2026-02-03 04:05:06')`,
  ).run({ codebase: CODEBASE, value: FIXTURE_SECRET });
  db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id, hidden, user_id,
       created_at, updated_at, last_activity_at)
     VALUES ($id, 'cli', 'conv-1', $codebase, 1, $user, '2026-03-29 01:30:00', '2026-03-29 01:30:00', '2026-03-29T03:30:00+02:00')`,
  ).run({ id: CONVERSATION, codebase: CODEBASE, user: USER });
  const message = db.query(
    `INSERT INTO remote_agent_messages (id, conversation_id, role, content, metadata, user_id, created_at)
     VALUES ($id, $conversation, $role, $content, $metadata, NULL, $at)`,
  );
  message.run({
    id: crypto.randomUUID(),
    conversation: CONVERSATION,
    role: 'user',
    content: 'tab\there\nnew line \\ backslash',
    metadata: null,
    at: '2026-03-29 01:31:00',
  });
  message.run({
    id: crypto.randomUUID().toUpperCase(),
    conversation: CONVERSATION,
    role: 'assistant',
    content: '',
    metadata: '{"tokens":42,"model":"日本語"}',
    at: '2026-03-29 01:32:00.5',
  });
  db.query(
    `INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message, status,
       current_step_index, metadata, started_at, last_activity_at, item_id)
     VALUES ($id, $conversation, $codebase, 'fix', 'do it', 'paused', 2, '{}', '2026-04-01 10:00:00', '2026-04-01T10:05:00Z', $item)`,
  ).run({ id: RUN, conversation: CONVERSATION, codebase: CODEBASE, item: ITEM });
  const event = db.query(
    `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_index, step_name, data, created_at)
     VALUES ($id, $run, $type, $step, 'build', $data, $at)`,
  );
  for (let i = 0; i < 3; i++) {
    event.run({ id: crypto.randomUUID(), run: RUN, type: 'node_completed', step: i, data: `{"i":${String(i)}}`, at: '2026-04-01 10:00:0' + String(i) });
  }
  db.query(
    `INSERT INTO remote_agent_item_rulings (id, item_id, text, via, created_at) VALUES ('ruling-1', $item, 'ship it', 'cli', '2026-04-02 09:00:00')`,
  ).run({ item: ITEM });
  if (options.extraColumn) db.run(`UPDATE remote_agent_codebases SET legacy_note = 'kept'`);
}

/**
 * Writes the Archon home's `server.json` as a stopped Archon leaves it: naming a process that has
 * exited and a port nothing listens on.
 */
export async function writeGoneServer(home: string): Promise<void> {
  const exited = Bun.spawn(['bun', '-e', '0']);
  await exited.exited;
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  await Bun.write(join(home, 'server.json'), JSON.stringify({ pid: exited.pid, port, host: '127.0.0.1' }));
}
