import {
  type ExternalIdentity,
  type IdentityEvidence,
  type IdentityExchangeReference,
  identityExchangeKey,
  identityPolicySchema,
  isIdentitySourceRefused,
  permissionKeys,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { GOOGLE_OIDC_SCOPES } from "../src/identity.js";
import google, { createGoogleIdentitySource } from "../src/index.js";

const REDIRECT = "https://cap.example/api/v1/auth/sso/google/callback";
const CLIENT_ID = "cli-123.apps.googleusercontent.com";
const policy = () => {
  const p = google.permissions?.identityPolicy;
  if (p === undefined) throw new Error("no identity policy");
  return p;
};
/** What the kernel projects into an isolated child: the client ID and the reviewed public fields. */
const projected = (o: { allowedDomains?: string[]; allowConsumerAccounts?: boolean } = {}) => ({
  clientId: CLIENT_ID,
  allowedDomains: o.allowedDomains ?? [],
  allowConsumerAccounts: o.allowConsumerAccounts ?? false,
});

function brokered(identity: Partial<ExternalIdentity>) {
  const exchangeIdentity = vi.fn(async (_ref: IdentityExchangeReference) => ({
    evidence: "e".repeat(32) as IdentityEvidence,
    identity: {
      source: "google:example.com",
      externalId: "1001",
      tenantId: "example.com",
      email: "alice@example.com",
      emailVerified: true,
      displayName: "Alice",
      ...identity,
    },
  }));
  const source = createGoogleIdentitySource(fetch, exchangeIdentity);
  const callback = (config = projected()) =>
    source.callback({
      config,
      redirectUri: REDIRECT,
      query: {},
      nonce: "n",
      exchange: "handle" as IdentityExchangeReference,
      signal: new AbortController().signal,
    });
  return { exchangeIdentity, callback, source };
}

describe("Google identity policy (isolated sign-in)", () => {
  it("declares a reviewed OIDC policy bound to Google's endpoints", () => {
    const p = identityPolicySchema.parse(policy());
    expect(p).toMatchObject({
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      body: "form",
      pkce: true,
      clientIdField: "clientId",
      clientSecretField: "clientSecret",
      allowedTenantsField: "allowedDomains",
      authorizeParams: { scope: GOOGLE_OIDC_SCOPES, prompt: "select_account" },
      verification: {
        kind: "oidc",
        issuers: ["https://accounts.google.com"],
        jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
        algorithms: ["RS256"],
      },
      mapping: {
        subject: "sub",
        tenant: { kind: "claim", field: "hd", fallback: "consumer" },
        email: "email",
        emailVerified: "email_verified",
        // The in-process rule (emailIsAuthoritative): Google is authoritative for an address only
        // with a hosted domain, or for a gmail.com address.
        emailVerifiedRequireAny: [{ claimPresent: "hd" }, { emailDomain: ["gmail.com"] }],
      },
    });
    expect(p.publicFields).toEqual(
      expect.arrayContaining(["allowedDomains", "allowConsumerAccounts"]),
    );
    expect(p.publicFields).not.toContain("clientSecret");
    expect(permissionKeys({ permissions: { identityPolicy: p } })).toContain(
      identityExchangeKey(p),
    );
  });

  it("builds an authorize URL with only required and reviewed parameters (no hd hint)", async () => {
    const { source } = brokered({});
    const url = new URL(
      await source.authorizeUrl({
        config: projected({ allowedDomains: ["example.com"] }),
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
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "st",
      nonce: "nn",
      code_challenge: "cc",
      code_challenge_method: "S256",
      ...policy().authorizeParams,
    });
  });

  it("redeems the exchange through the kernel and returns only the evidence", async () => {
    const b = brokered({});
    await expect(b.callback()).resolves.toEqual({ evidence: "e".repeat(32) });
    expect(b.exchangeIdentity).toHaveBeenCalledWith("handle");
  });

  it("applies the hosted-domain gate to the kernel-verified identity", async () => {
    const consumer = { source: "google:consumer", tenantId: "consumer", email: "bob@gmail.com" };
    const refused = async (p: Promise<unknown>) => isIdentitySourceRefused(await p.catch((e) => e));
    expect(await refused(brokered(consumer).callback())).toBe(true);
    await expect(
      brokered(consumer).callback(projected({ allowConsumerAccounts: true })),
    ).resolves.toHaveProperty("evidence");
    expect(
      await refused(brokered({}).callback(projected({ allowedDomains: ["other.example"] }))),
    ).toBe(true);
  });
});
