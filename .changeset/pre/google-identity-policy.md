---
"@capybara-hq/plugin-google": patch
---

Declare a reviewed identity policy for Sign in with Google (`permissions.identityPolicy`). In an
isolated revision the kernel exchanges the code with the client secret and verifies the ID token
against Google's endpoints. It maps `hd` as the tenant and marks the email verified only with an
`hd` claim or for a `gmail.com` address. The plugin then applies its hosted-domain gate and returns
the kernel's evidence; the authorize URL there has no single-domain `hd` hint. The deployment config
now fits the isolated config subset: allowed domains are checked by a refinement and deduplicated
when read. The in-process sign-in is unchanged.
