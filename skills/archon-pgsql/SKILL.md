---
name: archon-pgsql
description: Moves an Archon installation from its SQLite database to PostgreSQL in Docker, switches Archon between the two, and reverts it to SQLite. Use when the user asks to move, migrate or switch Archon to Postgres or PostgreSQL, to revert or go back to SQLite, to set up Postgres for Archon, asks which database Archon is using, or asks for the status of its databases.
---

# archon-pgsql

This version of the skill delivers these commands:

- `preflight` checks the Archon installation and brings up the PostgreSQL container that the rest of the skill builds on.
- `rehearse` copies a Snapshot of the live SQLite database into a throwaway PostgreSQL database while Archon keeps running, and verifies the copy. It finds Schema mismatches and conversion faults before any downtime.
- `quiesce-check` and `migrate` carry out the Migration: with Archon stopped by an approved Restart plan, they copy a Snapshot of the SQLite Source database into the Target database and verify it.
- `switch` points Archon at the Target database, and `revert` points it back at the SQLite Source database. Before a Switch, the skill checks whether the two databases have Diverged.
- `status` shows the whole state at a glance.

Do not improvise a migration by other means, and never point `DATABASE_URL` at a database by hand.

## Running a command

The entry point is in this skill's `bin` folder. It needs only Docker and Archon on the host; the skill's own code runs in a pinned Bun container.

- Linux and macOS: `<skill folder>/bin/archon-pgsql preflight`
- Windows: `<skill folder>\bin\archon-pgsql.cmd preflight` (or run `archon-pgsql.ps1` with `powershell -NoProfile -ExecutionPolicy Bypass -File`)

Every command prints a short result and exits non-zero on failure. Lines starting `refused:` are reasons it stopped; lines starting `warning:` do not stop it.

## preflight

`preflight` refuses, creating no container, volume or credentials, when:

- Docker is not running.
- `DATABASE_URL` is set, in the shell, the user environment or the Archon home's `.env`, to a database this skill did not configure. Never unset it for the user; the user chose that database. Explain what was found and let the user decide.
- `config.yaml` selects `store: files`.
- A container named `archon-postgres` or a volume named `archon-pgdata` exists that this skill did not create. Never remove or rename it; tell the user.

It warns, and carries on, when the Archon version is outside the tested range (the minor releases listed in `tested-archon-versions.json`), when a registered project's `.archon/.env` sets `DATABASE_URL` (that project keeps its own database after a Switch), and when `BETTER_AUTH_SECRET` is set (web UI login becomes active on PostgreSQL). Pass every warning on to the user.

When nothing refuses, it creates or reuses the skill's container: PostgreSQL 17 on `127.0.0.1` only, on port 5432 or the next free one, restarting with Docker. Running it again is safe. It prints the port and the path of the credentials file.

The credentials file holds the database password. Never print, read aloud or copy its contents.

## rehearse

Run `preflight` first; `rehearse` refuses when the skill's container is not running. Archon can keep running throughout, and nothing needs the user's approval. `rehearse`:

1. Copies `archon.db` and its WAL, as plain files, into a new attempt folder `archon-pgsql/attempts/rehearsal-<UTC time>` under the Archon home, and opens only the copy. The live files are never opened, so they stay byte for byte the same. If Archon checkpoints during every copy it gives up; try again later.
2. Creates the throwaway database `archon_rehearsal` and has the installed Archon build its own schema there, with a scratch Archon home inside the attempt folder. Archon's output goes to `archon-schema.log` in the attempt folder.
3. Reads both schemas. Any Schema mismatch is written to `mismatch-report.md` in the attempt folder, whose path it prints, and nothing is copied. Show the user that report. Do not edit Archon, its schema or the SQLite file to make a mismatch go away.
4. Otherwise copies every row, converting values for the PostgreSQL column types, and runs Verification: the row count of every table, and a content checksum of every table over its rows in primary-key order. Then it resets the sequences.
5. Drops `archon_rehearsal`, whatever happened, as long as the skill's container is still reachable. If it is not, the next `rehearse` refuses until you run it with `--replace`.

The attempt folder's `rehearsal.json` records the outcome, the Snapshot, copy and Verification durations, each table's counts and checksums, and the Attempt number. Tell the user the copy and Verification durations: they estimate the downtime of a Migration. It also lists any known SQLite-only column the skill left out on purpose; each one is printed as a warning. Pass those on.

A passed Rehearsal records, in the skill's `state.json`, the skill version (a digest of the skill's code) and the Archon version it passed with.

## The Restart plan

A Migration stops Archon, and a Switch or Revert restarts it. Before any of them stops anything, there must be a Restart plan that the user approved: `restart-plan.md` in the skill's state folder (`archon-pgsql` under the Archon home). Write it like this:

1. Discover every process that keeps Archon running, and what supervises each:
   - a Windows scheduled task (`Get-ScheduledTask`) or service (`Get-Service`, `sc.exe qc`)
   - a systemd unit (`systemctl list-units`, with `--user` too)
   - a launchd agent or daemon (`launchctl list`)
   - pm2 (`pm2 list`)
   - a Docker container (`docker ps`)
   - a plain terminal

   Find the processes by their command line (`archon serve`, the Archon server, any `archon` CLI still running), and read the Archon home's `server.json` for the server's pid and port. A process can be supervised by more than one thing, for example pm2 started by a scheduled task. Follow each one to the top.
2. Write `restart-plan.md` with one section per process: what it is, its supervisor, and the exact commands to stop it, to start it and to confirm each. Add one section that confirms Archon is fully stopped:
   - no Archon process remains
   - the server port is closed
   - `server.json`'s pid no longer runs

   Stop a supervisor in a way that keeps it from restarting Archon behind you. For a process in a plain terminal, the steps are for the user to carry out; say so in the plan.
3. Show the plan to the user and ask for approval. Do not stop anything until they approve. When they do, append a line `Approved: <UTC time> by the user` to the plan. Never add that line without their approval. If they ask for changes, change the plan and ask again.

Switch and Revert reuse the approved plan. When the plan no longer matches what runs (a stop or confirm command fails, or a new supervisor appears), stop, fix the plan, and get it approved again.

## migrate

Run `preflight` first. Then, in this order:

1. Run `quiesce-check` while Archon is still running. It refuses unless:
   - the Restart plan is approved
   - a Rehearsal has passed with the current skill version and Archon version
   - Archon is on SQLite
   - no workflow run is `running`

   It lists any running runs. Tell the user which ones they are, and wait for them to finish or to be paused; never cancel a run yourself. Paused and approval-waiting runs are fine. When it says a Rehearsal is missing or out of date, run `rehearse` first.
2. Stop every Archon process by the plan, and run the plan's confirm steps. Do not go on until no Archon process remains, the server port is closed and `server.json`'s pid no longer runs.
3. Run `migrate`. It checks again that `server.json`'s process is gone and the port is closed, and refuses if not. It then takes the Snapshot: it copies `archon.db`, `-wal` and `-shm` as a set into `attempts/migration-<UTC time>` and opens only the copy. If a run is `running` in the Snapshot, it refuses and lists the runs: start Archon again by the plan, and begin again at step 1. Otherwise it runs the first Attempt:
   - It creates a new database and has Archon build its schema there.
   - It copies every row and verifies the row counts and the content checksums.
   - It runs `archon workflow runs --all --json` and `archon doctor` against a copy of the Snapshot and against the new database, and compares the results. The outputs are kept in the attempt folder's `archon-check` folder.
4. When `migrate` passes, it records the database as the Target. Before you switch, read both sides' outputs in `archon-check` yourself:
   - the same runs, with the same statuses
   - the same doctor checks, with the same results
   - the Database check passing on PostgreSQL

   If anything differs that the command did not catch, do not switch: tell the user what differs, and start Archon again on SQLite by the plan. Otherwise run `switch`, restart Archon by the plan, and prove it is on PostgreSQL as described under switch and revert. Tell the user the Target's name and the attempt folder.
5. When `migrate` fails, Archon stays stopped. Follow "When Verification fails" below, with `migrate --retry` in place of `rehearse --retry`; each retry copies the same Snapshot into a fresh database. A Migration takes at most three Attempts, and stops early when two in a row have the same failure signature. After the last failure, start Archon again on SQLite by the plan, confirm it with `archon version`, and tell the user what failed. The last Attempt's database is left in the skill's container for inspection.

A Schema mismatch or a failure to build the schema also stops the Migration. Start Archon again on SQLite by the plan, and show the user the report.

Never copy the Snapshot or any database out of the Archon home or the skill's container. They hold the user's data.

When a Migration replaces an earlier Target, the earlier one becomes a Retired target. The skill keeps it and never drops it. `migrate` and `status` print the command that removes one. Pass it on only if the user asks how to remove one, and never run it yourself.

## When Verification fails

A failed Verification appends a section to `verification-report.md` in the attempt folder and prints its path. The section names the Attempt, the failing tables, a sample of differing rows and the failure signature. A Migration's section can also name Archon's run list or doctor report. Every later Attempt of the same Rehearsal or Migration appends its own section to the same file.

1. Read the newest section. Investigate the cause in the skill's code and the Snapshot. Do not open the live `archon.db`.
2. Under that section's `root-cause analysis` heading, replace the placeholder with what went wrong and why. Under its `recommended fixes` heading, replace the placeholder with the fixes. Edit only those two placeholders; never change or delete anything else in the file, including earlier sections.
3. Apply a fix only when it lies entirely in the skill's own conversion and mapping code: `src/convert.ts`, `src/plan.ts` (the column mapping and the known-drift list) and `src/timestamps.ts`. For a Migration, `src/archon-check.ts` (how both sides' Archon output is compared) is in that list too. Never change Archon's source, Archon's schema, the Source database, the Snapshot or any other file under the Archon home.
4. When a fix needs anything else, write it under recommended fixes as a recommendation for the user, and stop. Tell the user what it needs and why.
5. After a fix, run `rehearse --retry` (or `migrate --retry`). It runs the next Attempt on the same Snapshot.
6. Stop, and tell the user, when two consecutive Attempts have the same failure signature. The command says so, and `--retry` then refuses. It also refuses after three Attempts. Do not get round either refusal by starting a new Rehearsal or Migration without `--retry`. Report to the user instead.

A fix changes the skill version, so the next Migration needs a new passed Rehearsal first. A fix made during a Migration still applies to that Migration's next Attempt.

Sample values of columns that may hold credentials are hidden in the report. Never copy such values into the report, or into anything else, from the Snapshot or the database.

When it refuses because `archon_rehearsal` already exists, another Rehearsal is running or one was interrupted. Ask the user whether one is running; if not, run `rehearse --replace`.

The Snapshot in the attempt folder is a full copy of the SQLite database. It is kept as evidence. Tell the user its folder; they can delete old attempt folders themselves.

## switch and revert

Both commands change one file, the Archon home's `.env`, and in it only the line that assigns `DATABASE_URL`. Each first copies the file to `archon-pgsql/backups/env-<UTC time>` under the Archon home and prints the backup's path. Neither copies any data between the databases, and neither opens the live SQLite files. Never edit `.env` yourself to do what they do.

Each also records, in `state.json`, a summary of both sides: per-table row counts, the highest workflow event order, and each table's latest timestamp. The SQLite side is read from a fresh copy of the live files; the PostgreSQL side from the database being switched to or left. A Migration records the first summary.

Run them with Archon stopped. Stop it by the approved Restart plan, run the command, then start it again. If Archon wrote after the summary was taken, the next Switch could not see it.

- `switch` sets the `DATABASE_URL` line to the Target database's URL. When Archon was on SQLite, it first records the line it replaces, or that there was none, in the skill's `state.json`. It refuses when there is no Target yet, when the skill's container is not running, and when `DATABASE_URL` names a database the skill did not configure. Never remove the user's own setting to get past that refusal; explain it and let the user decide.
- `switch` also refuses when the databases have Diverged: either side has gained data since the last Migration, Switch or Revert. It prints what each side gained. It also refuses when it cannot tell, for example for a Target from before the skill recorded summaries. Show the user what each side gained and offer exactly the two options it prints:
  1. The default: a fresh Migration into a new database named with the UTC date. Run `quiesce-check` and `migrate` as described under migrate. The current Target becomes a Retired target and is kept.
  2. A plain Switch to the existing Target, copying nothing: `switch --use-existing-target`. Archon on PostgreSQL will then not see what SQLite gained.

  Never offer, or attempt, a fresh Migration into the existing Target. Never use `--use-existing-target` unless the user chose it. When nothing has Diverged, `switch` copies nothing and just switches.
- `revert` restores the recorded line exactly, or removes the line when there was none. Before that it prints how many workflow runs and conversations exist only in PostgreSQL. Tell the user those counts before you restart Archon: those runs and conversations stay in PostgreSQL, and Archon will not show them on SQLite (ADR-0001). If it warns that it could not count them, pass that on. It refuses when the line now names a database the skill did not write; the user changed it, so leave it alone.

Both commands print the URL nowhere; it holds the database password. Never print, read aloud or copy the `DATABASE_URL` line or a backup's contents.

After either command succeeds:

1. Restart Archon by the approved Restart plan: stop and start every process it lists, and run its confirm steps. If there is no approved plan, write one and get it approved first, as described under The Restart plan.
2. Run `archon version` on the host. Its `Database:` line must name the expected backend: `postgresql` after `switch`, `sqlite` after `revert`.
3. Find the restarted server's database-selection line in its log: a `db.connection_..._selected` entry written after the restart (`db.connection_sqlite_selected` on SQLite). Archon's logs are under the Archon home's `logs` folder, unless the user's supervisor sends them elsewhere. It must name the same backend.
4. Report success only when both agree with the expected backend. If either disagrees, or the log line is missing, say exactly what each showed and stop. A `DATABASE_URL` set in the shell, the user environment or a supervisor's environment can override `.env`; `switch` and `revert` warn when they see one in the shell or user environment.

## status

`status` shows:

- the active database: what the Archon home's `.env` selects
- the Target, and the Retired targets with the command that removes one
- the last Rehearsal and the last passed one, with its skill and Archon versions and whether those are still current
- whether the databases have Diverged since the last Migration, Switch or Revert

It changes nothing. Show the user its output. A `DATABASE_URL` in the shell or user environment can override `.env`; `status` warns when it sees one.

## Which database is Archon using?

Run `archon version` on the host. Its `Database:` line names the backend (`sqlite` or `postgresql`) that Archon selects from your shell and the Archon home's `.env`. A server started by a supervisor with its own environment can differ; say so if the user runs one, and check the server's database-selection log line as described under switch and revert.
