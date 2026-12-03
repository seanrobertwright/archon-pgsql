---
name: archon-pgsql
description: Moves an Archon installation from its SQLite database to PostgreSQL in Docker, switches Archon between the two, and reverts it to SQLite. Use when the user asks to move, migrate or switch Archon to Postgres or PostgreSQL, to revert or go back to SQLite, to set up Postgres for Archon, or asks which database Archon is using.
---

# archon-pgsql

This version of the skill delivers two commands. `preflight` checks the Archon installation and brings up the PostgreSQL container that the rest of the skill builds on. `rehearse` copies a Snapshot of the live SQLite database into a throwaway PostgreSQL database while Archon keeps running, to find Schema mismatches and conversion faults before any downtime. Migration, Switch, Revert and status are not available yet. If the user asks for one of them, say so plainly and offer to run `preflight` and `rehearse`. Do not improvise a migration by other means.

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
4. Otherwise copies every row, converting values for the PostgreSQL column types, resets the sequences and compares the row count of every table.
5. Drops `archon_rehearsal`, whatever happened, as long as the skill's container is still reachable. If it is not, the next `rehearse` refuses until you run it with `--replace`.

The attempt folder's `rehearsal.json` records the outcome, the Snapshot, copy and row-count durations, and each table's counts. Tell the user the copy and count durations: they estimate the downtime of a Migration. It also lists any known SQLite-only column the skill left out on purpose; each one is printed as a warning. Pass those on.

When it refuses because `archon_rehearsal` already exists, another Rehearsal is running or one was interrupted. Ask the user whether one is running; if not, run `rehearse --replace`.

The Snapshot in the attempt folder is a full copy of the SQLite database. It is kept as evidence. Tell the user its folder; they can delete old attempt folders themselves.

## Which database is Archon using?

Run `archon version` on the host. Its `Database:` line names the backend (`sqlite` or `postgresql`) that Archon selects from your shell and the Archon home's `.env`. A server started by a supervisor with its own environment can differ; say so if the user runs one.
