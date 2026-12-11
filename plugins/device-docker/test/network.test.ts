import type { SandboxLimits } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  egressProxyEnv,
  engineSupported,
  hostDeniedCidrs,
  internalNetworkCreateBody,
  internalNetworkHardened,
  proxyImageStale,
  sandboxEnv,
  shmBytes,
} from "../src/provider.js";

/**
 * The sandbox network without Docker: the environment of the sandbox and of its egress proxy, the
 * shm size, and the hardening of the internal network. What a call may reach is not decided here
 * but by the rules each call carries (egress-proxy tests).
 */

const MIB = 1024 * 1024;

const limits = (memoryMb: number): SandboxLimits => ({
  cpu: 1,
  memoryMb,
  diskMb: 1024,
  maxCommandSeconds: 60,
});

describe("shmBytes", () => {
  it("is a quarter of the memory, at most 1 GiB, for every instance", () => {
    expect(shmBytes(limits(2048))).toBe(512 * MIB);
    expect(shmBytes(limits(256))).toBe(64 * MIB);
    expect(shmBytes(limits(16384))).toBe(1024 * MIB);
  });
});

describe("sandboxEnv", () => {
  const name = "cap-device-x";
  const proxy = "http://cap-device-x-egress:3128";

  it("HTTP(S)_PROXY, ALL_PROXY / GRPC_PROXY and ssh through SOCKS5; loopback bypasses the proxy", () => {
    const env = sandboxEnv(name);
    expect(env).toEqual(
      expect.arrayContaining([
        `HTTP_PROXY=${proxy}`,
        `HTTPS_PROXY=${proxy}`,
        `http_proxy=${proxy}`,
        `https_proxy=${proxy}`,
        "NO_PROXY=localhost,127.0.0.1,::1",
        `ALL_PROXY=${proxy}`,
        `all_proxy=${proxy}`,
        `GRPC_PROXY=${proxy}`,
        `grpc_proxy=${proxy}`,
        "GIT_SSH_COMMAND=ssh -o ProxyCommand='nc -X 5 -x cap-device-x-egress:1080 %h %p'",
      ]),
    );
    // the socket proxy rejects any non-ASCII byte in create bodies
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII range check
    expect(env.every((e) => /^[\x00-\x7f]*$/.test(e))).toBe(true);
  });
});

describe("egressProxyEnv", () => {
  it("starts closed: an empty allowlist, the ports and the create-time token", () => {
    expect(egressProxyEnv()).toEqual([
      "MODE=allowlist",
      "ALLOW_HOSTS=[]",
      "PORT=3128",
      "SOCKS_PORT=1080",
      "FENCE=0",
    ]);
    expect(egressProxyEnv(undefined, [], undefined, 12)).toContain("FENCE=12");
  });

  it("the deployment's denied CIDRs go through DENIED_CIDRS, absent when empty", () => {
    const denied = ["203.0.113.0/24", "2001:db8::/32"];
    expect(egressProxyEnv(undefined, denied)).toContain(`DENIED_CIDRS=${JSON.stringify(denied)}`);
    expect(egressProxyEnv(undefined, []).some((e) => e.startsWith("DENIED_CIDRS="))).toBe(false);
  });

  it("test hosts go through CAPYBARA_EGRESS_TEST_HOSTS", () => {
    expect(egressProxyEnv({ "a.example.com": "10.0.0.1" })).toContain(
      'CAPYBARA_EGRESS_TEST_HOSTS={"a.example.com":"10.0.0.1"}',
    );
  });

  it("test resolver answers go through CAPYBARA_EGRESS_TEST_RESOLVE", () => {
    const env = egressProxyEnv(undefined, [], { "m.example.com": "169.254.169.254" });
    expect(env).toContain('CAPYBARA_EGRESS_TEST_RESOLVE={"m.example.com":"169.254.169.254"}');
    expect(egressProxyEnv().some((e) => e.includes("TEST_RESOLVE"))).toBe(false);
  });
});

describe("instance network hardening (no Docker)", () => {
  it("creates the internal network without a host-side IPv4 gateway and without IPv6", () => {
    const body = internalNetworkCreateBody("cap-device-x", { a: "b" });
    expect(body).toMatchObject({
      Name: "cap-device-x-net",
      Driver: "bridge",
      Internal: true,
      EnableIPv6: false,
      Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
      Labels: { a: "b" },
    });
    expect(internalNetworkHardened({ "com.docker.network.bridge.inhibit_ipv4": "true" })).toBe(
      true,
    );
    // a network made by an earlier version (gateway on the host bridge) is not hardened
    expect(internalNetworkHardened({})).toBe(false);
    expect(internalNetworkHardened(null)).toBe(false);
  });

  it("denies the Docker host's own interface addresses when Docker is local, never loopback", () => {
    const interfaces = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      en0: [
        { address: "203.0.113.7", family: "IPv4", internal: false },
        { address: "2001:db8::7", family: "IPv6", internal: false },
        { address: "fe80::1%en0", family: "IPv6", internal: false },
      ],
    } as unknown as Parameters<typeof hostDeniedCidrs>[1];
    for (const endpoint of [
      "unix:///var/run/docker.sock",
      "/var/run/docker.sock",
      "http://127.0.0.1:2375",
      "tcp://localhost:2375",
      "http://[::1]:2375",
    ]) {
      expect(hostDeniedCidrs(endpoint, interfaces), endpoint).toEqual([
        "203.0.113.7/32",
        "2001:db8::7/128",
        "fe80::1/128",
      ]);
    }
    // a remote Docker host: its addresses are not this machine's (README: deniedCidrs)
    expect(hostDeniedCidrs("http://docker-proxy:2375", interfaces)).toEqual([]);
    expect(hostDeniedCidrs("tcp://10.0.0.5:2375", interfaces)).toEqual([]);
  });

  it("needs Docker Engine 25 or newer (the bridge option that removes the host gateway)", () => {
    expect(engineSupported("29.9.3")).toBe(true);
    expect(engineSupported("25.0.0")).toBe(true);
    expect(engineSupported("24.0.9")).toBe(false);
    expect(engineSupported("not-a-version")).toBe(false);
  });
});

describe("proxyImageStale", () => {
  const REF = "ghcr.io/capybara-hq/capybara-sandbox-egress:0.1.0-rc.31";
  const NEW = "sha256:2222";
  const OLD = "sha256:1111";

  it("the same tag on an earlier build (another image id) is stale", () => {
    expect(proxyImageStale({ id: OLD, ref: REF }, { id: NEW, ref: REF })).toBe(true);
  });

  it("the configured image under the same reference is current", () => {
    expect(proxyImageStale({ id: NEW, ref: REF }, { id: NEW, ref: REF })).toBe(false);
  });

  it("the image id decides over the reference: the same image under another name is current", () => {
    expect(proxyImageStale({ id: NEW, ref: "local/egress:dev" }, { id: NEW, ref: REF })).toBe(
      false,
    );
    expect(
      proxyImageStale(
        { id: OLD, ref: "ghcr.io/capybara-hq/capybara-sandbox-egress:0.1.0-rc.30" },
        { id: NEW, ref: REF },
      ),
    ).toBe(true);
  });

  it("without an id on either side the references are compared", () => {
    expect(proxyImageStale({ ref: "egress:rc.30" }, { id: NEW, ref: REF })).toBe(true);
    expect(proxyImageStale({ id: OLD, ref: REF }, { ref: REF })).toBe(false);
    expect(proxyImageStale({}, { id: NEW, ref: REF })).toBe(false);
  });
});
