---
name: Wallet Manager role scopes
description: Product rule for global totals versus role-scoped Wallet Manager data.
---

All totals and counts include every account for every role. USD/NPR transaction, transfer, and party-ledger activity lists include all rows; amounts and per-account balances show for assigned accounts, and are masked otherwise. Entries with no account (`None`) show their amounts. Editors may enter financial activity and net-worth records, and create parties; wallet-bound entries require access to the assigned account. Editors may choose `None` on one side of a transfer, but both sides cannot be `None`. Account creation, access, and settings remain admin-controlled.

**Why:** The user explicitly clarified that all roles need the same totals and complete activity history, editors must not see amounts from accounts they cannot access, and editors need to enter data throughout the app.

**How to apply:** Return activity rows through the server's masked-activity path, redact inaccessible amounts before sending them, and validate assigned-account access on wallet-bound writes. Permit shared financial records without an account where the UI supports `None`, plus net-worth entries and party creation. Keep account creation, user access, and settings admin-only. Serve cross-role report metrics as aggregate-only results, not unmasked transaction rows. Include unlinked USD entries in party-ledger views and aggregates without duplicating legacy matches.
