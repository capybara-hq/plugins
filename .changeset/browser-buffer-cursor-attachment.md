---
"@capybara-hq/plugin-browser": patch
---

Keep browser input tied to the displayed frame and current takeover. Discard stale clicks,
keys, touches, and cursor results when the tab or control changes. Preserve a pending cursor
position when the same page reattaches.
