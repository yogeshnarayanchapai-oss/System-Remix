---
name: PostgreSQL dump compatibility
description: Compatibility note for applying PostgreSQL 17 restore SQL to Replit-managed PostgreSQL.
---

When converting a PostgreSQL 17 custom dump to SQL for a Replit-managed PostgreSQL target, remove the emitted `SET transaction_timeout = 0;` statement if the target reports it as an unrecognized configuration parameter. Keep the rest of the import transactional and validate row counts and numeric totals before commit.

**Why:** The managed target rejected this PostgreSQL 17-only setting even though the data statements were compatible.

**How to apply:** Use this only when the restore fails specifically on `transaction_timeout`; do not suppress unrelated restore errors.
