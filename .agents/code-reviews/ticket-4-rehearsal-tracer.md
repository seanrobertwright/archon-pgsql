# Code review: ticket 4, Rehearsal tracer bullet

**Stats:**

- Files Modified: 13
- Files Added: 20
- Files Deleted: 0
- New lines: about 3,900, of which the two vendored Archon 0.17.1 schema fixtures are about 1,870
- Deleted lines: about 120

## Issues

```text
severity: medium
file: skills/archon-pgsql/src/snapshot.ts
line: 84
issue: The Snapshot fails instead of retrying when the live WAL is deleted during the copy.
detail: When an Archon process closes the last connection, SQLite checkpoints and deletes archon.db-wal. If that happens between the WAL's first mark and its copy, copyFile throws ENOENT and the whole Rehearsal stops. Short-lived Archon CLI processes make this likely on a busy installation.
suggestion: Ignore ENOENT on the WAL copy. The marks taken next differ from the first ones (the WAL is gone, and the checkpoint changed the database file), so the copy is retried.
```

```text
severity: low
file: skills/archon-pgsql/src/rehearse.ts
line: 200
issue: The docstring and SKILL.md promise that the throwaway database is always dropped.
detail: rehearseFinish returns before the try/finally when the skill's container cannot be reached, so archon_rehearsal is then left behind, and the next rehearse refuses until --replace.
suggestion: State the exception in the docstring and SKILL.md.
```

```text
severity: low
file: skills/archon-pgsql/src/rehearse.ts
line: 153
issue: Two Rehearsals in the same second fail with a bare EEXIST.
detail: CREATE DATABASE already makes the second one refuse. A leftover folder with the same name (for example after --replace within a second) only produced a raw errno message.
suggestion: Turn EEXIST into a plain message.
```

```text
severity: low
file: skills/archon-pgsql/src/source.ts
line: 30
issue: The row-count query was written twice.
detail: readSourceSchema built the same count(*) query as countSourceRows.
suggestion: Call countSourceRows.
```

Checked and not an issue:

- The database URL, which holds the password, reaches the host only on rehearse-begin's stdout, captured into a variable and passed to Archon in its environment. The CLI test asserts that no `postgres://` URL appears in the output.
- Identifiers in dynamic SQL come from the two live schemas and are always quoted with `quoteIdent`. Values go through COPY escaping (`copyField`) or bound parameters.
- `session_replication_role = replica` is set with SET LOCAL, inside each table's transaction, so it never leaks into the connection.
- `--replace` can drop the database of a Rehearsal that is between its two halves and holds no connection. SKILL.md tells the agent to ask the user whether a Rehearsal is running first.
- JSON canonical text parses numbers as doubles, so two integers above 2^53 that differ only beyond double precision would compare equal. This matters for the checksums of ticket 5, not for row counts here.

## Outcome

All four issues were fixed before commit. `bun run check` passes, and the full suite (34 tests) passes on Windows through the PowerShell entry point against Docker Desktop. The bash entry point is covered by CI on Linux, and shellcheck passes locally.
