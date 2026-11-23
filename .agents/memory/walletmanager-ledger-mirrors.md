---
name: Wallet Manager ledger mirrors
description: Keep party transaction rows and NPR account balance-ledger rows synchronized.
---

Every party transaction with an NPR account has a matching `PARTY_RECEIVE` or `PARTY_PAY` row in the NPR balance ledger. Deleting the party transaction must delete its mirror row in the same database transaction; otherwise the balance history includes an entry that is absent from the party activity list.

**Why:** A deleted NPR settlement remained as a ledger credit and incorrectly increased the account balance by nearly NPR 2 million.

**How to apply:** Keep mirrored create, update, and delete operations atomic in the server. When investigating balance mismatches, check for `PARTY_RECEIVE` / `PARTY_PAY` ledger rows whose `source_id` no longer exists in party transactions.
