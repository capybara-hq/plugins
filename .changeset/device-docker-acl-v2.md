---
"@capybara-hq/plugin-device-docker": patch
---

The socket proxy ACL for the Docker production transport (capybara-hq/core#2312, spec §2.5): every
Engine path carries exactly `/v1.44/` (`_ping` and unversioned paths get 403), methods are GET, POST
and DELETE (HEAD dropped), `GET /_capybara/challenge` and `/_capybara/attest` pass exactly and
without a query, network names need `cap-`, and `pause` is allowed. HAProxy's backend is the
device-engine guard's socket `/run/capybara-device-engine-guard/guard.sock`; it sets
`x-capybara-src` from the client address over any client copy, never reuses a backend connection
across clients (at most 256 guard connections), waits 16 min for an answer (was 8 h; an image pull
may take 15) and ends an idle tunnel after 120 s. Image names in `images/{name}/json` refuse empty,
`.` and `..` segments. The Docker client sends query values unencoded (`fromImage=ghcr.io/…:tag`),
as the guard refuses `%` escapes, and refuses a value outside `[A-Za-z0-9_.:/@-]` before sending. BREAKING: the default `network` is now
`cap-sandbox` (was `capybara-sandbox`) and the setting must start with `cap-`.
