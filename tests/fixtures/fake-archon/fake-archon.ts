/**
 * Stands in for the installed Archon in CLI-seam tests, so they need no Archon on the host. It
 * answers the two commands the skill's entry point runs:
 *
 * - `version`: prints the lines `archon version` prints for Archon 0.17.1.
 * - `project list`: with DATABASE_URL set, does what Archon 0.17.1 does when it opens a PostgreSQL
 *   database: applies its bundled schema (vendored in ../archon-0.17.1) and records the schema
 *   version row. Then prints that no projects are registered.
 */
import { SQL } from 'bun';
import { join } from 'node:path';

const [command, sub] = Bun.argv.slice(2);

if (command === 'version') {
  console.log('Archon CLI v0.17.1\n  Platform: test\n  Build: source (bun)\n  Git commit: 4bc397da7');
  process.exit(0);
}

if (command === 'project' && sub === 'list') {
  const url = process.env.DATABASE_URL;
  if (url !== undefined && url !== '') {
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

console.error(`fake-archon: unsupported command: ${Bun.argv.slice(2).join(' ')}`);
process.exit(1);
