import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FakeE2BServer } from "@capybara-hq/testing";

/** The network bodies the stub accepted, by sandbox id. */
/** How many calls the fake had seen when each network update arrived, by sandbox id. */
export const networkUpdateAt = new Map<string, number[]>();
export const networkUpdates = new Map<string, unknown[]>();

/**
 * The two routes the fake E2B does not have and the provider needs: `GET /sandboxes/{id}` (state,
 * access token and the network as the sandbox was last given it) and `PUT /sandboxes/{id}/network`
 * (E2B's answer: 204 when running, its 404 when paused or missing; the new network is recorded on
 * the fake's sandbox, as E2B does).
 */
const netRoutes = (
  fakeServer: FakeE2BServer,
  method: string,
  path: string,
  body: Buffer,
): { status: number; body: unknown } | undefined => {
  const get = /^\/sandboxes\/([^/]+)$/.exec(path);
  const put = /^\/sandboxes\/([^/]+)\/network$/.exec(path);
  const id = decodeURIComponent((get ?? put)?.[1] ?? "");
  if (method === "GET" && get) {
    const box = fakeServer.sandboxes.get(id);
    if (box === undefined)
      return { status: 404, body: { code: 404, message: `sandbox ${id} not found` } };
    return {
      status: 200,
      body: {
        sandboxID: id,
        templateID: box.templateID,
        state: box.state,
        allowInternetAccess: box.allowInternetAccess,
        network: box.network,
        envdAccessToken: box.envdAccessToken,
        domain: "e2b.app",
      },
    };
  }
  if (method === "PUT" && put) {
    const box = fakeServer.sandboxes.get(id);
    if (box?.state !== "running") {
      return { status: 404, body: { code: 404, message: `sandbox ${id} not found` } };
    }
    const update = JSON.parse(body.toString("utf8")) as {
      allow_internet_access?: boolean;
      allowOut?: string[];
      denyOut?: string[];
    };
    networkUpdateAt.set(id, [...(networkUpdateAt.get(id) ?? []), fakeServer.calls.length]);
    networkUpdates.set(id, [...(networkUpdates.get(id) ?? []), update]);
    box.allowInternetAccess = update.allow_internet_access ?? true;
    box.network =
      update.allowOut === undefined && update.denyOut === undefined
        ? undefined
        : { ...(update.allowOut && { allowOut: update.allowOut }), denyOut: update.denyOut };
    return { status: 204, body: undefined };
  }
  return undefined;
};

/**
 * A proxy in front of a fake E2B: `override` may answer a request itself (to play an E2B answer
 * the fake cannot give); everything else is forwarded.
 */
export const proxyOf = async (
  target: FakeE2BServer,
  override: (
    method: string,
    path: string,
    body: Buffer,
  ) =>
    | { status: number; body: unknown }
    | undefined
    | Promise<{ status: number; body: unknown } | undefined>,
) => {
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const own =
        (await override(req.method ?? "GET", path, Buffer.concat(chunks))) ??
        netRoutes(target, req.method ?? "GET", path, Buffer.concat(chunks));
      if (own) {
        res
          .writeHead(own.status, { "content-type": "application/json" })
          .end(JSON.stringify(own.body));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && k !== "host" && k !== "content-length") headers[k] = v;
      }
      const body = Buffer.concat(chunks);
      const r = await fetch(target.url + (req.url ?? "/"), {
        method: req.method ?? "GET",
        headers,
        ...(body.byteLength > 0 && { body }),
      });
      const out = Buffer.from(await r.arrayBuffer());
      const resHeaders: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (k !== "content-length" && k !== "transfer-encoding") resHeaders[k] = v;
      });
      res.writeHead(r.status, resHeaders).end(out);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
};
