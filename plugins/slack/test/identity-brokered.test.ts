import {
  type IdentityEvidence,
  type IdentityExchangeReference,
  identityExchangeKey,
  identityPolicySchema,
  permissionKeys,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { createSlackIdentitySource, SLACK_OIDC_SCOPES } from "../src/identity.js";
import slack from "../src/index.js";

const REDIRECT = "https://cap.example/api/v1/auth/sso/slack/callback";
const policy = () => {
  const p = slack.permissions?.identityPolicy;
  if (p === undefined) throw new Error("no identity policy");
  return p;
};

function brokered() {
  const exchangeIdentity = vi.fn(async (_ref: IdentityExchangeReference) => ({
    evidence: "e".repeat(32) as IdentityEvidence,
    identity: {
      source: "slack:T1",
      externalId: "U1",
      tenantId: "T1",
      emailVerified: false,
      displayName: "Alice",
    },
  }));
  const fetch = vi.fn(async () => {
    throw new Error("an isolated sign-in makes no request of its own");
  });
  return { exchangeIdentity, fetch, source: createSlackIdentitySource(fetch, exchangeIdentity) };
}

describe("Slack identity policy (isolated sign-in)", () => {
  it("declares a reviewed OIDC policy with Slack's namespaced team and user claims", () => {
    const p = identityPolicySchema.parse(policy());
    expect(p).toMatchObject({
      authorizeUrl: "https://slack.com/openid/connect/authorize",
      authorizeParams: { scope: SLACK_OIDC_SCOPES },
      tokenUrl: "https://slack.com/api/openid.connect.token",
      body: "form",
      pkce: false,
      clientIdField: "clientId",
      clientSecretField: "clientSecret",
      publicFields: [],
      verification: {
        kind: "oidc",
        issuers: ["https://slack.com"],
        jwksUrl: "https://slack.com/openid/connect/keys",
        algorithms: ["RS256"],
        requiredClaims: ["https://slack.com/team_id", "https://slack.com/user_id"],
      },
      mapping: {
        subject: "https://slack.com/user_id",
        tenant: { kind: "claim", field: "https://slack.com/team_id" },
        email: "email",
        emailVerified: "email_verified",
      },
    });
    expect(permissionKeys({ permissions: { identityPolicy: p } })).toContain(
      identityExchangeKey(p),
    );
  });

  it("builds an authorize URL with only required and reviewed parameters", async () => {
    const { source } = brokered();
    const url = new URL(
      await source.authorizeUrl({
        config: { clientId: "cli-123" },
        redirectUri: REDIRECT,
        state: "st",
        nonce: "nn",
        codeChallenge: "cc",
        codeChallengeMethod: "S256",
      }),
    );
    expect(url.origin + url.pathname).toBe(policy().authorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "cli-123",
      redirect_uri: REDIRECT,
      state: "st",
      nonce: "nn",
      ...policy().authorizeParams,
    });
  });

  it("redeems the exchange through the kernel and returns only the evidence", async () => {
    const b = brokered();
    await expect(
      b.source.callback({
        config: { clientId: "cli-123" },
        redirectUri: REDIRECT,
        query: {},
        nonce: "n",
        exchange: "handle" as IdentityExchangeReference,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ evidence: "e".repeat(32) });
    expect(b.exchangeIdentity).toHaveBeenCalledWith("handle");
    expect(b.fetch).not.toHaveBeenCalled();
  });
});
