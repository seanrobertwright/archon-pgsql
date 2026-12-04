/**
 * Builds a SQLite fixture database with a real Archon release. It drives the release's own CLI in
 * a scratch Archon home under the system temp folder, so Archon creates `archon.db` with its own
 * schema and writes the rows the way it does on an operator's machine:
 *
 * - workflow runs in every status Archon has: `completed`, `failed`, `cancelled` (a `cancel:` node),
 *   `paused` at an attention gate and at an approval gate, a gate that was approved and finished,
 *   `running` (its process killed, as after a crash) and `pending` (held by `archon hold set`)
 * - the workflow events those runs write, the install hold row, the CLI user and the projects
 * - an API key stored with `archon ai key set`, which Archon encrypts
 *
 * A release binary with no AI provider installed cannot hold a chat or run an AI node, so it never
 * writes a conversation, a message or a `provider_event`. The builder adds those rows afterwards
 * with SQL, in the shape Archon writes them, into the tables Archon created. They carry NULLs,
 * unicode, control characters and timestamps without a timezone.
 *
 * No operator data is read: Archon runs with ARCHON_HOME and HOME both in the scratch folder.
 */
import { Database } from 'bun:sqlite';
import { mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

const STEP_TIMEOUT_MS = 180_000;

/** The scenarios the builder leaves in the database, each a workflow of its own name. */
export const SCENARIOS = {
  completed: { workflow: 'fixture-ok', status: 'completed' },
  failed: { workflow: 'fixture-fail', status: 'failed' },
  cancelled: { workflow: 'fixture-halt', status: 'cancelled' },
  approved: { workflow: 'fixture-approved', status: 'completed' },
  attentionGate: { workflow: 'fixture-attention', status: 'paused' },
  approvalGate: { workflow: 'fixture-approval', status: 'paused' },
  running: { workflow: 'fixture-slow', status: 'running' },
  pending: { workflow: 'fixture-held', status: 'pending' },
} as const;

export type Scenario = keyof typeof SCENARIOS;

const WORKFLOWS: Record<string, string> = {
  'fixture-ok': `name: fixture-ok
description: Two shell nodes, the second reading the first's output.
nodes:
  - id: greet
    bash: printf 'héllo Zoë 🚀\\n'
  - id: echo
    depends_on: [greet]
    bash: echo "$greet.output"
`,
  'fixture-fail': `name: fixture-fail
description: A shell node that exits non-zero.
nodes:
  - id: boom
    bash: exit 3
`,
  'fixture-halt': `name: fixture-halt
description: Cancels itself.
nodes:
  - id: stop
    cancel: "stopping on purpose"
`,
  'fixture-approved': `name: fixture-approved
description: An attention gate that is approved, then a shell node.
nodes:
  - id: ask
    wait: { attention: "Proceed with ünïcødé?", form: approval }
  - id: after
    depends_on: [ask]
    bash: echo approved
`,
  'fixture-attention': `name: fixture-attention
description: Waits at an attention gate.
nodes:
  - id: ask
    wait: { attention: "Proceed?", form: approval }
  - id: after
    depends_on: [ask]
    bash: echo done
`,
  'fixture-approval': `name: fixture-approval
description: Waits at an approval gate.
nodes:
  - id: gate
    approval: { message: "Approve the change?" }
  - id: after
    depends_on: [gate]
    bash: echo done
`,
  'fixture-slow': `name: fixture-slow
description: A shell node that outlives the process that runs it.
nodes:
  - id: wait
    bash: sleep 60
`,
  'fixture-held': `name: fixture-held
description: Started while the install is on hold.
nodes:
  - id: never
    bash: echo never
`,
};

/** A stand-in API key. No report may ever contain it, in clear or encrypted form. */
export const RELEASE_FIXTURE_KEY = 'fixture-api-key-0123456789abcdef';

export interface ReleaseFixture {
  /** The scratch Archon home holding `archon.db`. */
  home: string;
  /** The run id of each scenario. */
  runs: Record<Scenario, string>;
  /** The environment the builder ran Archon with; run Archon with it again to act on the fixture. */
  env: Record<string, string>;
  /** The project folder of each scenario, to run Archon from. */
  projects: Record<Scenario, string>;
}

/** Throws unless `dir` lies inside the system temp folder: the builder never touches a real home. */
async function assertScratch(dir: string): Promise<void> {
  const tmp = await realpath(tmpdir());
  const rel = relative(tmp, await realpath(dir));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`The fixture folder ${dir} is not inside ${tmp}; the builder only writes scratch folders.`);
  }
}

/** The runner's environment without anything that points Archon at a real database or provider. */
function archonEnv(scratch: string, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(ARCHON|DATABASE_URL$|DEFAULT_AI_ASSISTANT$|TOKEN_ENCRYPTION_KEY$|BETTER_AUTH_SECRET$)/.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: join(scratch, 'user'),
    USERPROFILE: join(scratch, 'user'),
    ARCHON_HOME: home,
    ARCHON_USER_ID: 'fixture-operator',
    ARCHON_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
  };
}

interface Result {
  code: number;
  out: string;
}

class Archon {
  constructor(
    private readonly bin: string,
    readonly env: Record<string, string>,
    private readonly home: string,
  ) {}

  async run(cwd: string, args: string[], stdin?: string): Promise<Result> {
    const proc = Bun.spawn([this.bin, ...args], {
      cwd,
      env: this.env,
      stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
    }, STEP_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { code, out: `${stdout}\n${stderr}` };
  }

  /** Runs Archon and throws with its output when it exits non-zero. */
  async ok(cwd: string, args: string[], stdin?: string): Promise<void> {
    const result = await this.run(cwd, args, stdin);
    if (result.code !== 0) throw new Error(`archon ${args.join(' ')} exited ${String(result.code)}:\n${result.out}`);
  }

  /**
   * Starts `workflow run` in the background, waits until the run reaches `status`, then kills the
   * process, the way a crash or a reboot leaves a run behind.
   */
  async runThenKill(cwd: string, workflow: string, status: string): Promise<string> {
    const proc = Bun.spawn([this.bin, 'workflow', 'run', workflow, '--no-worktree'], {
      cwd,
      env: this.env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      return await waitFor(`${workflow} to reach ${status}`, () => {
        const run = latestRun(this.home, workflow);
        return run?.status === status ? run.id : undefined;
      });
    } finally {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }
}

async function waitFor<T>(what: string, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    let value: T | undefined;
    try {
      value = probe();
    } catch {
      // The database may not exist yet, or be mid-write; try again.
    }
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(250);
  }
}

function latestRun(home: string, workflow: string): { id: string; status: string } | undefined {
  const db = new Database(join(home, 'archon.db'), { readonly: true });
  try {
    return (
      db
        .query<{ id: string; status: string }, [string]>(
          'SELECT id, status FROM remote_agent_workflow_runs WHERE workflow_name = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
        )
        .get(workflow) ?? undefined
    );
  } finally {
    db.close();
  }
}

function countRows(home: string, table: string): number {
  const db = new Database(join(home, 'archon.db'), { readonly: true });
  try {
    return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0;
  } finally {
    db.close();
  }
}

/** Fails with a clear message when Archon left a scenario's run in another status. */
function expectRun(home: string, version: string, scenario: Scenario): string {
  const { workflow, status } = SCENARIOS[scenario];
  const run = latestRun(home, workflow);
  if (!run) throw new Error(`Archon ${version} recorded no run of ${workflow}.`);
  if (run.status !== status) {
    throw new Error(`Archon ${version} left ${workflow} (${run.id}) in status ${run.status}; the fixture needs ${status}.`);
  }
  return run.id;
}

async function project(scratch: string, name: string, archon: Archon): Promise<string> {
  const dir = join(scratch, 'projects', name);
  await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
  for (const [workflow, yaml] of Object.entries(WORKFLOWS)) {
    await Bun.write(join(dir, '.archon', 'workflows', `${workflow}.yaml`), yaml);
  }
  const git = Bun.spawn(['git', 'init', '-q', dir], { env: archon.env, stdout: 'ignore', stderr: 'pipe' });
  if ((await git.exited) !== 0) throw new Error(`git init ${dir} failed: ${await new Response(git.stderr).text()}`);
  return dir;
}

/**
 * Drives Archon release `bin` (whose version is `version`) to build a fixture in a new folder
 * under `scratch`, which must lie inside the system temp folder.
 */
export async function buildReleaseFixture(bin: string, version: string, scratch: string): Promise<ReleaseFixture> {
  await mkdir(scratch, { recursive: true });
  await assertScratch(scratch);
  const home = join(scratch, 'archon-home');
  await mkdir(home, { recursive: true });
  await mkdir(join(scratch, 'user'), { recursive: true });
  const env = archonEnv(scratch, home);
  const archon = new Archon(bin, env, home);

  // One project per run that stays active: Archon allows one active run per project path.
  const projects = {} as Record<Scenario, string>;
  const main = await project(scratch, 'main', archon);
  for (const scenario of ['completed', 'failed', 'cancelled', 'approved'] as const) projects[scenario] = main;
  projects.attentionGate = await project(scratch, 'attention', archon);
  projects.approvalGate = await project(scratch, 'approval', archon);
  projects.running = await project(scratch, 'running', archon);
  projects.pending = await project(scratch, 'held', archon);

  // Terminal runs; a failing or cancelled run makes `workflow run` exit non-zero.
  await archon.run(main, ['workflow', 'run', 'fixture-ok', '--no-worktree', 'Zoë asks: ship it? 🚀']);
  await archon.run(main, ['workflow', 'run', 'fixture-fail', '--no-worktree']);
  await archon.run(main, ['workflow', 'run', 'fixture-halt', '--no-worktree']);
  await archon.run(main, ['workflow', 'run', 'fixture-approved', '--no-worktree']);
  const gated = latestRun(home, SCENARIOS.approved.workflow);
  if (gated?.status !== 'paused') throw new Error(`Archon ${version} did not pause fixture-approved at its gate.`);
  // Approving answers the gate and runs the rest of the workflow in the foreground.
  await archon.ok(main, ['workflow', 'approve', gated.id, 'Approved by Zoë ✓']);

  // Runs left waiting at a gate.
  await archon.run(projects.attentionGate, ['workflow', 'run', 'fixture-attention', '--no-worktree']);
  await archon.run(projects.approvalGate, ['workflow', 'run', 'fixture-approval', '--no-worktree']);

  // An encrypted credential.
  await archon.ok(main, ['ai', 'key', 'set', 'github-copilot'], RELEASE_FIXTURE_KEY);
  if (countRows(home, 'remote_agent_user_provider_keys') === 0) {
    throw new Error(`Archon ${version} stored no credential with "ai key set" (it reads the key from stdin).`);
  }

  // A run left `running` by a process that died, then one left `pending` behind the install hold.
  await archon.runThenKill(projects.running, SCENARIOS.running.workflow, 'running');
  await archon.ok(main, ['hold', 'set']);
  await archon.runThenKill(projects.pending, SCENARIOS.pending.workflow, 'pending');

  const runs = {} as Record<Scenario, string>;
  for (const scenario of Object.keys(SCENARIOS) as Scenario[]) runs[scenario] = expectRun(home, version, scenario);
  addProviderRows(home, runs.completed);
  return { home, runs, env, projects };
}

/**
 * Adds the rows a release binary without an AI provider never writes: a CLI chat conversation
 * with its messages, and `provider_event`s on a run. Their shapes follow what Archon writes when a
 * provider is installed; the event order comes from Archon's own trigger.
 */
function addProviderRows(home: string, runId: string): void {
  const db = new Database(join(home, 'archon.db'), { strict: true });
  try {
    const owner = db
      .query<{ user_id: string | null; codebase_id: string | null }, []>(
        'SELECT (SELECT id FROM remote_agent_users LIMIT 1) AS user_id, (SELECT id FROM remote_agent_codebases LIMIT 1) AS codebase_id',
      )
      .get();
    const conversation = crypto.randomUUID();
    db.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd,
         title, user_id, created_at, updated_at, last_activity_at)
       VALUES ($id, 'cli', $platformId, 'copilot', $codebase, NULL, $title, $user, '2026-03-29 01:30:00', '2026-03-29 01:30:00.25',
         '2026-03-29 01:31:00')`,
    ).run({
      id: conversation,
      platformId: `cli-chat-1774747800000-${conversation.replaceAll('-', '').slice(0, 32)}`,
      codebase: owner?.codebase_id ?? null,
      title: 'Zoë 🚀 ünïcødé 日本語',
      user: owner?.user_id ?? null,
    });
    const message = db.query(
      `INSERT INTO remote_agent_messages (id, conversation_id, role, content, metadata, user_id, created_at)
       VALUES ($id, $conversation, $role, $content, $metadata, $user, $at)`,
    );
    message.run({
      id: crypto.randomUUID(),
      conversation,
      role: 'user',
      content: 'tab\there\nnew line \\ backslash, Zoë 🚀',
      metadata: null,
      user: owner?.user_id ?? null,
      at: '2026-03-29 01:30:00',
    });
    message.run({
      id: crypto.randomUUID(),
      conversation,
      role: 'assistant',
      content: '',
      metadata: '{"tokens":42,"model":"日本語","nested":{"b":1,"a":[null,true]}}',
      user: null,
      at: '2026-03-29 01:30:59.5',
    });
    const event = db.query(
      `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_index, step_name, data, created_at)
       VALUES ($id, $run, 'provider_event', 0, 'greet', $data, $at)`,
    );
    const attempt = crypto.randomUUID();
    const kinds = ['session_started', 'text_delta', 'usage'];
    kinds.forEach((kind, seq) => {
      event.run({
        id: crypto.randomUUID().replaceAll('-', ''),
        run: runId,
        data: JSON.stringify({ attemptId: attempt, seq, kind, text: seq === 1 ? 'héllo Zoë 🚀' : null }),
        at: `2026-04-01 10:00:0${String(seq)}${seq === 2 ? '.123' : ''}`,
      });
    });
  } finally {
    db.close();
  }
}
