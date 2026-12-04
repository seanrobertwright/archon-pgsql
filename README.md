# archon-pgsql

An agent skill for Claude Code, Codex and pi that moves an Archon installation's data from SQLite to PostgreSQL running in Docker, and lets the operator choose which database Archon uses.

This version delivers the skill folder, the install scripts, and these commands: `preflight`, which checks the installation and brings up the skill's PostgreSQL container; `rehearse`, which copies a Snapshot of the live SQLite database into a throwaway PostgreSQL database while Archon keeps running; `quiesce-check` and `migrate`, which copy a Snapshot of the stopped SQLite database into the Target database and verify it; `switch` and `revert`, which point Archon at the Target database and back at SQLite; and `status`, which shows the whole state at a glance.

The glossary is in [CONTEXT.md](CONTEXT.md) and the design decisions are in [docs/adr](docs/adr).

## Prerequisites

- Docker (Docker Desktop on Windows and macOS)
- Archon

Nothing else is needed on the host. The skill's TypeScript runs on Bun inside a pinned `oven/bun` container.

## Install

Clone this repository, then run the install script for your shell from the checkout:

```sh
./install.sh
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

The script links `skills/archon-pgsql` into each of these folders that exists: `~/.claude/skills` (Claude Code), `~/.agents/skills` (Codex) and `~/.pi/agent/skills` (pi). It uses a symlink on Linux and macOS and a directory junction on Windows. Run it again after moving the checkout.

### Manual copy

To install without a link, copy the whole `skills/archon-pgsql` folder into your agent's skills folder, keeping the name `archon-pgsql`:

```sh
cp -R skills/archon-pgsql ~/.claude/skills/archon-pgsql
```

A copy does not follow later updates to the checkout; copy it again after you pull.

## Use

Ask your agent in plain words, for example "move Archon to Postgres". The skill tells the agent what to run. To run the preflight yourself:

```sh
skills/archon-pgsql/bin/archon-pgsql preflight
```

```powershell
skills\archon-pgsql\bin\archon-pgsql.cmd preflight
```

To rehearse once `preflight` has passed:

```sh
skills/archon-pgsql/bin/archon-pgsql rehearse
```

`rehearse` copies `archon.db` and its WAL as plain files into a new attempt folder, never opening the live files. It creates a throwaway `archon_rehearsal` database and runs the installed `archon` on the host so that Archon builds its own schema there. Then it copies every row and runs Verification: it compares the row count of every table, and a content checksum per table over the rows in primary-key order, computed from the canonical text of each value on both sides. Then it drops the database. A Schema mismatch stops it before any row is copied and is written to `mismatch-report.md` in the attempt folder. A failed Verification appends a section to `verification-report.md` in the attempt folder: the Attempt number, the failing tables, a sample of differing rows (values of columns that may hold credentials are hidden) and a failure signature. The attempt folder's `rehearsal.json` records the outcome and the copy and Verification durations. A passed Rehearsal records the skill version (a digest of the skill's code) and the Archon version in `state.json`.

`rehearse --retry` runs the next Attempt of the newest failed Rehearsal on the same Snapshot, and appends any new failure to the same report. It refuses after three Attempts, and when the last two Attempts failed with the same signature.

The Migration needs Archon stopped, so the agent drives it with the operator. First the agent finds every process that keeps Archon running and writes a Restart plan (`restart-plan.md` in the state folder) with the commands that stop, start and confirm each. It records the operator's approval in the plan before it stops anything. Then:

1. `quiesce-check`, while Archon still runs, refuses unless the plan is approved and a Rehearsal has passed with the current skill version and Archon version. It also refuses, listing them, while any workflow run is `running`. Paused and approval-waiting runs are allowed.
2. The agent stops Archon by the plan.
3. `migrate` refuses while the process that the Archon home's `server.json` names still runs, or while Archon's server port takes connections. It copies `archon.db`, `-wal` and `-shm` as a set into a new `attempts/migration-<UTC time>` folder, and opens only the copy. It refuses if a workflow run is `running` in that Snapshot. Otherwise it creates a new database, has the installed Archon build its schema there, and copies and verifies every row as `rehearse` does. Then it runs `archon workflow runs --all --json` and `archon doctor` against a copy of the Snapshot and against the new database, and compares what Archon reports. When everything matches, that database becomes the Target, and any earlier Target becomes a Retired target that the skill keeps.
4. On failure, Archon stays stopped. `migrate --retry` runs the next Attempt on the same Snapshot in a fresh database, and drops the failed Attempt's database, which Archon never used. It refuses after three Attempts, and when the last two failed with the same signature. The last failed Attempt's database is left for inspection, and the agent starts Archon again on SQLite.
5. On success, `switch` points Archon at the Target, and the agent restarts Archon by the plan and confirms that it is on PostgreSQL.

`switch` sets the `DATABASE_URL` line of the Archon home's `.env` to the Target database's URL. `revert` restores the line that was there before the first Switch, or removes the line when there was none. Each first copies `.env` to a timestamped backup, and changes no other byte of the file: other lines, line endings and the trailing newline stay as they were. Before it reverts, `revert` reports how many workflow runs and conversations exist only in PostgreSQL. `switch` refuses when there is no Target database yet, and when `DATABASE_URL` already names a database the skill did not configure. Neither command opens the live SQLite files. Stop Archon before either and start it again after.

Moving between the databases more than once never hides history silently. Every Migration, Switch and Revert records in `state.json` a summary of both sides:

- per-table row counts
- the highest workflow event order
- each table's latest timestamp

The SQLite side is read from a fresh copy of the live files. Before a Switch, `switch` reads both sides again. If either has gained data since the last record, the databases have Diverged: it refuses and prints what each side gained. It then offers two ways on:

- (the default) a fresh Migration into a new database named with the UTC date, which makes the current Target a Retired target
- `switch --use-existing-target`, which switches without copying anything

When nothing has Diverged, a Switch copies nothing. The skill never drops a Retired target; `migrate` and `status` print the command that removes one.

`status` shows:

- the database the Archon home's `.env` selects
- the Target and the Retired targets
- the last Rehearsal and the last passed one, with its skill and Archon versions
- whether the databases have Diverged

`preflight` refuses, with a non-zero exit, when Docker is not running, when `DATABASE_URL` is already set to a database the skill did not configure, when `config.yaml` selects `store: files`, or when a container named `archon-postgres` or a volume named `archon-pgdata` exists that the skill did not create. Otherwise it creates or reuses a `postgres:17.12-alpine` container, restarting with Docker and allowing 200 connections, bound to `127.0.0.1`, on port 5432 or the next free port.

## What the skill keeps on disk

The skill's state folder is `archon-pgsql` under the Archon home (`~/.archon` unless `ARCHON_HOME` says otherwise):

- `credentials.json`: the database user and its random password, written with mode 0600. On Windows, the entry point also limits the folder's access list to the current user. The password is never printed or logged.
- `state.json`: the container, volume, image and port, the last passed Rehearsal's folder, skill version and Archon version, the Target database, the Retired targets, the `DATABASE_URL` line `.env` had before the first Switch (or that it had none), and the summary of both sides from the last Migration, Switch or Revert.
- `restart-plan.md`: the Restart plan the agent wrote and the operator approved.
- `archon-cwd`: an empty git repository the skill runs Archon's read commands from, because Archon lists workflow runs only from inside one.
- `backups/env-<UTC time>`: the copy of `.env` that `switch` or `revert` took before changing it, mode 0600.
- `tmp`: the scratch copy of the live SQLite files that `switch`, `revert` and `status` summarize. Each removes its copy when it is done.
- `attempts/rehearsal-<UTC time>`: one folder per Rehearsal, holding the Snapshot (a full copy of the SQLite database), `rehearsal.json`, `archon-schema.log`, the scratch Archon home Archon ran in, `mismatch-report.md` when there was a Schema mismatch, and `verification-report.md` when an Attempt failed Verification. - `attempts/migration-<UTC time>`: one folder per Migration, holding the Snapshot, `migration.json`, `archon-schema.log`, the scratch Archon home, `archon-check` (Archon's run lists and doctor reports from both sides, and the scratch homes they ran in, one holding a copy of the Snapshot), and the same reports as a Rehearsal.

Delete old attempt folders yourself when you no longer need them.

## Security notes

- The PostgreSQL port is bound to `127.0.0.1` only.
- The password reaches the PostgreSQL container as a file copied in before its first start, not as an environment variable, so `docker inspect` does not show it.
- During `rehearse` and `migrate`, the CLI container joins the PostgreSQL container's network instead of having none. The host's `archon` gets the database's URL, which holds the password, in its environment only; the skill does not print it or write it to disk.
- `switch` writes the Target's URL, which holds the password, to the Archon home's `.env`, because Archon reads it from there. The backups of `.env` in the state folder can hold it too; they are written with mode 0600. `switch` and `revert` never print the URL. They and `status` join the PostgreSQL container's network when it is running.
- The CLI container gets the Docker socket, which is equivalent to root access on the Docker host. It runs with no network (except as described above for `rehearse`, `migrate`, `switch`, `revert` and `status`), a read-only root filesystem and `no-new-privileges`, and on Linux as the invoking user.

## Development

Development needs Bun and Docker on the host.

```sh
bun install    # also points git at .githooks for the pre-commit check
bun run check  # typecheck, ESLint, markdownlint, banned-string check
bun run test   # CLI and conversion tests against the real Docker daemon, four files at a time
```

The tests create containers and volumes named `apg-test-*`, each test file its own, and remove them when they finish. The `rehearse` and `migrate` tests use a stand-in for Archon (`tests/fixtures/fake-archon`) that applies Archon 0.17.1's bundled PostgreSQL schema and lists workflow runs and doctor checks from either database, so they need Bun but no Archon on the host.

### Archon version matrix

`skills/archon-pgsql/tested-archon-versions.json` lists the Archon releases the skill is tested against: three consecutive minor releases, one patch release each. `preflight` warns when the installed Archon is older than the oldest listed minor release or newer than the newest. CI reads the same file and runs one Linux job per release. Each job does the following:

- downloads that release's `archon` binary from its GitHub release and checks it against the release's `checksums.txt`
- drives it in a scratch Archon home under the system temp folder (`tests/matrix/build-fixture.ts`), so Archon creates `archon.db` and writes:
  - runs that are completed, failed, cancelled, paused at an attention gate and at an approval gate, approved and finished, `running` after a crash, and `pending` behind an install hold
  - their workflow events
  - an API key, which Archon encrypts
- adds the rows a release binary without an AI provider never writes (a chat conversation and its messages, and `provider_event`s) with SQL, in Archon's shape, into the tables Archon created
- runs `rehearse`, then `quiesce-check` and `migrate` with that same release as the installed Archon, so Archon builds the PostgreSQL schema and the Verification compares row counts, content checksums, and Archon's own run list and doctor report

No operator database is read or kept: the fixture is built from scratch and deleted when the job ends. To run one release locally on Linux:

```sh
ARCHON_MATRIX_VERSION=0.17.2 bun test tests/archon-matrix.test.ts
```

Without `ARCHON_MATRIX_VERSION` the file is skipped, so `bun run test` needs no network. The Windows release binary stores no API key when the key is piped to it, so the fixture builder fails on Windows. Windows path handling is covered by unit tests instead (`tests/config.test.ts`).

## Licence

MIT. See [LICENSE](LICENSE).
