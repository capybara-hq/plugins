import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  type FakeOAuthServer,
  type FakeOidcClaims,
  kernelDb,
  seedLoginSources,
  startFakeOAuthServer,
} from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GOOGLE_HOSTS, type GoogleProxy, startGoogleProxy } from "./google-proxy.js";

/**
 * Sign in with Google on the real isolated tier (@capybara-hq/testing/isolation, plan P2.2): the
 * plugin runs isolated (`identitySourceFixture` admission, no full access), and the kernel runs the
 * whole OAuth flow from the reviewed identity policy. It sends the authorize redirect, exchanges
 * the code with the client secret at `oauth2.googleapis.com/token` and verifies the RS256 ID token
 * against `www.googleapis.com/oauth2/v3/certs` before the plugin sees the identity. The net seam
 * maps Google's hostnames (443) to an HTTPS front for the testing package's fake OIDC provider,
 * whose issuer is `https://accounts.google.com`; the test plays the browser. The child has no
 * network and never holds the secret, the code or a token: the exchange is the kernel's. Needs the
 * dedicated Engine and guard state directory of .github/workflows/isolated-plugins.yml; elsewhere
 * it skips.
 */

const PLUGIN = "google";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const PUBLIC = "https://cap.example";
const CALLBACK = `${PUBLIC}/api/v1/auth/sso/google/callback`;
const CLIENT_ID = "cli-google-isolated";
const CLIENT_SECRET = "google-secret-isolated-7c1d";
const ISSUER = "https://accounts.google.com";
const engineSocket = process.env.CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET;
const stateDir = process.env.CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY;
const configured = engineSocket !== undefined && stateDir !== undefined;

describe.runIf(process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" && !configured)(
  "the isolated tier is required",
  () => {
    it("is configured", () => {
      throw new Error(
        "CAPYBARA_TEST_REQUIRE_ISOLATION=1 but CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET or _STATE_DIRECTORY is unset",
      );
    });
  },
);

type Jar = Map<string, string>;

function absorb(jar: Jar, setCookie: string | string[] | undefined): void {
  const list = setCookie === undefined ? [] : Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const c of list) {
    const pair = c.split(";")[0] ?? "";
    const i = pair.indexOf("=");
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (value === "" || /max-age=0/i.test(c)) jar.delete(name);
    else jar.set(name, value);
  }
}
const cookieHeader = (jar: Jar) => [...jar].map(([n, v]) => `${n}=${v}`).join("; ");

/** One isolated kernel with Google sign-in configured, and the browser steps against it. */
async function googleKernel(o: {
  stack: IsolationStack;
  archive: string;
  proxy: GoogleProxy;
  fake: FakeOAuthServer;
  config: Record<string, unknown>;
  trustedTenants: string[];
}) {
  // the kernel's warnings and errors, shown with a failed sign-in step
  const log: string[] = [];
  const kernel: IsolatedTestKernel = await startIsolatedTestKernel({
    log: {
      level: "warn",
      write: (line) => {
        log.push(line.slice(0, 600));
        if (log.length > 100) log.shift();
      },
    },
    stack: o.stack,
    extensions: [o.archive],
    admission: { [PLUGIN]: { identitySourceFixture: true } },
    net: {
      hosts: Object.fromEntries(
        GOOGLE_HOSTS.map((h) => [`${h}:443`, { address: "127.0.0.1", port: o.proxy.port }]),
      ),
      ca: o.proxy.cert,
    },
    config: {
      http: { port: 0, publicUrl: PUBLIC },
      auth: { cookieSecure: false },
      extensionConfig: {
        [PLUGIN]: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...o.config },
      },
    },
  });
  const raw = createDb(kernel.db.adminUrl, 2);
  const db = kernelDb(raw);
  await seedLoginSources(db, [
    { plugin: PLUGIN, signUp: "create", trustedTenants: o.trustedTenants },
  ]);

  const get = async (jar: Jar, url: string) => {
    const res = await kernel.http.inject({
      method: "GET",
      url,
      headers: jar.size > 0 ? { cookie: cookieHeader(jar) } : {},
    });
    absorb(jar, res.headers["set-cookie"] as string | string[] | undefined);
    return { status: res.statusCode, location: String(res.headers.location ?? ""), body: res.body };
  };

  /** Start at the kernel, let the fake Google approve, and return the callback path. */
  const toCallback = async (jar: Jar, claims: FakeOidcClaims): Promise<string> => {
    o.fake.queueLogin(claims);
    // Google's callback carries its own issuer (RFC 9207), not the fake's address
    o.fake.forgeIssNext(ISSUER);
    const start = await get(jar, "/api/v1/auth/sso/google/start?returnTo=%2Fchat");
    expect(start.status).toBe(302);
    const authorize = new URL(start.location);
    expect(
      authorize.origin + authorize.pathname,
      `start redirected to ${start.location}; kernel log:\n${log.join("\n")}`,
    ).toBe(`${ISSUER}/o/oauth2/v2/auth`);
    // the browser goes to Google; here, the fake's authorize endpoint with the same query
    const back = await fetch(`${o.fake.issuer}/authorize${authorize.search}`, {
      redirect: "manual",
    });
    expect(back.status).toBe(302);
    const cb = new URL(back.headers.get("location") ?? "");
    expect(cb.origin + cb.pathname).toBe(CALLBACK);
    return cb.pathname + cb.search;
  };

  const signIn = async (claims: FakeOidcClaims) => {
    const jar: Jar = new Map();
    const cb = await get(jar, await toCallback(jar, claims));
    return { jar, cb };
  };

  // the identity's own verdict (`identities.email_verified`); an account created from it is
  // verified only when the tenant is trusted too, and `consumer` never is
  const identitiesOf = (sub: string) =>
    db
      .selectFrom("identities")
      .select(["account_id", "source", "email_verified"])
      .where("external_id", "=", sub)
      .execute();

  const verifiedAccount = async (login: string, email: string): Promise<string> => {
    const id = await createLocalAccount(db, login);
    await db
      .updateTable("accounts")
      .set({ email, email_verified: true })
      .where("id", "=", id)
      .execute();
    return id;
  };

  return {
    kernel,
    get,
    toCallback,
    signIn,
    identitiesOf,
    verifiedAccount,
    async close() {
      await raw.destroy();
      await kernel.close();
    },
  };
}

describe.skipIf(!configured)("Sign in with Google on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let archive: string;
  let fake: FakeOAuthServer;
  let proxy: GoogleProxy;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "google-isolated-"));
    archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    fake = await startFakeOAuthServer({
      oidc: { issuer: ISSUER },
      metadata: "openid",
      clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris: [CALLBACK] }],
    });
    proxy = await startGoogleProxy(fake.issuer);
  });

  afterAll(async () => {
    await proxy?.close();
    await fake?.stop();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  describe("with a Workspace domain list (example.com)", () => {
    let g: Awaited<ReturnType<typeof googleKernel>>;

    beforeAll(async () => {
      g = await googleKernel({
        stack,
        archive,
        proxy,
        fake,
        config: { allowedDomains: ["example.com"] },
        trustedTenants: ["example.com"],
      });
    });

    afterAll(async () => {
      await g?.close();
    });

    it("runs isolated: the kernel exchanges the code and verifies the ID token", async () => {
      await expectIsolated(g.kernel, PLUGIN);
      const authorizeBefore = fake.authorizeRequests.length;
      const proxiedBefore = proxy.requests.length;
      const { jar, cb } = await g.signIn({
        sub: "1001",
        hd: "example.com",
        email: "new@example.com",
        email_verified: true,
        name: "New",
      });
      // only the reviewed authorize parameters, with PKCE and a nonce; one domain gives no hd
      // hint in the policy's authorize URL either (the reviewed params have none)
      const authz = fake.authorizeRequests[authorizeBefore];
      expect(authz?.get("client_id")).toBe(CLIENT_ID);
      expect(authz?.get("scope")).toBe("openid email profile");
      expect(authz?.get("prompt")).toBe("select_account");
      expect(authz?.get("code_challenge_method")).toBe("S256");
      expect(authz?.get("nonce")).toBeTruthy();
      expect(authz?.get("redirect_uri")).toBe(CALLBACK);
      expect(authz?.has("hd")).toBe(false);
      expect(authz?.has("client_secret")).toBe(false);

      expect(cb.status).toBe(302);
      expect(cb.location).toBe(`${PUBLIC}/chat`);
      expect(await g.identitiesOf("1001")).toEqual([
        expect.objectContaining({ source: "google:example.com", email_verified: true }),
      ]);
      // the kernel posted the code with the client secret and PKCE verifier, then read the JWKS
      const exchanged = proxy.requests.slice(proxiedBefore);
      const token = exchanged.find((r) => r.host === "oauth2.googleapis.com");
      expect(token?.method).toBe("POST");
      expect(token?.formParams).toEqual(
        expect.arrayContaining(["code", "code_verifier", "client_id", "client_secret"]),
      );
      expect(exchanged.some((r) => r.host === "www.googleapis.com")).toBe(true);

      const me = await g.get(jar, "/api/v1/me");
      expect(me.status).toBe(200);
      expect(me.body).not.toContain(CLIENT_SECRET);
      for (const s of fake.issuedSecrets()) expect(me.body).not.toContain(s);
      // still isolated after the sign-in
      await expectIsolated(g.kernel, PLUGIN);
    });

    it("merges into an existing account only for a trusted tenant with an authoritative email", async () => {
      const alice = await g.verifiedAccount("alice", "alice@example.com");
      await g.signIn({
        sub: "2001",
        hd: "example.com",
        email: "Alice@example.com",
        email_verified: true,
      });
      expect((await g.identitiesOf("2001")).map((r) => r.account_id)).toEqual([alice]);

      // email not verified by Google: a new account
      const dave = await g.verifiedAccount("dave", "carol@example.com");
      await g.signIn({
        sub: "2003",
        hd: "example.com",
        email: "carol@example.com",
        email_verified: false,
      });
      const carol = await g.identitiesOf("2003");
      expect(carol).toHaveLength(1);
      expect(carol[0]?.account_id).not.toBe(dave);
    });

    it("refuses another domain and a consumer account with sso.account_not_allowed", async () => {
      const domain = await g.signIn({
        sub: "3001",
        hd: "evil.example",
        email: "x@evil.example",
        email_verified: true,
      });
      expect(domain.cb.location).toBe(`${PUBLIC}/login?error=sso.account_not_allowed`);
      expect(await g.identitiesOf("3001")).toEqual([]);

      const consumer = await g.signIn({ sub: "3002", email: "x@gmail.com", email_verified: true });
      expect(consumer.cb.location).toBe(`${PUBLIC}/login?error=sso.account_not_allowed`);
      expect(await g.identitiesOf("3002")).toEqual([]);
    });

    it("refuses an ID token signed outside Google's keys", async () => {
      fake.tamperNextIdToken({}, { foreignKey: true });
      const { cb } = await g.signIn({ sub: "4001", hd: "example.com" });
      expect(cb.location).toBe(`${PUBLIC}/login?error=sso.provider_error`);
      expect(await g.identitiesOf("4001")).toEqual([]);
    });

    it("refuses a replayed state", async () => {
      const jar: Jar = new Map();
      const path = await g.toCallback(jar, { sub: "5001", hd: "example.com" });
      expect((await g.get(jar, path)).location).toBe(`${PUBLIC}/chat`);
      expect((await g.get(jar, path)).location).toBe(`${PUBLIC}/login?error=sso.state_invalid`);
    });
  });

  describe("with consumer accounts allowed", () => {
    let g: Awaited<ReturnType<typeof googleKernel>>;

    beforeAll(async () => {
      g = await googleKernel({
        stack,
        archive,
        proxy,
        fake,
        config: { allowConsumerAccounts: true },
        trustedTenants: [],
      });
    });

    afterAll(async () => {
      await g?.close();
    });

    it("trusts the email of gmail.com only (emailVerifiedRequireAny)", async () => {
      await expectIsolated(g.kernel, PLUGIN);
      await g.signIn({ sub: "6001", email: "someone@gmail.com", email_verified: true });
      expect(await g.identitiesOf("6001")).toEqual([
        expect.objectContaining({ source: "google:consumer", email_verified: true }),
      ]);
      // a consumer account on another domain: Google is not authoritative for that address
      await g.signIn({ sub: "6002", email: "someone@mail.example", email_verified: true });
      expect(await g.identitiesOf("6002")).toEqual([
        expect.objectContaining({ source: "google:consumer", email_verified: false }),
      ]);
    });
  });
});
