import {
  configUrlFetch,
  WebProviderError,
  type WebSearchProvider,
  type WebSearchResult,
} from "@capybara-hq/plugin-sdk";
import {
  apiKeyOf,
  DEFAULTS,
  JINA_SEARCH_PLACEMENT,
  type JinaEnv,
  jinaConfigured,
  parseJinaConfig,
} from "./config.js";
import { type JinaAuth, type JinaFetch, jinaRequest, joinUrl } from "./http.js";
import { httpUrl, text } from "./util.js";

function validDate(v: unknown): string | undefined {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;
}

function toResult(item: unknown): WebSearchResult | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const r = item as Record<string, unknown>;
  const url = httpUrl(r.url);
  if (url === undefined) return undefined;
  const out: WebSearchResult = { title: text(r.title) ?? url, url };
  const snippet = text(r.description);
  if (snippet !== undefined) out.snippet = snippet;
  const publishedAt = validDate(r.publishedTime) ?? validDate(r.date);
  if (publishedAt !== undefined) out.publishedAt = publishedAt;
  return out;
}

/**
 * The key and the client for one search. In process the config holds the key. In an isolated
 * revision the kernel projects only its presence: the provider claims the reviewed placement and
 * the kernel attaches the key to the request it allows (the platform-only search URL, GET).
 */
async function searchAuth(
  env: JinaEnv,
  searchUrl: string,
  config: unknown,
  credentialPresent: Readonly<Record<string, boolean>> | undefined,
  orgId: string | undefined,
): Promise<{ auth: JinaAuth; fetch: JinaFetch }> {
  const configReference = env.secrets?.configReference;
  if (parseJinaConfig(config)?.apiKey === undefined && configReference !== undefined) {
    if (credentialPresent?.apiKey !== true) apiKeyOf(config);
    const secretRef = await configReference(JINA_SEARCH_PLACEMENT);
    return {
      auth: { secretRef },
      fetch: (url, init, opts) =>
        env.net.fetch(url, init, { ...(orgId !== undefined && { orgId }), ...opts }),
    };
  }
  const apiKey = apiKeyOf(config);
  const fetch = configUrlFetch(env.net, {
    url: searchUrl,
    platform: parseJinaConfig(env.platform())?.searchUrl,
    orgId,
  });
  return { auth: { apiKey }, fetch };
}

/** `web-search@1` over Jina's search API (`s.jina.ai`), snippets only. */
export function createJinaSearch(env: JinaEnv): WebSearchProvider {
  return {
    configured: jinaConfigured,
    async search({ query, allowedDomains, maxResults, config, orgId, credentialPresent, signal }) {
      const { searchUrl } = parseJinaConfig(config) ?? DEFAULTS;
      const { auth, fetch } = await searchAuth(env, searchUrl, config, credentialPresent, orgId);
      const headers: Record<string, string> = { "X-Respond-With": "no-content" };
      const site = allowedDomains?.length === 1 ? allowedDomains[0] : undefined;
      if (site !== undefined && /^[\x21-\x7e]+$/.test(site)) headers["X-Site"] = `https://${site}`;
      const body = await jinaRequest(
        "search",
        joinUrl(searchUrl, `/?q=${encodeURIComponent(query)}`),
        { auth, fetch, method: "GET", headers, signal },
      );
      const data = (body as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) {
        throw new WebProviderError("Jina search returned an unexpected response", {
          kind: "unavailable",
        });
      }
      const results: WebSearchResult[] = [];
      for (const item of data) {
        if (results.length >= maxResults) break;
        const r = toResult(item);
        if (r) results.push(r);
      }
      return { results };
    },
  };
}
