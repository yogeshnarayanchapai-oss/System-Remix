---
name: Wallet Manager timestamp comparisons
description: Preserve precision when comparing PostgreSQL timestamps in Wallet Manager restore checks.
---

When PostgreSQL rows are decoded to JavaScript `Date` objects, compare their epoch milliseconds directly. Do not pass a `Date` through `String(value)` before parsing: that string omits fractional seconds, so exact restored rows can be misclassified as conflicts.

**Why:** A restore verification compared every inserted row's timestamps at whole-second precision, falsely reported ID conflicts, and rolled back an otherwise valid restore.

**How to apply:** In Wallet Manager import, migration, idempotency, and equality checks, handle `Date` instances with `getTime()`; parse string timestamps only when the input is actually a string.
