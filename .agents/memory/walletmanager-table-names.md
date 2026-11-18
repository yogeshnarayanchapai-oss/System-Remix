---
name: Wallet Manager table names
description: Why Wallet Manager's Replit database tables use a prefix in the shared monorepo database.
---

Wallet Manager data tables and enums use the `wm_` prefix in PostgreSQL's public schema.

**Why:** The same Replit database is already used by another API artifact with its own public `users` table and related schema. Prefixing preserves both products without renaming or replacing existing data.

**How to apply:** Keep new Wallet Manager tables and enums prefixed `wm_`; map the original Supabase table names at the Wallet Manager API boundary.
