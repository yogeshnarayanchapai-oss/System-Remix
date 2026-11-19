---
name: Wallet Manager role scopes
description: Product rule for global totals versus role-scoped Wallet Manager data.
---

All total and count summaries must include every account for every role. Transaction lists, account selection, NPR transaction entry, and transfers remain restricted by the user's assigned account access.

**Why:** The user explicitly requested consistent all-account totals after seeing a global dashboard amount disagree with a role-scoped party ledger.

**How to apply:** Use server-side aggregate-only endpoints for global totals; do not loosen row-level account access to make totals global. Make it clear when a detail list only includes rows visible to the current user.
