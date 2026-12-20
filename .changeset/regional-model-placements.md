---
"@capybara-hq/plugin-ark": patch
"@capybara-hq/plugin-bailian": patch
---

Use regional credential placements for Ark and Bailian. Ark endpoint discovery now uses kernel signing in both execution modes. The Ark setup check distinguishes invalid management keys from missing read-only access. Keep generated image downloads unauthenticated and require lowercase Bailian workspace IDs with no trailing hyphen or double hyphen in positions 3 and 4.
