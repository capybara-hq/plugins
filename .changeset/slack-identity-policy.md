---
"@capybara-hq/plugin-slack": patch
---

Declare a reviewed identity policy for Sign in with Slack (`permissions.identityPolicy`). In an
isolated revision the kernel exchanges the code at `openid.connect.token` with the client secret,
verifies the ID token against Slack's JWKS (issuer `https://slack.com`, RS256) and maps the
workspace and member from `https://slack.com/team_id` and `https://slack.com/user_id`. The plugin
returns only the kernel's evidence. The in-process sign-in is unchanged.
