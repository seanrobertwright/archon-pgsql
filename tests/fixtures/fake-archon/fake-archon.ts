/**
 * Stands in for the installed Archon in CLI-seam tests, so they need no Archon on the host. It
 * answers the commands the skill's entry point runs:
 *
 * - `version`: prints the lines `archon version` prints for Archon 0.17.1.
 * - `project list`: with DATABASE_URL set, does what Archon 0.17.1 does when it opens a PostgreSQL
 *   database: applies its bundled schema (vendored in ../archon-0.17.1) and records the schema
 *   version row. Then prints that no projects are registered.
 * - `workflow runs --all --json [--status <status>]`: lists the workflow runs, from PostgreSQL
 *   when DATABASE_URL is set, otherwise from `archon.db` in ARCHON_HOME. As Archon does, it prints
 *   each backend's values as that backend returns them: text timestamps and JSON text from SQLite,
 *   typed values from PostgreSQL.
 * - `doctor`: checks that the database answers and prints a short report in Archon's format.
 */
import { Database } from 'bun:sqlite';
import { SQL } from 'bun';
import { join } from 'node:path';

const args = Bun.argv.slice(2);
const [command, sub] = args;
const url = process.env.DATABASE_URL ?? '';
const home = process.env.ARCHON_HOME ?? '';

function option(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const RUN_COLUMNS = 'id, workflow_name, status, user_message, metadata, started_at, completed_at';

async function listRuns(status: string | undefined): Promise<Record<string, unknown>[]> {
  if (url !== '') {
    const sql = new SQL({ url, max: 1, connectionTimeout: 10 });
    try {
      return status === undefined
        ? await sql.unsafe(`SELECT ${RUN_COLUMNS} FROM remote_agent_workflow_runs ORDER BY started_at DESC, id`)
        : await sql.unsafe(`SELECT ${RUN_COLUMNS} FROM remote_agent_workflow_runs WHERE status = $1 ORDER BY started_at DESC, id`, [status]);
    } finally {
      await sql.close();
    }
  }
  const db = new Database(join(home, 'archon.db'), { readonly: true });
  try {
    const where = status === undefined ? '' : ' WHERE status = ?';
    const params = status === undefined ? [] : [status];
    return db.query(`SELECT ${RUN_COLUMNS} FROM remote_agent_workflow_runs${where} ORDER BY started_at DESC, id`).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

if (command === 'version') {
  console.log('Archon CLI v0.17.1\n  Platform: test\n  Build: source (bun)\n  Git commit: 4bc397da7');
  process.exit(0);
}

if (command === 'project' && sub === 'list') {
  if (url !== '') {
    const schema = await Bun.file(join(import.meta.dir, '..', 'archon-0.17.1', 'postgres-schema.sql')).text();
    const sql = new SQL({ url, max: 1, connectionTimeout: 10 });
    await sql.unsafe(schema).simple();
    await sql`INSERT INTO remote_agent_schema_version (id, created_app_version, app_version)
              VALUES (1, '0.17.1', '0.17.1') ON CONFLICT (id) DO NOTHING`;
    await sql.close();
  }
  console.log('No projects registered.');
  process.exit(0);
}

if (command === 'workflow' && sub === 'runs' && args.includes('--json')) {
  const runs = await listRuns(option('--status'));
  const counts: Record<string, number> = { all: 0 };
  for (const run of await listRuns(undefined)) {
    counts.all = (counts.all ?? 0) + 1;
    const key = String(run.status);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.error('{"level":30,"msg":"fake-archon.runs_listed"}');
  console.log(JSON.stringify({ runs, total: runs.length, counts, scopeFallback: false }, null, 2));
  process.exit(0);
}

if (command === 'doctor') {
  console.log('archon doctor — verifying your setup\n');
  let database: string;
  try {
    if (url !== '') {
      const sql = new SQL({ url, max: 1, connectionTimeout: 10 });
      await sql`SELECT 1 FROM remote_agent_schema_version`;
      await sql.close();
      database = '✓ Database: reachable (postgresql)';
    } else {
      const db = new Database(join(home, 'archon.db'), { readonly: true });
      db.query('SELECT 1 FROM remote_agent_schema_version').all();
      db.close();
      database = '✓ Database: reachable (sqlite)';
    }
  } catch (error) {
    database = `✗ Database: ${error instanceof Error ? error.message : String(error)}`;
  }
  console.log(`✓ Config files: valid\n${database}\n✓ Workspace: ${home} is writable\n`);
  console.log(database.startsWith('✓') ? 'All checks passed.' : 'Some checks failed.');
  process.exit(database.startsWith('✓') ? 0 : 1);
}

console.error(`fake-archon: unsupported command: ${args.join(' ')}`);
process.exit(1);
