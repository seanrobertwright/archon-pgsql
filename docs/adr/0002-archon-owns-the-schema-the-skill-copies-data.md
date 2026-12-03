# Archon creates the PostgreSQL schema; the skill copies only data, driven by both live schemas

The skill never writes DDL. It lets the installed Archon version build the Target schema with its own bundled `000_combined.sql`. It then copies the intersection of columns table by table, converting each value according to the Postgres column type, with triggers disabled (`session_replication_role = replica`). Afterwards it resets every sequence, including the `event_order` sequence and the event-sequence high-water row. A generic migrator such as pgloader would infer types from SQLite, and the result would not match what Archon's convergence expects on later upgrades. Reading both live schemas, rather than keeping a hard-coded table list, is what lets one skill serve many Archon versions.

## Consequences

Any Schema mismatch stops the Migration and is written to a Mismatch report. A mismatch is a Source table or column with no Target counterpart, or a required Target column the Source cannot fill. The skill never drops data silently.
