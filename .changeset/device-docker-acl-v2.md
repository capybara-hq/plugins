---
"@capybara-hq/plugin-device-docker": patch
---

The socket proxy ACL for the Docker production transport (capybara-hq/core#2312, spec §2.5): every
Engine path carries exactly `/v1.44/` (`_ping` and unversioned paths get 403), methods are GET, POST
and DELETE (HEAD dropped), `GET /_capybara/challenge` and `/_capybara/attest` pass exactly and
without a query, network names need `cap-`, and `pause` is allowed. HAProxy's backend is the
device-engine guard's socket `/run/capybara-device-engine-guard/guard.sock`; it sets
`x-capybara-src` from the client address over any client copy, never reuses a backend connection
across clients and ends an idle tunnel after 120 s. BREAKING: the default `network` is now
`cap-sandbox` (was `capybara-sandbox`) and the setting must start with `cap-`.
