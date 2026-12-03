# Code review: ticket 5, checksum Verification and the Verification report

**Stats:**

- Files Modified: 12
- Files Added: 6
- Files Deleted: 0
- New lines: about 900
- Deleted lines: about 50

## Fixed during review

```text
severity: medium
file: skills/archon-pgsql/src/rehearse.ts
issue: Two concurrent `rehearse --retry` runs could both pass the retry check and the second overwrite the first's Attempt.
detail: The retry check ran before CREATE DATABASE, which is what serialises Rehearsals. A run that checked, then waited while another ran a whole Attempt, would write the same Attempt number again.
suggestion: Fixed: the check runs again after CREATE DATABASE and the run refuses (dropping the database) if the newest Rehearsal changed.
```

```text
severity: low
file: skills/archon-pgsql/src/rehearse.ts
issue: `--retry` on a Rehearsal whose Snapshot the user deleted failed late with a SQLite open error.
suggestion: Fixed: retryTarget refuses up front when the Snapshot file is gone.
```

## Open (accepted)

```text
severity: low
file: skills/archon-pgsql/src/rehearse.ts
issue: The state file update is a read-modify-write with no lock.
detail: preflight and rehearse-finish both rewrite state.json. If they finish at the same moment, one of them can lose the other's fields. Each re-reads the file just before writing, and both are run by one agent in sequence, so this is unlikely.
suggestion: Serialise with a lock file if more commands start writing state.json (ticket 7).
```

```text
severity: low
file: skills/archon-pgsql/src/verify.ts
issue: The key values of a sensitive table's rows are hidden too, so a differing env-var row is identified only by length.
detail: SENSITIVE_TABLE hides every column of the table, including its UUID id. This is the safe default; diagnosis can still use the table, the column names and the counts.
suggestion: Leave as is unless an RCA needs it.
```

```text
severity: low
file: skills/archon-pgsql/bin/archon-pgsql
issue: A retry overwrites the previous Attempt's archon-schema.log.
suggestion: Acceptable: the log matters only when Archon failed, and then that Attempt's own refusal points to it.
```
