# Code review: ticket 3, skeleton and preflight

**Stats:**

- Files Modified: 1
- Files Added: 25
- Files Deleted: 0
- New lines: 1954
- Deleted lines: 0

## Issues

```text
severity: high
file: skills/archon-pgsql/src/state.ts
line: 87
issue: Two preflights that start together can each write new credentials; the later write replaces the password the container was created with.
detail: ensureContainer reads no credentials, generates a password and writes it with an atomic rename that replaces any existing file. Run A creates the container with password A; run B, which also saw no file, overwrites it with password B and then fails on the container-name conflict. The database's password is then lost. "At most one credentials file" is enforced only by an in-process check.
suggestion: Create the credentials file with O_EXCL (flag 'wx'), and on EEXIST read back the winner's credentials instead of using the new ones.
```

```text
severity: low
file: skills/archon-pgsql/src/env-file.ts
line: 22
issue: A quoted value followed by an inline comment keeps its quotes.
detail: `DATABASE_URL="postgres://..." # note` does not match the quoted pattern, so the quotes stay in the value. A refusal still fires (the value is non-empty), but the skill's own URL written that way would not be recognised as its own.
suggestion: Accept an optional trailing `# comment` after the closing quote.
```

```text
severity: low
file: skills/archon-pgsql/SKILL.md
line: 18
issue: "refuses, and changes nothing" overclaims on Windows.
detail: archon-pgsql.ps1 creates the state folder and restricts its access list before the CLI runs, so a refused preflight can still leave an empty `archon-pgsql` folder.
suggestion: Say it creates no container, volume or credentials when it refuses.
```

Checked and not an issue: the `bind` alternative in `isPortClash` only sees start errors of a container whose only mount is a named volume; `execExitCode` polling is bounded by `pg_isready`'s own connect timeout; the password reaches neither the container environment nor any output (asserted by the reuse test).

## Outcome

All three issues were fixed before commit: `createCredentials` opens the file with O_EXCL and returns the winning credentials, the env-file parser accepts a comment after a quoted value, and `SKILL.md` no longer overclaims. The full suite passed afterwards through both entry points (PowerShell on Windows, bash on Linux).
