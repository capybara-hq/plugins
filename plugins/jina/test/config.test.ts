import {
  configJsonSchema,
  credentialPlacementKey,
  isPlatformOnly,
  permissionKeys,
  WebProviderError,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { apiKeyOf, JINA_SEARCH_PLACEMENT, JinaDeployment, jinaConfigured } from "../src/config.js";
import jina from "../src/index.js";

describe("jina config", () => {
  it("is configured only with a non-empty api key", () => {
    expect(jinaConfigured({ apiKey: "k" })).toBe(true);
    expect(jinaConfigured({})).toBe(false);
    expect(jinaConfigured({ apiKey: "" })).toBe(false);
    expect(jinaConfigured(null)).toBe(false);
  });

  it("rejects keys a header cannot carry and trims the rest", () => {
    expect(jinaConfigured({ apiKey: "k\u200b" })).toBe(false);
    expect(jinaConfigured({ apiKey: "a b" })).toBe(false);
    expect(jinaConfigured({ apiKey: " k " })).toBe(true);
    expect(apiKeyOf({ apiKey: " k " })).toBe("k");
  });

  it("defaults the deployment endpoints and leaves the key optional", () => {
    expect(JinaDeployment.parse({})).toEqual({
      searchUrl: "https://s.jina.ai",
      readerUrl: "https://r.jina.ai",
    });
  });

  it("apiKeyOf returns the key and throws an auth error without one", () => {
    expect(apiKeyOf({ apiKey: "k" })).toBe("k");
    try {
      apiKeyOf({});
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(WebProviderError);
      expect((err as WebProviderError).kind).toBe("auth");
    }
  });
});

describe("jina brokered search key", () => {
  it("keeps the search URL platform-only and reviews one Bearer placement on it", () => {
    expect(isPlatformOnly(JinaDeployment.shape.searchUrl)).toBe(true);
    expect(isPlatformOnly(JinaDeployment.shape.apiKey)).toBe(false);
    const [placement] = jina.permissions?.credentialPlacements ?? [];
    expect(placement).toMatchObject({
      id: JINA_SEARCH_PLACEMENT,
      operation: "web-search.search",
      scheme: "bearer",
      field: "apiKey",
      destination: { kind: "config-url", field: "searchUrl" },
      method: "GET",
    });
    if (placement === undefined) throw new Error("no placement");
    expect(permissionKeys({ permissions: { credentialPlacements: [placement] } })).toContain(
      credentialPlacementKey(placement),
    );
  });

  it("checks the key's characters without a JSON Schema `pattern` (outside the isolated subset)", () => {
    const schema = configJsonSchema(JinaDeployment) as {
      properties: { apiKey: Record<string, unknown> };
    };
    expect(schema.properties.apiKey).not.toHaveProperty("pattern");
    expect(JinaDeployment.safeParse({ apiKey: "a b" }).error?.issues[0]?.message).toBe(
      "must be printable ASCII without spaces",
    );
    expect(JinaDeployment.safeParse({ apiKey: " k-1 " }).success).toBe(true);
  });

  it("is configured by the key's presence flag in isolation", () => {
    expect(jinaConfigured({ searchUrl: "https://s.jina.ai" }, { apiKey: true })).toBe(true);
    expect(jinaConfigured({ searchUrl: "https://s.jina.ai" }, { apiKey: false })).toBe(false);
  });
});
