---
name: archon-pgsql
description: Moves an Archon installation from its SQLite database to PostgreSQL in Docker, switches Archon between the two, and reverts it to SQLite. Use when the user asks to move, migrate or switch Archon to Postgres or PostgreSQL, to revert or go back to SQLite, to set up Postgres for Archon, or asks which database Archon is using.
---

# archon-pgsql

This version of the skill delivers four commands. `preflight` checks the Archon installation and brings up the PostgreSQL container that the rest of the skill builds on. `rehearse` copies a Snapshot of the live SQLite database into a throwaway PostgreSQL database while Archon keeps running, and verifies the copy, to find Schema mismatches and conversion faults before any downtime. `switch` points Archon at the Target database, and `revert` points it back at the SQLite Source database. Migration, which fills the Target database, and status are not available yet, so `switch` refuses until a Migration has recorded a Target. If the user asks for a Migration or status, say so plainly and offer to run `preflight` and `rehearse`. Do not improvise a migration by other means, and never point `DATABASE_URL` at a database by hand.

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

It warns, and carries on, when the Archon version is outside the tested range, when a registered project's `.archon/.env` sets `DATABASE_URL` (that project keeps its own database after a Switch), and when `BETTER_AUTH_SECRET` is set (web UI login becomes active on PostgreSQL). Pass every warning on to the user.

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

## When Verification fails

A failed Verification appends a section to `verification-report.md` in the attempt folder and prints its path. The section names the Attempt, the failing tables, a sample of differing rows and the failure signature. Every later Attempt of the same Rehearsal appends its own section to the same file.

1. Read the newest section. Investigate the cause in the skill's code and the Snapshot. Do not open the live `archon.db`.
2. Under that section's `root-cause analysis` heading, replace the placeholder with what went wrong and why. Under its `recommended fixes` heading, replace the placeholder with the fixes. Edit only those two placeholders; never change or delete anything else in the file, including earlier sections.
3. Apply a fix only when it lies entirely in the skill's own conversion and mapping code: `src/convert.ts`, `src/plan.ts` (the column mapping and the known-drift list) and `src/timestamps.ts`. Never change Archon's source, Archon's schema, the Source database, the Snapshot or any other file under the Archon home.
4. When a fix needs anything else, write it under recommended fixes as a recommendation for the user, and stop. Tell the user what it needs and why.
5. After a fix, run `rehearse --retry`. It runs the next Attempt on the same Snapshot.
6. Stop, and tell the user, when two consecutive Attempts have the same failure signature. `rehearse` says so, and `rehearse --retry` then refuses. It also refuses after three Attempts. Do not get round either refusal by starting a new Rehearsal without `--retry`. Report to the user instead.

Sample values of columns that may hold credentials are hidden in the report. Never copy such values into the report, or into anything else, from the Snapshot or the database.

When it refuses because `archon_rehearsal` already exists, another Rehearsal is running or one was interrupted. Ask the user whether one is running; if not, run `rehearse --replace`.

The Snapshot in the attempt folder is a full copy of the SQLite database. It is kept as evidence. Tell the user its folder; they can delete old attempt folders themselves.

## switch and revert

Both commands change one file, the Archon home's `.env`, and in it only the line that assigns `DATABASE_URL`. Each first copies the file to `archon-pgsql/backups/env-<UTC time>` under the Archon home and prints the backup's path. Neither copies any data, and neither opens the live SQLite files. Never edit `.env` yourself to do what they do.

- `switch` sets the `DATABASE_URL` line to the Target database's URL. When Archon was on SQLite, it first records the line it replaces, or that there was none, in the skill's `state.json`. It refuses when there is no Target yet, when the skill's container is not running, and when `DATABASE_URL` names a database the skill did not configure. Never remove the user's own setting to get past that refusal; explain it and let the user decide.
- `revert` restores the recorded line exactly, or removes the line when there was none. Before that it prints how many workflow runs and conversations exist only in PostgreSQL. Tell the user those counts before you restart Archon: those runs and conversations stay in PostgreSQL, and Archon will not show them on SQLite (ADR-0001). If it warns that it could not count them, pass that on. It refuses when the line now names a database the skill did not write; the user changed it, so leave it alone.

Both commands print the URL nowhere; it holds the database password. Never print, read aloud or copy the `DATABASE_URL` line or a backup's contents.

After either command succeeds:

1. Restart Archon. Stop and start every Archon process the way the user runs it (a supervisor, a service, a scheduled task, a container or a terminal). If you do not know how the user runs Archon, ask before stopping anything.
2. Run `archon version` on the host. Its `Database:` line must name the expected backend: `postgresql` after `switch`, `sqlite` after `revert`.
3. Find the restarted server's database-selection line in its log: a `db.connection_..._selected` entry written after the restart (`db.connection_sqlite_selected` on SQLite). Archon's logs are under the Archon home's `logs` folder, unless the user's supervisor sends them elsewhere. It must name the same backend.
4. Report success only when both agree with the expected backend. If either disagrees, or the log line is missing, say exactly what each showed and stop. A `DATABASE_URL` set in the shell, the user environment or a supervisor's environment can override `.env`; `switch` and `revert` warn when they see one in the shell or user environment.

## Which database is Archon using?

Run `archon version` on the host. Its `Database:` line names the backend (`sqlite` or `postgresql`) that Archon selects from your shell and the Archon home's `.env`. A server started by a supervisor with its own environment can differ; say so if the user runs one, and check the server's database-selection log line as described under switch and revert.
