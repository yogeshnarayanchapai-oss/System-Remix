---
name: Wallet Manager role scopes
description: Product rule for global totals versus role-scoped Wallet Manager data.
---

All totals and counts include every account for every role. USD/NPR transaction, transfer, and party-ledger activity lists include all rows; amounts and per-account balances show for assigned accounts, and are masked otherwise. Entries with no account (`None`) show their amounts. Editors may choose `None` on one side of a transfer, but any real account selected must be assigned and both sides cannot be `None`. Account lists, selectors, and writes remain access-scoped.

**Why:** The user explicitly clarified that all roles need the same totals and complete activity history, but editors must not see amounts from accounts they cannot access.

**How to apply:** Return activity rows through the server's masked-activity path, redact inaccessible amounts before sending them, and keep account choice and mutation policies scoped. Serve cross-role report metrics as aggregate-only results, not unmasked transaction rows. Include unlinked USD entries in party-ledger views and aggregates without duplicating legacy matches.
