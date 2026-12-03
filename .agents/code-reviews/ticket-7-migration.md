# Code review: ticket 7, Migration

**Stats:**

- Files Modified: 11
- Files Added: 5
- Files Deleted: 0
- New lines: about 2000
- Deleted lines: about 385 (most of them moved from `rehearse.ts` into `attempt.ts`)

## Issues

```text
severity: medium
file: skills/archon-pgsql/src/archon-check.ts
line: doctorChecks
issue: Doctor checks that share a name were keyed by that name alone, so one overwrote the other.
detail: Archon prints several checks per provider under one name ("codex: Codex binary",
  "codex: Codex setup environment"). A failure in the first codex check on one side only was
  masked by the second, and the Archon-level comparison passed.
suggestion: Key the second and later checks of a name as "<name> (<n>)", in the order printed.
status: fixed in this change; covered by a new compareDoctor test.
```

```text
severity: low
file: skills/archon-pgsql/src/migrate.ts
line: beginNew
issue: A failed CREATE DATABASE left a new attempt folder with no migration.json.
detail: The next `migrate --retry` then read that folder as the newest Migration and crashed on the
  missing record, instead of refusing with a reason.
suggestion: Record the Attempt as refused, with the error, when the database cannot be created.
status: fixed in this change.
```

```text
severity: low
file: skills/archon-pgsql/src/migrate.ts
line: checkPreconditions
issue: migrate --retry refused after any fix to the skill's code.
detail: A fix changes the skill version, and the retry re-checked that the last passed Rehearsal had
  the current version. That made the fix-and-retry loop in SKILL.md impossible.
suggestion: Check the Rehearsal only when a Migration starts; a retry continues one that passed it.
status: fixed in this change; the corrupted-conversion test now changes the code before retrying.
```

## Checked and left as is

- The host passes the Attempt database's URL, which holds the password, to the installed Archon in
  its environment only, as `rehearse` does. Archon's own stderr goes to `archon.log` in the scratch
  homes; the skill does not control what Archon logs there.
- Two `migrate --retry` runs at once: CREATE DATABASE of the next Attempt's name lets only one
  through, and the winner re-reads the record before it writes, as `rehearse --retry` does.
- The bash entry point's `quiesce-check` and `migrate` paths are exercised by CI on Linux; this
  review ran the PowerShell entry point on Windows, with the fake and with the real installed Archon
  (0.17.1) on a fixture in a throwaway Archon home.
