# Code review: ticket 6, Switch and Revert

**Stats:**

- Files Modified: 9
- Files Added: 2
- Files Deleted: 0
- New lines: about 810
- Deleted lines: 19

## Issues

```text
severity: medium
file: skills/archon-pgsql/src/env-file.ts
line: DATABASE_URL_LINE
issue: A UTF-8 byte-order mark before a first-line DATABASE_URL hid the line from switch.
detail: The env file is read as latin1, so a BOM shows up as three characters that the line regex did not
  allow. preflight's parser trims the BOM (String.prototype.trim strips U+FEFF) and sees the line.
  switch did not, so it would have appended a second DATABASE_URL line.
suggestion: Allow an optional latin1 BOM in the line regex and strip it before reading the value.
status: fixed in this change; covered by a new switch-then-revert case.
```

```text
severity: low
file: skills/archon-pgsql/src/env-file.ts
line: EnvText.fromBytes
issue: A file whose lines end with a lone CR (classic Mac) is read as one line.
detail: A DATABASE_URL on any line after the first would then go undetected, and switch would append a line.
  No current tool writes such files, and dotenv parsers treat them the same way.
suggestion: Leave as is unless an installation turns up with CR-only line endings.
status: not fixed.
```

```text
severity: low
file: skills/archon-pgsql/src/switch.ts
line: writeEnv
issue: A process killed between write and rename leaves a `.env.archon-pgsql-<uuid>.tmp` file in the Archon home.
detail: Archon does not read it, and the real env file is unchanged in that case. It can hold the URL with the password.
  It is written with the env file's mode.
suggestion: Acceptable; the temp name is unique and the window is short.
status: not fixed.
```

## Checked and fine

- The password-bearing URL never reaches stdout or stderr. Refusals and warnings name only the database.
- The state is written before the env file. A failed env write leaves a correct record of the line that is still in place.
- Neither command opens the live SQLite files; revert opens only the Target's Snapshot, read-only.
- `preflight` and `rehearse` spread the previous state, so they keep `target` and `originalDatabaseUrl`.
