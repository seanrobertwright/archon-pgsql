# Code review: ticket 9, Archon version fixture matrix in CI

**Stats:**

- Files Modified: 8
- Files Added: 7
- Files Deleted: 0
- New lines: about 700
- Deleted lines: about 15

## Issues

```text
severity: high
file: skills/archon-pgsql/src/convert.ts
line: toPg (uuid case)
issue: Rehearsal failed on every real Archon database: SQLite's default ids are not dashed.
detail: Archon's SQLite schema makes ids with lower(hex(randomblob(16))), 32 hex digits with no
  dashes. The converter accepted only the dashed form, so the first real-release fixture failed
  with 'cannot convert "9db29f49..." to uuid'. The hand-written 0.17.1 fixture only used dashed
  ids, which hid it.
suggestion: Accept the bare form and write it dashed, as PostgreSQL prints a uuid; give both sides
  the same canonical text.
status: fixed in this change (asUuid), with a unit test and the property test generating bare ids.
```

```text
severity: medium
file: skills/archon-pgsql/src/archon-check.ts
line: normalize, compareRuns
issue: The Archon-level run comparison would report bare SQLite ids as differing from PostgreSQL's.
detail: Sibling of the issue above. Archon prints codebase_id (and run ids keyed by byId) undashed
  from SQLite and dashed from PostgreSQL, so compareRuns would flag a difference that is not one.
suggestion: Normalize with the same asUuid on both sides.
status: fixed in this change, with a unit test.
```

```text
severity: low
file: README.md
line: Archon version matrix
issue: The README called the list "the current minor release and the two before it".
detail: Archon 0.18.0 was released on 2026-12-02, so the 0.15 to 0.17 list the ticket asks for no
  longer ends at the current release. A dated claim like this goes stale silently.
suggestion: Describe the list as three consecutive minor releases; adding 0.18 is a separate
  change to the list.
status: fixed in this change.
```

```text
severity: low
file: skills/archon-pgsql/src/convert.ts
line: asUuid
issue: Ids that Archon also keeps inside JSON or text columns stay undashed after the copy.
detail: Only uuid-typed columns are dashed. A JSON field holding the same id keeps SQLite's bare
  form, so Archon on PostgreSQL could compare the two as strings and miss. On Archon 0.17.2 the
  Migration's Archon-level check (run list and doctor) passed, so no reader of these values is
  known to break.
suggestion: Keep the matrix's Archon-level check; it is the place a regression would show.
status: accepted risk, recorded here.
```

No other technical issues found. The CI jobs have `contents: read` only, release binaries are
checked against the release's `checksums.txt`, no token is sent, and the fixture is built in and
deleted from a scratch folder under the system temp folder.
