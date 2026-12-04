/**
 * CLI-seam tests for `archon-pgsql switch` and `revert`. They run the real entry point against a
 * real Docker daemon and the skill's own PostgreSQL container, with a Target database recorded in
 * the state file the way a Migration records it, and check what an operator can observe: the exit
 * code, the Archon home's env file byte for byte, its backups, the counts reported before a Revert,
 * and the live SQLite files.
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArchonFixture } from './support/archon-fixture';
import { runCli, type Names, type Run } from './support/cli';
import { docker } from './support/docker';

const TIMEOUT_MS = 300_000;
const runId = crypto.randomUUID().slice(0, 8);
const names: Names = { container: `apg-test-${runId}-switch-pg`, volume: `apg-test-${runId}-switch-vol` };
const TARGET = 'archon_target_test';
const ATTEMPT = 'migration-20261203T120000000Z';
const LIVE_FILES = ['archon.db', 'archon.db-wal', 'archon.db-shm'];
const ENV_NAME = '.env';

const RUNS = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003'];
const CONVERSATIONS = ['c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002'];

let home: string;
let envPath: string;
let live: Database | undefined;

async function psql(database: string, command: string): Promise<string> {
  return docker('exec', names.container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'archon', '-d', database, '-Atc', command);
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'apg-test-'));
  envPath = join(home, ENV_NAME);
  const run = await runCli(home, names, ['preflight']);
  if (run.code !== 0) throw new Error(`preflight failed: ${run.stderr}`);

  // A Target as a Migration leaves it: Archon's schema-version table, and runs and conversations.
  // Its Snapshot holds the first run (in upper case, as SQLite may) and the first conversation, so
  // two runs and one conversation exist only in PostgreSQL.
  await psql('archon', `CREATE DATABASE ${TARGET}`);
  await psql(
    TARGET,
    'CREATE TABLE remote_agent_schema_version (version integer);' +
      'CREATE TABLE remote_agent_workflow_runs (id uuid PRIMARY KEY);' +
      'CREATE TABLE remote_agent_conversations (id uuid PRIMARY KEY);' +
      `INSERT INTO remote_agent_workflow_runs VALUES ${RUNS.map((id) => `('${id}')`).join(', ')};` +
      `INSERT INTO remote_agent_conversations VALUES ${CONVERSATIONS.map((id) => `('${id}')`).join(', ')};`,
  );
  const snapshotDir = join(home, 'archon-pgsql', 'attempts', ATTEMPT, 'snapshot');
  await mkdir(snapshotDir, { recursive: true });
  const snapshot = new Database(join(snapshotDir, 'archon.db'), { create: true });
  snapshot.run('CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY)');
  snapshot.run('CREATE TABLE remote_agent_conversations (id TEXT PRIMARY KEY)');
  snapshot.run('INSERT INTO remote_agent_workflow_runs VALUES (?)', [RUNS[0]?.toUpperCase() ?? '']);
  snapshot.run('INSERT INTO remote_agent_conversations VALUES (?)', [CONVERSATIONS[0] ?? '']);
  snapshot.close();

  const statePath = join(home, 'archon-pgsql', 'state.json');
  const state = (await Bun.file(statePath).json()) as Record<string, unknown>;
  await Bun.write(statePath, JSON.stringify({ ...state, target: { database: TARGET, attempt: ATTEMPT } }));

  // The live SQLite files, held open as a running Archon holds them. The skill may copy them to
  // summarize them, but nothing may open or change them.
  live = await buildArchonFixture(home);
}, TIMEOUT_MS);

afterAll(async () => {
  live?.close();
  await docker('rm', '-f', names.container).catch(() => undefined);
  await docker('volume', 'rm', '-f', names.volume).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}, TIMEOUT_MS);

/** Each test starts from a home that was never switched. */
beforeEach(async () => {
  const statePath = join(home, 'archon-pgsql', 'state.json');
  const state = (await Bun.file(statePath).json()) as Record<string, unknown>;
  delete state.originalDatabaseUrl;
  await Bun.write(statePath, JSON.stringify(state));
  await rm(envPath, { force: true });
  await rm(join(home, 'archon-pgsql', 'backups'), { recursive: true, force: true });
});

/**
 * The Target here is built by hand, with no record of both sides from a Migration, so a Switch
 * cannot tell whether the databases have Diverged; these tests are about the env file, so they
 * switch to the existing Target anyway. Divergence has its own tests.
 */
async function cli(command: string): Promise<Run> {
  return runCli(home, names, command === 'switch' ? [command, '--use-existing-target'] : [command]);
}

async function liveHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of LIVE_FILES) {
    hashes[file] = new Bun.CryptoHasher('sha256').update(await Bun.file(join(home, file)).bytes()).digest('hex');
  }
  return hashes;
}

async function envBytes(): Promise<Buffer> {
  return Buffer.from(await Bun.file(envPath).bytes());
}

async function backups(): Promise<Buffer[]> {
  const dir = join(home, 'archon-pgsql', 'backups');
  const files = (await readdir(dir)).sort();
  return Promise.all(files.map(async (file) => Buffer.from(await Bun.file(join(dir, file)).bytes())));
}

/** The file's lines, each with its own terminator. */
function lines(bytes: Buffer): string[] {
  return bytes.toString('latin1').match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Lines are latin1 text, so a UTF-8 byte-order mark reads as three characters. */
const isDatabaseUrlLine = (line: string): boolean =>
  /^(?:ï»¿)?\s*(?:export\s+)?DATABASE_URL\s*=/.test(line);

/** Checks the switched file: one DATABASE_URL line, naming the Target, and every other line unchanged. */
function expectSwitched(before: Buffer, after: Buffer): void {
  const afterLines = lines(after);
  const urlLines = afterLines.filter(isDatabaseUrlLine);
  expect(urlLines).toHaveLength(1);
  const value = (urlLines[0] ?? '').replace(/^[^=]*=/, '').trim();  const url = new URL(value);
  expect(url.protocol).toBe('postgresql:');
  expect(url.hostname).toBe('127.0.0.1');
  expect(url.pathname).toBe(`/${TARGET}`);
  const strip = (line: string): string => line.replace(/\r?\n$/, '');
  expect(afterLines.filter((line) => !isDatabaseUrlLine(line)).map(strip)).toEqual(
    lines(before).filter((line) => !isDatabaseUrlLine(line)).map(strip),
  );
}

const LF_FILE = Buffer.from('# Archon settings\nCLAUDE_API_KEY=abc123\n# DATABASE_URL=postgres://old/commented\n\nTITLE="café ☕"\n', 'utf8');
const CRLF_NO_TRAILING = Buffer.from('PORT=3090\r\nLOG_LEVEL=debug\r\nNAME=x', 'utf8');
const CRLF_WITH_VALUE = Buffer.from('PORT=3090\r\nexport DATABASE_URL=""   # SQLite for now\r\nLOG_LEVEL=debug', 'utf8');

describe('switch then revert', () => {
  test.each([
    ['no DATABASE_URL line, LF, trailing newline', LF_FILE],
    ['no DATABASE_URL line, CRLF, no trailing newline', CRLF_NO_TRAILING],
    ['an empty DATABASE_URL line the user wrote, CRLF, no trailing newline', CRLF_WITH_VALUE],
    ['an empty first-line DATABASE_URL after a byte-order mark', Buffer.from('﻿DATABASE_URL=\nPORT=1\n', 'utf8')],
    ['an empty file', Buffer.alloc(0)],
  ])(
    'leaves the env file byte-identical: %s',
    async (_label, original) => {
      await writeFile(envPath, original);
      const live = await liveHashes();

      const switched = await cli('switch');
      expect(switched.code, switched.stderr).toBe(0);
      expect(switched.stdout + switched.stderr).not.toMatch(/postgres(ql)?:\/\//);
      const afterSwitch = await envBytes();
      expectSwitched(original, afterSwitch);
      if (original.includes('\r\n')) {
        expect(lines(afterSwitch).slice(0, -1).every((line) => line.endsWith('\r\n'))).toBe(true);
      }
      expect(afterSwitch.toString('latin1').endsWith('\n')).toBe(original.length === 0 || original.toString('latin1').endsWith('\n'));
      expect(await backups()).toEqual([original]);

      // A second switch to the same Target changes nothing.
      const again = await cli('switch');
      expect(again.code, again.stderr).toBe(0);
      expect(await envBytes()).toEqual(afterSwitch);

      const reverted = await cli('revert');
      expect(reverted.code, reverted.stderr).toBe(0);
      expect(reverted.stdout).toContain('2 workflow runs');
      expect(reverted.stdout).toContain('1 conversation');
      expect(await envBytes()).toEqual(original);
      expect(await backups()).toEqual([original, afterSwitch]);
      expect(await liveHashes()).toEqual(live);
    },
    TIMEOUT_MS,
  );

  test(
    'records the original line in the state file and restores it after the user edits elsewhere',
    async () => {
      await writeFile(envPath, CRLF_WITH_VALUE);
      expect((await cli('switch')).code).toBe(0);
      const state = (await Bun.file(join(home, 'archon-pgsql', 'state.json')).json()) as {
        originalDatabaseUrl?: { line: string | null; fileExisted: boolean };
      };
      expect(state.originalDatabaseUrl).toEqual({ line: 'export DATABASE_URL=""   # SQLite for now', fileExisted: true });

      // The user changes another line while Archon is on PostgreSQL; Revert keeps that change.
      const edited = Buffer.from((await envBytes()).toString('latin1').replace('LOG_LEVEL=debug', 'LOG_LEVEL=info'), 'latin1');
      await writeFile(envPath, edited);
      expect((await cli('revert')).code).toBe(0);
      expect(await envBytes()).toEqual(Buffer.from(CRLF_WITH_VALUE.toString('latin1').replace('LOG_LEVEL=debug', 'LOG_LEVEL=info'), 'latin1'));
    },
    TIMEOUT_MS,
  );

  test(
    'creates the env file when there was none, and removes it again',
    async () => {
      const switched = await cli('switch');
      expect(switched.code, switched.stderr).toBe(0);
      expectSwitched(Buffer.alloc(0), await envBytes());
      const reverted = await cli('revert');
      expect(reverted.code, reverted.stderr).toBe(0);
      expect(await Bun.file(envPath).exists()).toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe('switch and revert refuse', () => {
  test(
    'switch, when DATABASE_URL names a database the skill did not configure',
    async () => {
      const original = Buffer.from('DATABASE_URL=postgresql://me:pw@db.example:5432/mine\nPORT=1\n');
      await writeFile(envPath, original);
      const run = await cli('switch');
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('refused:');
      expect(await envBytes()).toEqual(original);
    },
    TIMEOUT_MS,
  );

  test(
    'switch, when more than one line assigns DATABASE_URL',
    async () => {
      const original = Buffer.from('DATABASE_URL=\nDATABASE_URL=\n');
      await writeFile(envPath, original);
      const run = await cli('switch');
      expect(run.code).not.toBe(0);
      expect(await envBytes()).toEqual(original);
    },
    TIMEOUT_MS,
  );

  test(
    'revert, when the skill never switched',
    async () => {
      const original = Buffer.from('PORT=1\n');
      await writeFile(envPath, original);
      const run = await cli('revert');
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('refused:');
      expect(await envBytes()).toEqual(original);
    },
    TIMEOUT_MS,
  );

  test(
    'revert, when the user pointed DATABASE_URL somewhere else after the Switch',
    async () => {
      await writeFile(envPath, 'PORT=1\n');
      expect((await cli('switch')).code).toBe(0);
      const mine = Buffer.from('PORT=1\nDATABASE_URL=postgresql://me:pw@db.example:5432/mine\n');
      await writeFile(envPath, mine);
      const run = await cli('revert');
      expect(run.code).not.toBe(0);
      expect(await envBytes()).toEqual(mine);
    },
    TIMEOUT_MS,
  );
});
