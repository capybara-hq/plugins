# Writing channel extensions: identity-source@1 and directory@1

Part of [SKILL.md](../SKILL.md).

## `identity-source@1`

```ts
interface IdentitySource {
  label: { zh: string; en: string };
  tenant?: IdentitySourceTenant; // { label, help?, pattern?, placeholder?, neverTrusted? }
  authorizeUrl(args: { config; redirectUri; state; nonce; codeChallenge?; codeChallengeMethod? }): string;
  callback(args: { config; redirectUri; query; nonce; signal; codeVerifier? }): Promise<ExternalIdentity>;
}
```

- Deployment-level: `config` is `config.deployment`; the login page shows the source once the super admin turns on 「在登录页显示」 (Show on the login page) in the extension page's 「登录」 (Sign-in) section, or the agent calls `login-sources.update`; trusted tenants and what happens to an unlinked account (the link page by default, or 「自动注册新账号」) are set there too. The callback address is `<http.publicUrl>/api/v1/auth/sso/<plugin name>/callback`.
- State, nonce and PKCE verifier are generated and stored by the kernel (state is single-use and bound to the browser).
- **`source` must be `` `${extension name}:${tenantId}` ``**: the kernel rejects a mismatch.
- **Declare `tenant`** so the admin console can label and check trusted tenants: what the tenant id is called and where to find it, a `pattern` it must match, a `placeholder`, and `neverTrusted` for tenants that must never be trusted for email merge (Google: `consumer`). The kernel checks each trusted tenant with the SDK's `validateTenantId`; test the declaration with it (Slack `^T[A-Z0-9]+$`, Lark `tenant_key` without a pattern, Google a primary domain).
- **`externalId` is the same kind of id as the channel's `sender.externalId`** (same app, same definition), or login and bot can't match people.
- **`emailVerified` is true only when the platform docs explicitly say the email is verified** (Slack OIDC's `email_verified`); otherwise false (Lark login and both directories). It decides whether an existing account can be merged by email (only for tenants the super admin lists as trusted in that section).
- **Use PKCE if the platform supports it**: `codeChallenge` / `codeChallengeMethod` in the authorization URL, `codeVerifier` in the token exchange (Lark). If not, ignore them and say why in the README (Slack OIDC doesn't declare PKCE).
- **Validate the ID token if there is one**: JWKS signature, `iss`, `aud = clientId`, not expired, `nonce` equal to the initiation's; userinfo's user / tenant must match it. Without an ID token (Lark), check that the user's tenant equals the login app's tenant and that `redirect_uri` matches strictly.
- Request only the scopes login needs: an ungranted scope makes login fail for everyone (Lark 20027), so Lark login requests none.
- Login only creates an account; it never adds it to an org.
- **Refuse on purpose with `IdentitySourceRefused`** (SDK) when the verified response belongs to an account the platform does not allow (a hosted domain or tenant not listed, a consumer account): the login page then says `sso.account_not_allowed` instead of `sso.provider_error`. Throw it only after the response itself was verified.
- Reference for a login-only OIDC source: `plugins/google` (PKCE S256, nonce, the ID token verified with jose against the JWKS, tenant = the verified `hd` claim, `emailVerified` only where Google is authoritative, kernel-level test on `startFakeOAuthServer({ oidc })`).

## `directory@1`

```ts
interface Directory {
  configured?(config: unknown): boolean;
  listMembers(args: { config; orgId?; cursor?; signal }): Promise<{ members: DirectoryMember[]; next?: string }>;
}
```

- **Pagination**: one page per call with `next`; the last page has none. Each page gets 60 seconds, a round at most 10000 pages. Put everything needed to continue in the cursor (stateless).
- **`configured(config)`**: implement it when the same extension also provides other extension points and the directory fields are optional in the effective config. False makes the kernel skip scans, `directory_changed` and re-checks, and a manual sync answers 409 `directory.not_configured`. Pure function: no requests, no throwing.
- **Throw when not configured or the credentials are wrong; never return an empty list**: an empty list means "everyone left".
- **An incomplete listing must fail**: any page that can't be fetched in full (insufficient permission, rate-limit waits over budget, the department structure changing mid-sync, the tenant changing within a round, a status field unavailable) throws. The kernel removes people only after a fully successful round. Never return "whatever you could get".
- **Rate limiting**: within a page retry for the wait the platform gives, with a budget (both extensions: 30 seconds per page, at most 3 per request); beyond it throw "rate limited" (the round is incomplete).
- **`active: false`** reports someone as left (Slack `deleted`, Lark `is_resigned` / `is_frozen` / `is_exited`); people who aren't formal members are not reported (Slack guests `is_restricted` / `is_ultra_restricted`; Lark inactive and not-joined people; bots and Slackbot). Duplicates are fine; the kernel dedupes by identity.
- The kernel also guards against mass removals (a non-manual round planning to remove more than `max(5, 20%)` of directory members removes nobody), removes only memberships the directory created, and remembers people an admin removed; you don't implement any of this.
