# Revert returns to the Source database as it was; no data is copied back

Data moves one way only: SQLite to PostgreSQL. A Revert unsets `DATABASE_URL`, so Archon reopens the untouched `archon.db` exactly as it was at Migration time. Anything written while on Postgres stays only in Postgres, and the skill reports what that is before reverting. We rejected two-way sync because SQLite's schema is built by a separate code path in Archon (`sqlite-migrations.ts`, with its own completion fingerprint), so writing into it would roughly double the hard part. It would also break the rule that the Source database is never written.

## Consequences

Going back to Postgres after a Revert can leave both sides Diverged. The skill then makes a fresh Migration into a new database and keeps the old one as a Retired target, or it switches to the existing Target if the user chooses that. It never merges, and it never drops either side's data (see ADR-0004).
