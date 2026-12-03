# The skill never deletes data on either side

Nothing in the skill deletes or writes:

- the live SQLite file
- its `-wal` and `-shm` files
- any PostgreSQL database that Archon has ever been switched to

The Migration reads from a Snapshot: a copy of the three SQLite files taken after Archon is stopped. A Rehearsal, which runs while Archon keeps writing, copies the database file and its WAL as plain bytes, and keeps the copy only when the database file's size and modification time and the WAL's header did not change during the copy. Only the copy is opened. Opening the live file, even read-only, can checkpoint and remove its WAL.

We first chose SQLite's online backup API for the Rehearsal, and dropped it: Bun's SQLite client does not expose it, and the skill's code runs in a Linux container where, on Docker Desktop, SQLite's file locks and the `-shm` memory map are not shared with the host's Archon process. Opening the live file there would be unsafe and would write to `-shm`. When the two sides have Diverged, a new Migration goes into a new database, and the previous one becomes a Retired target. The only databases the skill drops are throwaway ones Archon never used: the Rehearsal database, and the database of an Attempt that failed Verification. Cleaning up Retired targets is a manual step the skill explains but does not perform.
