# archon-pgsql

Moves an Archon installation's data from its SQLite database to a PostgreSQL database run in Docker, and lets the operator choose which one Archon uses.

## Language

**Source database**:
The Archon installation's SQLite file (`archon.db`). It is read, never written or deleted.
_Avoid_: old DB, legacy DB

**Target database**:
The PostgreSQL database, in the skill's Docker container, that the latest Migration filled and that a Switch points Archon at. One container can hold several databases; only the latest is the Target.
_Avoid_: new DB, server DB

**Retired target**:
A Target database that a later Migration replaced. The skill keeps it and never deletes it; removing one is a manual step.
_Avoid_: old target, stale database

**Diverged**:
The state in which the Source database and the current Target database each hold data the other lacks, because Archon wrote to both at different times.
_Avoid_: out of sync, conflicted

**Migration**:
A one-way copy of all Archon data from the Source database into the Target database.
_Avoid_: sync, import, port

**Quiesce**:
Bringing Archon to a stop with no workflow run in progress, so the Source database cannot change during a Migration. Paused and approval-waiting runs are allowed.
_Avoid_: freeze, maintenance mode

**Snapshot**:
A consistent copy of the Source database that a Migration or Rehearsal reads instead of the live file. A Migration takes it after Quiesce; a Rehearsal takes it while Archon keeps running.
_Avoid_: backup, dump

**Schema mismatch**:
A table or column in the Source database with no Target counterpart, or a required Target column the Source cannot fill. Any Schema mismatch stops the Migration.
_Avoid_: drift, incompatibility

**Mismatch report**:
The markdown file that records every Schema mismatch found by one Migration attempt.
_Avoid_: error log

**Rehearsal**:
A full copy-and-verify of a live Snapshot into a throwaway database while Archon keeps running, used to find Schema mismatches and conversion faults, and to measure downtime, before a Migration. Required before the first Migration.
_Avoid_: dry run, test migration

**Attempt**:
One pass of copying the Snapshot into a freshly emptied Target database and verifying it. A Migration may take several Attempts.
_Avoid_: run (an Archon workflow run is a different thing), try

**Verification**:
The checks that must all pass on an Attempt before a Switch is allowed: per-table row counts, per-table content checksums, and an Archon-level comparison of Source and Target.
_Avoid_: validation, test

**Verification report**:
The markdown file for one Migration that collects, for every failed Attempt, what failed, a root-cause analysis and the recommended fixes. Each new failure is appended to it.
_Avoid_: RCA file, failure log

**Failure signature**:
A short text naming which Verification checks failed in which tables (and, for checksums, which columns). Two Attempts that fail the same way have the same signature, which ends the retries.
_Avoid_: error code, fingerprint

**Restart plan**:
The user-approved record of every process that keeps Archon running on this installation, and how to stop, start and confirm each. Quiesce, Switch and Revert all follow it.
_Avoid_: service config, stop script

**Switch**:
Changing which database Archon uses, by setting or unsetting `DATABASE_URL` and restarting Archon. A switch copies no data.
_Avoid_: cutover, toggle

**Revert**:
A Switch back to the Source database. Archon then sees the data as it was at Migration time. Anything written while on Postgres stays only in the Target database.
_Avoid_: rollback, switch back, downgrade
