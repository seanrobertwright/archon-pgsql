# Archon 0.17.1 schemas

Test fixtures taken from Archon 0.17.1 (commit `4bc397da7`). Archon is MIT-licensed.

- `postgres-schema.sql`: Archon's bundled PostgreSQL schema, `migrations/000_combined.sql`, unchanged. The fake Archon in `../fake-archon` applies it the way Archon does when it opens a PostgreSQL database.
- `sqlite-schema.sql`: the tables, indexes and triggers Archon 0.17.1 creates in a fresh `archon.db`, read from its `sqlite_master`. The CLI tests build their SQLite fixtures from it.
