---
"@capybara-hq/plugin-device-docker": patch
---

Upgrade note (capybara-hq/core#2312): the `network` setting must now start with `cap-`, so an
explicitly saved `network: "capybara-sandbox"` (the old default) fails validation. Rename it to a
`cap-` name such as `cap-sandbox`; when that network does not exist, the plugin creates it as a
bridge with container-to-container traffic (ICC) off. A deployment on the default config needs
nothing: the default is now `cap-sandbox`.
