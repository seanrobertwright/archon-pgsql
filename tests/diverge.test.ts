/**
 * CLI-seam tests for Divergence, Retired targets and `status`. They run the real entry point
 * against a real Docker daemon and the skill's own PostgreSQL container, with a SQLite fixture and
 * a stand-in for the installed Archon. A Migration fills the first Target; the tests then write to
 * one side, the other, or both, the way Archon would, and check what `switch`, `revert`, `migrate`
 * and `status` report and record.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArchonFixture, writeGoneServer } from './support/archon-fixture';
import { FAKE_ARCHON, runCli, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const TIMEOUT_MS = 600_000;
const runId = crypto.randomUUID().slice(0, 8);
const names: Names = { container: `apg-test-${runId}-diverge-pg`, volume: `apg-test-${runId}-diverge-vol` };
const CONVERSATION = 'c0ffee00-1111-4222-8333-444455556666';

let home: string;

function cli(...args: string[]): Promise<Run> {
  return runCli(home, names, args, { ARCHON_PGSQL_ARCHON_BIN: FAKE_ARCHON });
}

async function psql(database: string, command: string): Promise<string> {
  return docker('exec', names.container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'archon', '-d', database, '-Atc', command);
}

interface Summary {
  tables: Record<string, number>;
  maxEventOrder: string | null;
  latest: Record<string, string>;
}

interface State {
  target?: { database: string; attempt: string };
  retiredTargets?: { database: string; attempt: string }[];
  sync?: { event: string; database: string; sqlite: Summary | null; postgresql: Summary | null };
}

async function readSkillState(): Promise<State> {
  return (await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()) as State;
}

/** Archon, on SQLite, writes one message: open, insert, close. */
function writeSqlite(content: string): void {
  const db = new Database(join(home, 'archon.db'));
  db.run(
    "INSERT INTO remote_agent_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, datetime('now'))",
    [crypto.randomUUID(), CONVERSATION.toUpperCase(), content],
  );
  db.close();
}

/** Archon, on PostgreSQL, writes one message to `database`. */
async function writePg(database: string, content: string): Promise<void> {
  await psql(
    database,
    `INSERT INTO remote_agent_messages (id, conversation_id, role, content) VALUES (gen_random_uuid(), '${CONVERSATION}', 'user', '${content}')`,
  );
}

/** The messages in `database`, as a count and a digest of their ids. */
async function messagesDigest(database: string): Promise<string> {
  return psql(database, "SELECT count(*) || ':' || md5(string_agg(id::text, ',' ORDER BY id)) FROM remote_agent_messages");
}

async function envFile(): Promise<string> {
  const file = Bun.file(join(home, '.env'));
  return (await file.exists()) ? file.text() : '';
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  const live = await buildArchonFixture(home);
  const preflight = await cli('preflight');
  if (preflight.code !== 0) throw new Error(`preflight failed: ${preflight.stderr}`);
  await Bun.write(join(home, 'archon-pgsql', 'restart-plan.md'), '# Restart plan\n\nApproved: 2026-12-03 by the operator\n');
  const rehearsal = await cli('rehearse');
  if (rehearsal.code !== 0) throw new Error(`rehearse failed: ${rehearsal.stderr}`);
  live.close();
  await writeGoneServer(home);
  const migration = await cli('migrate');
  if (migration.code !== 0) throw new Error(`migrate failed: ${migration.stderr}`);
}, TIMEOUT_MS);

afterAll(async () => {
  await docker('rm', '-f', names.container).catch(() => undefined);
  await docker('volume', 'rm', '-f', names.volume).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

describe('Divergence', () => {
  test(
    'the Migration records both sides; Switch and Revert with nothing written copy nothing and record both sides again',
    async () => {
      const state = await readSkillState();
      const target = state.target?.database ?? '';
      expect(state.sync?.event).toBe('migration');
      expect(state.sync?.database).toBe(target);
      expect(state.sync?.sqlite?.tables.remote_agent_messages).toBe(2);
      expect(state.sync?.postgresql?.tables.remote_agent_messages).toBe(2);
      expect(state.sync?.sqlite?.maxEventOrder).toBe(state.sync?.postgresql?.maxEventOrder ?? 'missing');
      expect(state.sync?.sqlite?.latest.remote_agent_messages).toBe('2026-03-29T01:32:00.5Z');
      const before = await messagesDigest(target);

      const switched = await cli('switch');
      expect(switched.code, switched.stderr).toBe(0);
      expect((await readSkillState()).sync?.event).toBe('switch');
      expect(await messagesDigest(target)).toBe(before);
      expect((await cli('revert')).code).toBe(0);
      expect((await readSkillState()).sync?.event).toBe('revert');

      const again = await cli('switch');
      expect(again.code, again.stderr).toBe(0);
      expect(again.stderr).not.toContain('Diverged');
      expect(await messagesDigest(target)).toBe(before);
      expect((await cli('revert')).code).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    'writes on the SQLite side only are reported, and the Switch is refused with both options',
    async () => {
      writeSqlite('sqlite only');
      const envBefore = await envFile();
      const run = await cli('switch');
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('have Diverged since the last revert');
      expect(run.stderr).toContain('SQLite gained: remote_agent_messages +1 row(s)');
      expect(run.stderr).toContain('PostgreSQL gained: nothing');
      expect(run.stderr).toContain('(default) A fresh Migration');
      expect(run.stderr).toContain('switch --use-existing-target');
      expect(await envFile()).toBe(envBefore);

      // The user chooses the existing Target; that Switch records both sides as they now are.
      const anyway = await cli('switch', '--use-existing-target');
      expect(anyway.code, anyway.stderr).toBe(0);
      expect(anyway.stderr).toContain('although the databases have Diverged');
      expect((await readSkillState()).sync?.sqlite?.tables.remote_agent_messages).toBe(3);
      expect((await cli('revert')).code).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    'writes on the PostgreSQL side only are reported',
    async () => {
      const target = (await readSkillState()).target?.database ?? '';
      await writePg(target, 'pg only');
      const run = await cli('switch');
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('SQLite gained: nothing');
      expect(run.stderr).toContain('PostgreSQL gained: remote_agent_messages +1 row(s)');
    },
    TIMEOUT_MS,
  );

  test(
    'writes on both sides are reported, and status shows the Divergence',
    async () => {
      writeSqlite('both, sqlite');
      const run = await cli('switch');
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('SQLite gained: remote_agent_messages +1 row(s)');
      expect(run.stderr).toContain('PostgreSQL gained: remote_agent_messages +1 row(s)');

      const status = await cli('status');
      expect(status.code, status.stderr).toBe(0);
      expect(status.stdout).toContain('Active database: SQLite');
      expect(status.stdout).toContain('Diverged: yes, since the last revert');
      expect(status.stdout).toMatch(/Last Rehearsal: rehearsal-\d{8}T\d{9}Z, passed\./);
      expect(status.stdout).toContain('skill version src-');
      expect(status.stdout).toContain('(the current one)');
    },
    TIMEOUT_MS,
  );

  test(
    'a fresh Migration retires the previous Target intact and prints how to remove it; then nothing has Diverged',
    async () => {
      const previous = (await readSkillState()).target?.database ?? '';
      const before = await messagesDigest(previous);

      const quiet = await cli('quiesce-check');
      expect(quiet.code, quiet.stderr).toBe(0);
      await writeGoneServer(home);
      const migration = await cli('migrate');
      expect(migration.code, migration.stderr).toBe(0);
      expect(migration.stdout).toContain(`The previous Target, ${previous}, is now a Retired target`);
      expect(migration.stdout).toContain(`psql -U archon -d archon -c "DROP DATABASE ${previous}"`);

      const state = await readSkillState();
      const target = state.target?.database ?? '';
      expect(target).toMatch(/^archon_\d{8}t\d{9}z_a1$/);
      expect(target).not.toBe(previous);
      expect(state.retiredTargets?.map((t) => t.database)).toEqual([previous]);
      expect(await messagesDigest(previous)).toBe(before);

      const switched = await cli('switch');
      expect(switched.code, switched.stderr).toBe(0);
      const status = await cli('status');
      expect(status.stdout).toContain(`Active database: PostgreSQL, the Target database ${target}`);
      expect(status.stdout).toContain(`  ${previous} (from migration-`);
      expect(status.stdout).toContain('Diverged: no; neither side has changed since the last switch');
    },
    TIMEOUT_MS,
  );
});
