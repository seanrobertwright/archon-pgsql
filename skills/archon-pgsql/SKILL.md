---
name: archon-pgsql
description: Moves an Archon installation from its SQLite database to PostgreSQL in Docker, switches Archon between the two, and reverts it to SQLite. Use when the user asks to move, migrate or switch Archon to Postgres or PostgreSQL, to revert or go back to SQLite, to set up Postgres for Archon, or asks which database Archon is using.
---

# archon-pgsql

This version of the skill delivers one command, `preflight`. It checks the Archon installation and brings up the PostgreSQL container that the rest of the skill builds on. Rehearsal, Migration, Switch, Revert and status are not available yet. If the user asks for one of them, say so plainly and offer to run `preflight` to get the installation ready. Do not improvise a migration by other means.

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

## Which database is Archon using?

Run `archon version` on the host. Its `Database:` line names the backend (`sqlite` or `postgresql`) that Archon selects from your shell and the Archon home's `.env`. A server started by a supervisor with its own environment can differ; say so if the user runs one.
