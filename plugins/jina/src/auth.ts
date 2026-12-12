import { apiKeyOf, type JinaEnv, parseJinaConfig } from "./config.js";
import type { JinaAuth, JinaFetch } from "./http.js";

/**
 * The key and the client for one Jina call. In process the config holds the key. In an isolated
 * revision the kernel projects only its presence (`credentialPresent`): the provider claims the
 * reviewed placement for its operation (`search` for `web-search.search`, `reader` for
 * `web-fetch.fetch`), one reference per request, and the kernel attaches the key to the request it
 * allows (the reviewed URL field's origin and path, its method). The child never reads the key.
 */
export async function jinaAuth(
  env: JinaEnv,
  call: {
    placement: string;
    /**
     * The in-process client: `configUrlFetch` over the call's URL field, built by the caller so
     * an org-set URL is checked as the org's (and the config lint reads which field it guards).
     */
    guarded: JinaFetch;
    config: unknown;
    credentialPresent: Readonly<Record<string, boolean>> | undefined;
    orgId: string | undefined;
  },
): Promise<{ auth: JinaAuth; fetch: JinaFetch }> {
  const configReference = env.secrets?.configReference;
  if (parseJinaConfig(call.config)?.apiKey === undefined && configReference !== undefined) {
    // no key projected and none present: the same "not configured" error as in process
    if (call.credentialPresent?.apiKey !== true) apiKeyOf(call.config);
    const secretRef = await configReference(call.placement);
    return {
      auth: { secretRef },
      fetch: (url, init, opts) =>
        env.net.fetch(url, init, {
          ...(call.orgId !== undefined && { orgId: call.orgId }),
          ...opts,
        }),
    };
  }
  return { auth: { apiKey: apiKeyOf(call.config) }, fetch: call.guarded };
}
