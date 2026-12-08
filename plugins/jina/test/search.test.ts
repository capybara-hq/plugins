import { NetDeniedError, type SecretReference, WebProviderError } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JINA_SEARCH_PLACEMENT } from "../src/config.js";
import { createJinaSearch } from "../src/search.js";
import { type FakeJina, startFakeJina } from "./fake-jina.js";

let fake: FakeJina;
beforeEach(async () => {
  fake = await startFakeJina();
});
afterEach(async () => {
  await fake.stop();
});

const config = () => ({ apiKey: "k", searchUrl: fake.url });
const env = () => ({ net: { fetch: guardedFetch }, platform: config });
const guardedCalls: { url: string; orgId: string | undefined }[] = [];
async function guardedFetch(url: string, init?: RequestInit, opts?: { orgId?: string }) {
  guardedCalls.push({ url, orgId: opts?.orgId });
  if (new URL(url).origin === new URL(fake.url).origin) return fetch(url, init);
  throw new NetDeniedError("net.private_address", new URL(url).hostname, "private");
}
function run(extra: Record<string, unknown> = {}) {
  return createJinaSearch(env()).search({
    query: "capybara",
    maxResults: 10,
    config: config(),
    signal: new AbortController().signal,
    ...extra,
  });
}
const ok = (data: unknown) => () => ({ status: 200, body: JSON.stringify({ data }) });

describe("jina web-search", () => {
  it("maps Jina results", async () => {
    fake.respond(
      ok([
        {
          title: "A",
          url: "https://a.example/x",
          description: "about a",
          publishedTime: "2026-11-01T08:00:00Z",
        },
        { title: "B", url: "https://b.example/" },
      ]),
    );
    expect((await run()).results).toEqual([
      {
        title: "A",
        url: "https://a.example/x",
        snippet: "about a",
        publishedAt: "2026-11-01T08:00:00Z",
      },
      { title: "B", url: "https://b.example/" },
    ]);
  });

  it("sends the query, no-content and no site for zero or several domains", async () => {
    fake.respond(ok([]));
    await run({ query: "capybara release & notes", allowedDomains: ["a.com", "b.com"] });
    const req = fake.requests[0];
    if (!req) throw new Error("no request");
    expect(req.path).toBe("/?q=capybara%20release%20%26%20notes");
    expect(req.headers["x-respond-with"]).toBe("no-content");
    expect(req.headers["x-site"]).toBeUndefined();
    expect(req.headers.authorization).toBe("Bearer k");
  });

  it("one allowed domain becomes X-Site", async () => {
    fake.respond(ok([]));
    await run({ allowedDomains: ["docs.jina.ai"] });
    expect(fake.requests[0]?.headers["x-site"]).toBe("https://docs.jina.ai");
  });

  it("a non-ASCII allowed domain sends no X-Site", async () => {
    fake.respond(ok([]));
    await run({ allowedDomains: ["bücher.de"] });
    expect(fake.requests[0]?.headers["x-site"]).toBeUndefined();
  });

  it("maxResults 0 returns nothing", async () => {
    fake.respond(ok([{ title: "t", url: "https://e.example/1" }]));
    expect((await run({ maxResults: 0 })).results).toEqual([]);
  });

  it("trims result URLs", async () => {
    fake.respond(ok([{ title: "t", url: " https://a.example/x " }]));
    expect((await run()).results[0]?.url).toBe("https://a.example/x");
  });

  it("slices to maxResults", async () => {
    fake.respond(
      ok(Array.from({ length: 12 }, (_, i) => ({ title: `t${i}`, url: `https://e.example/${i}` }))),
    );
    const { results } = await run({ maxResults: 10 });
    expect(results.map((r) => r.title)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i}`));
  });

  it("drops unusable URLs and fills a missing title", async () => {
    fake.respond(
      ok([
        { title: "rel", url: "/relative" },
        { title: "ftp", url: "ftp://x.example/f" },
        { title: "none" },
        { url: "https://c.example", title: " ", date: "not a date" },
      ]),
    );
    expect((await run()).results).toEqual([
      { title: "https://c.example", url: "https://c.example" },
    ]);
  });

  it("prefers a valid publishedTime and falls back to date", async () => {
    fake.respond(
      ok([
        { url: "https://a.example", publishedTime: "2026-01-02", date: "2025-01-01" },
        { url: "https://b.example", publishedTime: "nope", date: "2025-01-01" },
      ]),
    );
    const { results } = await run();
    expect(results.map((r) => r.publishedAt)).toEqual(["2026-01-02", "2025-01-01"]);
  });

  it("data null is unavailable", async () => {
    fake.respond(() => ({ status: 200, body: JSON.stringify({ data: null }) }));
    await expect(run()).rejects.toMatchObject({
      kind: "unavailable",
      message: "Jina search returned an unexpected response",
    });
  });

  it("401 is auth", async () => {
    fake.respond(() => ({ status: 401, body: "{}" }));
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(WebProviderError);
    expect(err.kind).toBe("auth");
  });

  it("configured follows the effective config", () => {
    const p = createJinaSearch(env());
    expect(p.configured?.({})).toBe(false);
    expect(p.configured?.({ apiKey: "k" })).toBe(true);
  });

  it("reads the key from the call's config, not the platform's", async () => {
    fake.respond(ok([]));
    await createJinaSearch({
      net: { fetch: guardedFetch },
      platform: () => ({ apiKey: "platform-key", searchUrl: fake.url }),
    }).search({
      query: "q",
      maxResults: 1,
      config: { apiKey: "org-key", searchUrl: fake.url },
      orgId: "o1",
      signal: new AbortController().signal,
    });
    expect(fake.requests[0]?.headers.authorization).toBe("Bearer org-key");
  });

  it("without a key in the config the call is an auth error", async () => {
    const err = await run({ config: { searchUrl: fake.url } }).catch((e) => e);
    expect(err).toMatchObject({ kind: "auth" });
    expect(fake.requests).toHaveLength(0);
  });

  it("an org searchUrl goes through the guarded client and a private host is refused", async () => {
    guardedCalls.length = 0;
    const err = await run({
      config: { apiKey: "k", searchUrl: "http://10.0.0.5:9" },
      orgId: "o1",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(WebProviderError);
    expect(err.kind).toBe("invalid");
    expect(guardedCalls).toEqual([{ url: "http://10.0.0.5:9/?q=capybara", orgId: "o1" }]);
  });

  it("the platform's searchUrl uses the guarded client without an org ID", async () => {
    guardedCalls.length = 0;
    fake.respond(ok([]));
    await run({ orgId: "o1" });
    expect(guardedCalls).toEqual([{ url: `${fake.url}/?q=capybara`, orgId: undefined }]);
    expect(fake.requests).toHaveLength(1);
  });
});

describe("jina web-search with a brokered key (isolated)", () => {
  const ref = "ref-1" as unknown as SecretReference;
  function brokered(opts: { present?: boolean; references?: string[] } = {}) {
    const references = opts.references ?? [];
    const calls: { url: string; init: RequestInit | undefined; opts: object | undefined }[] = [];
    const search = createJinaSearch({
      net: {
        async fetch(url, init, o) {
          calls.push({ url, init, opts: o });
          return fetch(url, init);
        },
      },
      platform: () => ({ searchUrl: fake.url }),
      secrets: {
        async configReference(id) {
          references.push(id);
          return ref;
        },
      },
    });
    const call = () =>
      search.search({
        query: "capybara",
        maxResults: 10,
        // The kernel projects only public fields and presence flags into an isolated child.
        config: { searchUrl: fake.url },
        orgId: "org-1",
        credentialPresent: { apiKey: opts.present ?? true },
        signal: new AbortController().signal,
      });
    return { calls, references, search, call };
  }

  it("claims the reviewed reference and never sends an Authorization header itself", async () => {
    fake.respond(ok([{ title: "A", url: "https://a.example/" }]));
    const b = brokered();
    expect((await b.call()).results).toEqual([{ title: "A", url: "https://a.example/" }]);
    expect(b.references).toEqual([JINA_SEARCH_PLACEMENT]);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]?.opts).toEqual({ orgId: "org-1", secretRef: ref });
    expect(new Headers(b.calls[0]?.init?.headers).has("authorization")).toBe(false);
    expect(fake.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("is configured by presence alone and refuses without a key", async () => {
    const b = brokered({ present: false });
    expect(b.search.configured?.({ searchUrl: fake.url }, { apiKey: true })).toBe(true);
    expect(b.search.configured?.({ searchUrl: fake.url }, { apiKey: false })).toBe(false);
    await expect(b.call()).rejects.toMatchObject({ kind: "auth" });
    expect(b.references).toEqual([]);
  });
});
