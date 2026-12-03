# archon-pgsql

An agent skill for Claude Code, Codex and pi that moves an Archon installation's data from SQLite to PostgreSQL running in Docker, and lets the operator choose which database Archon uses.

This version delivers the skeleton: the skill folder, the install scripts, and the `preflight` command, which checks the installation and brings up the skill's PostgreSQL container. Rehearsal, Migration, Switch, Revert and status come in later versions.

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

`preflight` refuses, with a non-zero exit, when Docker is not running, when `DATABASE_URL` is already set to a database the skill did not configure, when `config.yaml` selects `store: files`, or when a container named `archon-postgres` or a volume named `archon-pgdata` exists that the skill did not create. Otherwise it creates or reuses a `postgres:17.12-alpine` container, restarting with Docker and allowing 200 connections, bound to `127.0.0.1`, on port 5432 or the next free port.

## What the skill keeps on disk

The skill's state folder is `archon-pgsql` under the Archon home (`~/.archon` unless `ARCHON_HOME` says otherwise):

- `credentials.json`: the database user and its random password, written with mode 0600. On Windows, the entry point also limits the folder's access list to the current user. The password is never printed or logged.
- `state.json`: the container, volume, image and port.

## Security notes

- The PostgreSQL port is bound to `127.0.0.1` only.
- The password reaches the PostgreSQL container as a file copied in before its first start, not as an environment variable, so `docker inspect` does not show it.
- The CLI container gets the Docker socket, which is equivalent to root access on the Docker host. It runs with no network, a read-only root filesystem and `no-new-privileges`, and on Linux as the invoking user.

## Development

Development needs Bun and Docker on the host.

```sh
bun install    # also points git at .githooks for the pre-commit check
bun run check  # typecheck, ESLint, markdownlint, banned-string check
bun test       # CLI tests against the real Docker daemon
```

The tests create containers and volumes named `apg-test-*` and remove them when they finish.

## Licence

MIT. See [LICENSE](LICENSE).
