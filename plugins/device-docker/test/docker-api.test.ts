import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDockerClient } from "../src/docker-api.js";

/**
 * The request lines the Docker client sends. Behind the socket proxy sits capybara-hq/core's
 * device-engine guard, which admits a query only as plain `key=value` pairs whose values hold
 * letters, digits and `_ . : / @ -` (no `%` escape, `+`, `;` or other separator): the client
 * sends every value unencoded and refuses one outside that class before it sends anything.
 * Needs no Docker.
 */

/** The guard's query pair (core packages/kernel/src/sandbox/device-engine-guard/routes.ts PAIR). */
const GUARD_PAIR = /^([A-Za-z0-9_]+)=([A-Za-z0-9_.:/@-]*)$/;

describe("Docker client request lines", () => {
  let server: Server;
  const urls: string[] = [];
  let endpoint: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      urls.push(req.url ?? "");
      req.resume();
      req.on("end", () => res.end("{}"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `tcp://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const sent = async (path: string, query: Record<string, string | number | boolean>) => {
    urls.length = 0;
    await createDockerClient(endpoint).json("POST", path, {
      query,
      signal: AbortSignal.timeout(10_000),
    });
    return urls[0] as string;
  };

  it.each([
    ["/images/create", { fromImage: "ghcr.io/capybara-hq/capybara-sandbox:0.1.0-rc.42" }],
    [
      "/images/create",
      {
        fromImage: `ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:${"a".repeat(64)}`,
      },
    ],
    ["/images/create", { fromImage: "127.0.0.1:5000/local/sandbox:test-1" }],
    ["/containers/create", { name: "cap-device-1-g1" }],
    ["/containers/cap-device-1-g1/stop", { t: 5 }],
    ["/containers/cap-device-1-g1", { force: true }],
  ])("%s %j goes out unencoded, as the guard admits it", async (path, query) => {
    const url = await sent(path, query);
    const [, qs = ""] = url.split("?");
    expect(url).not.toContain("%");
    for (const pair of qs.split("&")) expect(pair).toMatch(GUARD_PAIR);
    expect(qs).toBe(
      Object.entries(query)
        .map(([k, v]) => `${k}=${v}`)
        .join("&"),
    );
  });

  it.each([["a b"], ["x%2F"], ["x&y=1"], ["x+y"], ["x;y"], ["x#y"], ["x=y"], ["é"]])(
    "refuses the value %j before sending anything",
    async (value) => {
      urls.length = 0;
      await expect(
        createDockerClient(endpoint).json("POST", "/images/create", {
          query: { fromImage: value },
          signal: AbortSignal.timeout(10_000),
        }),
      ).rejects.toThrow(/device Engine guard/);
      expect(urls).toEqual([]);
    },
  );
});
