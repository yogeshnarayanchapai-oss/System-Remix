---
name: Wallet Manager exchange rates
description: Approved source and refresh expectations for Net Worth USD/NPR conversion.
---

Use ExchangeRate-API's open USD-base endpoint for the Wallet Manager's daily USD/NPR conversion, and credit the provider anywhere the rate is shown or used. Refresh at 6:00 AM Nepal time.

**Why:** The user wanted Google's published rate on a daily schedule, but Google has no supported public app API and its Finance terms restrict copying and redistribution. The user approved a free, daily-updated open rate API as the practical alternative.

**How to apply:** Keep the exchange source consistent across Settings and Net Worth calculations. Do not scrape Google Finance or silently switch providers; ask before changing the provider.
