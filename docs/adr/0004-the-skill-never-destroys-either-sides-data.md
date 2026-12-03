# The skill never deletes data on either side

Nothing in the skill deletes or writes:

- the live SQLite file
- its `-wal` and `-shm` files
- any PostgreSQL database that Archon has ever been switched to

The Migration reads from a Snapshot: a copy of the three SQLite files taken after Archon is stopped, or taken with SQLite's online backup API during a Rehearsal. Opening the live file, even read-only, can checkpoint and remove its WAL. When the two sides have Diverged, a new Migration goes into a new database, and the previous one becomes a Retired target. The only databases the skill drops are throwaway ones Archon never used: the Rehearsal database, and the database of an Attempt that failed Verification. Cleaning up Retired targets is a manual step the skill explains but does not perform.
