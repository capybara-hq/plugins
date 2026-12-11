---
"@capybara-hq/plugin-example-counter": patch
---

`counter@1` now offers only the SDK's `readUsageCounters` (the current count in the admin
overview's usage counters) instead of the custom `get()` method. An isolated counter may offer only
the SDK's methods, and a cross-extension custom method is not part of the contract.
