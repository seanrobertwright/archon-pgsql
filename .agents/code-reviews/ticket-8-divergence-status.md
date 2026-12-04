# Code review: ticket 8, Divergence, Retired targets and status

**Stats:**

- Files Modified: 12
- Files Added: 5
- Files Deleted: 0
- New lines: about 880
- Deleted lines: about 40

## Issues

```text
severity: medium
file: skills/archon-pgsql/src/sync.ts
line: readSides
issue: An error while summarizing either side aborted revert before it restored .env.
detail: revert summarizes both sides before it writes the env file. A SQLite copy that would not
  open, or a PostgreSQL query that failed, threw out of revert, leaving Archon pointed at
  PostgreSQL. The first CLI run of the old switch tests, whose live "SQLite files" were random
  bytes, showed it.
suggestion: Warn and record that side as unknown (null). A later Switch then cannot tell whether
  the databases have Diverged and refuses with the same two options, which is the safe outcome.
status: fixed in this change, for both sides.
```

```text
severity: low
file: tests/switch.test.ts
line: beforeAll
issue: The live SQLite stand-ins were random bytes, which switch and revert can no longer read.
detail: Both commands now copy the live files to summarize them. The test's promise, that the live
  files stay byte for byte the same, still holds, and is now checked against a real WAL database
  held open as Archon holds it.
suggestion: Use the shared SQLite fixture. Those tests' Target is built by hand with no summary,
  so they switch with --use-existing-target; divergence has its own tests.
status: fixed in this change.
```

## Checked and left as is

- Archon's own writes: running the real `archon version`, `project list` and `workflow runs`
  against a fixture changed nothing. `archon doctor` added a local user and identity, but only to a
  database that had none, which a real installation never is. `remote_agent_schema_version`, which
  Archon rewrites when it starts, is left out of the comparison. Any other startup write would show
  by table name in the Diverged report.
- Cost: the SQLite summary is one scan per `*_at` column. It runs on a scratch copy of the live
  files, which is removed afterwards. For a database of a few hundred MB that is seconds, at a
  moment when Archon is stopped anyway.
- preflight rewrites `state.json` with a spread of what is there, so the sync record survives it.
- The Retired-target removal command uses an unquoted identifier. The skill's database names are
  lower-case letters, digits and underscores, so the same text works in bash and PowerShell.
