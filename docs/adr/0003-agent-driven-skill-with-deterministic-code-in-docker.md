# An agent skill drives deterministic code that runs in a Docker container

The project is an Agent Skills folder (`SKILL.md` plus scripts) that Claude Code, Codex and pi can all load. It is not a Claude Code plugin and not a standalone CLI. The user's coding agent runs the steps, writes the root-cause analysis when Verification fails, and applies fixes, within limits:

- fixes touch only the skill's conversion code
- at most 3 Attempts per Migration
- the loop stops when the same failure repeats

Copying, converting and checksumming are TypeScript on a pinned `oven/bun` image, run inside Docker. Docker is already required for PostgreSQL, so the skill's only host prerequisites are Docker and Archon itself; release-binary installs have no Bun on the host.

## Considered Options

- **Contributing an `archon db migrate` command upstream.** Rejected for now, because the RCA-and-retry loop needs an agent and does not fit inside Archon's CLI.
