import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DeviceAccessError,
  type DeviceServiceSpec,
  type InputRequired,
  type ServiceBlockedHost,
  type ToolCallContext,
  ToolError,
  type ToolHandler,
  type ToolResult,
  type ToolSpec,
  validateInputForm,
  validateToolSpec,
} from "@capybara-hq/plugin-sdk";
import { assertIsolatedToolSchema } from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import {
  AUTH_SIGN_IN_TEXT,
  blockedByDialogText,
  DIALOG_QUOTE_CHARS,
  DOWNLOAD_BLOCKED_PREFIX,
  dialogQuote,
  MAX_TABS_PER_CONVERSATION,
  type PendingDialogView,
  REPLY_TOO_LARGE_MESSAGE,
  type SiteAccessChallenge,
  type SiteAccessGrant,
  type ToolOp,
  type ToolReply,
  type ToolRequest,
} from "../daemon/protocol.js";
import {
  type BrowserDeps,
  NO_TAB_MESSAGE,
  NOT_OWNER_MESSAGE,
  REQUEST_TIMEOUT_MS,
  RESTART_ATTEMPTS,
  RESTARTING_MESSAGE,
  TAKEN_OVER_MESSAGE,
  TOOL_TIMEOUT_MS,
} from "../src/browser.js";
import { registerDialogTool } from "../src/dialog.js";
import { registerHandoffTool, shortReason } from "../src/handoff.js";
import { serviceSpecLoader } from "../src/service.js";
import { registerBrowserTools, SCREENSHOT_MAX_BYTES } from "../src/tools.js";

const SPEC: DeviceServiceSpec = {
  name: "browser",
  runtime: "node",
  entry: "daemon.mjs",
  args: [],
  files: { "daemon.mjs": new Uint8Array([1]) },
};

const PAGE = { url: "https://example.com/", title: "Example", tabId: "t1" };

/** A fake ctx.deviceAccess whose service answers `answer(req)`; it records every call. */
function fake(
  answer: (req: ToolRequest) => ToolReply = () => ({ ok: true, page: PAGE, blockedHosts: [] }),
  /** The service process's start time each ensureService reports, by call (the last repeats). */
  starts: string[] = ["2026-11-24T00:00:00Z"],
) {
  let ensures = 0;
  const contexts: unknown[] = [];
  const log: string[] = [];
  /** The operations sent (without the conversation fields, see `sent`). */
  const requests: ToolOp[] = [];
  /** The requests exactly as they went on the socket. */
  const sent: ToolRequest[] = [];
  const reported: { hosts: ServiceBlockedHost[]; url?: string | undefined }[] = [];
  /** Every report's `service`. */
  const reportedServices: (string | undefined)[] = [];
  /** The root's live loopback ports the kernel answers, and the scopes it was asked for. */
  let livePorts: number[] = [];
  const portScopes: unknown[] = [];
  const siteAsks: (SiteAccessChallenge & { service: string })[] = [];
  const siteScopes: unknown[] = [];
  let liveSiteGrants: (SiteAccessGrant & { source: "human"; expiresAt: string })[] = [];
  let failWith: Error | undefined;
  /** Requests that throw instead of answering (the daemon's socket gone), by request index. */
  const requestFailures = new Map<number, Error>();
  const deps: BrowserDeps = {
    deviceAccess: {
      async ensureService(_call, spec) {
        log.push(`ensure:${spec.name}`);
        if (failWith) throw failWith;
        const startedAt = starts[Math.min(ensures++, starts.length - 1)] ?? null;
        return { name: spec.name, state: "running", startedAt, stateDir: "/s" };
      },
      async request(original, req) {
        contexts.push(original);
        const body = JSON.parse(new TextDecoder().decode(req.body)) as ToolRequest;
        log.push(`request:${req.service}:${body.op}`);
        sent.push(body);
        const {
          conversationId: _c,
          rootConversationId: _r,
          loopbackPorts: _l,
          siteAccess: _a,
          siteGrants: _g,
          ...op
        } = body;
        requests.push(op as ToolOp);
        const failure = requestFailures.get(requests.length - 1);
        if (failure) throw failure;
        return new TextEncoder().encode(JSON.stringify(answer(body)));
      },
      reportBlockedHosts(_call, hosts, opts) {
        log.push("report");
        reported.push({ hosts, url: opts?.url });
        reportedServices.push(opts?.service);
      },
      async requestSiteAccess(_call, ask) {
        siteAsks.push(ask);
      },
      async siteGrants(scope) {
        siteScopes.push(scope);
        return liveSiteGrants;
      },
      async loopbackPorts(scope) {
        portScopes.push(scope);
        return livePorts.map((port) => ({
          port,
          source: "owner-panel" as const,
          expiresAt: "2026-11-29T00:00:00Z",
          database: port === 5432,
        }));
      },
    },
    serviceSpec: async () => SPEC,
  };
  const tools = new Map<string, { spec: ToolSpec; handler: ToolHandler }>();
  const reg = {
    register: (spec: ToolSpec, handler: ToolHandler) =>
      void tools.set(spec.name, { spec, handler }),
  };
  registerBrowserTools({ tools: reg }, deps);
  registerHandoffTool({ tools: reg }, deps);
  registerDialogTool({ tools: reg }, deps);
  return {
    deps,
    log,
    contexts,
    requests,
    sent,
    reported,
    reportedServices,
    portScopes,
    siteAsks,
    siteScopes,
    setSiteGrants: (grants: typeof liveSiteGrants) => {
      liveSiteGrants = grants;
    },
    setLivePorts: (ports: number[]) => {
      livePorts = ports;
    },
    tools,
    fail: (e: Error) => {
      failWith = e;
    },
    failRequest: (index: number, e: Error) => {
      requestFailures.set(index, e);
    },
    run: (name: string, input: unknown, c: ToolCallContext = call()) => {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      return t.handler(input, c);
    },
  };
}

const call = (over: Partial<ToolCallContext> = {}): ToolCallContext => ({
  orgId: "org",
  accountId: "acc",
  ownerAccountId: "acc",
  agentId: "agent",
  conversationId: "conv",
  rootConversationId: "conv",
  callId: "call-1",
  signal: new AbortController().signal,
  ...over,
});

const textOf = (r: ToolResult | InputRequired): string =>
  "content" in r
    ? r.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
    : "";

const POLICIES: Record<string, "allow" | "ask"> = {
  browser_navigate: "allow",
  browser_tabs: "ask",
  browser_snapshot: "allow",
  browser_console: "allow",
  browser_network: "allow",
  browser_pdf: "allow",
  browser_viewport: "allow",
  browser_permissions: "ask",
  browser_evaluate: "ask",
  browser_storage: "ask",
  browser_drag: "ask",
  browser_drag_at: "ask",
  browser_fill_form: "ask",
  browser_screenshot: "allow",
  browser_wait: "allow",
  browser_handoff: "allow",
  browser_click: "ask",
  browser_type: "ask",
  browser_select: "ask",
  browser_press: "ask",
  browser_scroll: "ask",
  browser_hover: "ask",
  browser_upload: "ask",
  browser_click_at: "ask",
  browser_type_at: "ask",
  browser_dialog: "ask",
};

describe("browser tools", () => {
  it("navigate ensures the service then requests navigate", async () => {
    const f = fake();
    const r = await f.run("browser_navigate", { url: "https://example.com" });
    expect(f.log).toEqual(["ensure:browser", "request:browser:navigate"]);
    expect(f.requests[0]).toEqual({ op: "navigate", url: "https://example.com" });
    expect(textOf(r)).toContain("Example");
    expect(textOf(r)).toContain("https://example.com/");
  });

  it("passes only validated developer tool fields to the device", async () => {
    const f = fake();
    await f.run("browser_console", { sinceSeq: 42, conversationId: "other" });
    await f.run("browser_network", { failedOnly: true });
    await f.run("browser_pdf", { name: "report", landscape: true });
    expect(f.requests).toEqual([
      { op: "console", sinceSeq: 42 },
      { op: "network", failedOnly: true },
      { op: "pdf", name: "report", landscape: true },
    ]);
    expect(f.sent.map((r) => r.conversationId)).toEqual(["conv", "conv", "conv"]);
  });

  it("propagates a rejected site access request before claiming approval is pending", async () => {
    const f = fake(() => ({
      ok: false,
      error: "site_access",
      message: "Approval needed.",
      blockedHosts: [],
      siteAccess: {
        action: "evaluate",
        origin: "https://fixture.example",
        detail: "document.title",
      },
    }));
    const failure = new Error("Site approval could not be recorded");
    f.deps.deviceAccess.requestSiteAccess = async () => {
      throw failure;
    };
    await expect(f.run("browser_evaluate", { expression: "document.title" })).rejects.toBe(failure);
    expect(f.sent).toHaveLength(1);
  });

  it("reports one validated browser site crossing and presents the pending action", async () => {
    const challenge = {
      action: "evaluate",
      origin: "https://fixture.example",
      detail: "document.title",
    } as const;
    const f = fake(() => ({
      ok: false,
      error: "site_access",
      message: "Approval needed.",
      siteAccess: challenge,
      blockedHosts: [{ host: "internal.test", port: 443, layer: "device" }],
    }));
    await expect(f.run("browser_evaluate", { expression: challenge.detail })).rejects.toThrow(
      /an approval was requested/i,
    );
    expect(f.siteAsks).toEqual([{ ...challenge, service: "browser" }]);
    expect(f.reported).toEqual([]);
    const approval = {
      action: "evaluate",
      origin: challenge.origin,
      detailSha256: "a".repeat(64),
      source: "human",
    } as const;
    await expect(
      f.run("browser_evaluate", { expression: challenge.detail }, call({ siteAccess: approval })),
    ).rejects.toThrow("Approval needed.");
    expect(f.siteAsks).toHaveLength(1);
  });

  it("does not turn an invalid or unrelated daemon detail into an approval", async () => {
    for (const siteAccess of [
      { action: "storage-clear", origin: "https://fixture.example", detail: "cookies" },
      { action: "evaluate", origin: "http://[::1]", detail: "title" },
      { action: "evaluate", origin: "https://fixture.example/path", detail: "title" },
      { action: "evaluate", origin: "https://fixture.example", detail: "" },
    ] as const) {
      const f = fake(() => ({
        ok: false,
        error: "site_access",
        message: "Approval needed.",
        siteAccess,
        blockedHosts: [],
      }));
      await expect(f.run("browser_evaluate", { expression: "document.title" })).rejects.toThrow(
        "Approval needed.",
      );
      expect(f.siteAsks).toEqual([]);
    }
  });

  it("reads site grants afresh and sends only kernel approval on the wire", async () => {
    const f = fake();
    const origin = "https://fixture.example";
    const grant = {
      action: "evaluate",
      origin,
      source: "human",
      expiresAt: "2099-01-01T00:00:00.000Z",
    } as const;
    f.setSiteGrants([grant]);
    const request = {
      expression: "document.title",
      siteAccess: { origin: "https://spoof.example" },
    };
    await f.run(
      "browser_evaluate",
      request,
      call({ conversationId: "child", rootConversationId: "root" }),
    );
    expect(f.sent[0]).toMatchObject({
      conversationId: "child",
      rootConversationId: "root",
      siteGrants: [{ action: grant.action, origin, expiresAt: grant.expiresAt }],
    });
    expect(f.sent[0]).not.toHaveProperty("siteAccess");
    f.setSiteGrants([]);
    const approval = {
      action: "evaluate",
      origin,
      detailSha256: "a".repeat(64),
      source: "review-model",
    } as const;
    await f.run("browser_evaluate", request, call({ siteAccess: approval }));
    expect(f.sent[1]).toMatchObject({ siteGrants: [], siteAccess: approval });
    expect(f.siteScopes[0]).toEqual({
      orgId: "org",
      accountId: "acc",
      conversationId: "child",
      service: "browser",
    });
  });

  it("non-owner trigger fails with the owner message", async () => {
    const f = fake();
    await expect(f.run("browser_snapshot", {}, call({ accountId: "other" }))).rejects.toThrow(
      new ToolError("Browser tools only run for the conversation's owner on their own device."),
    );
    expect(NOT_OWNER_MESSAGE).toBe(
      "Browser tools only run for the conversation's owner on their own device.",
    );
    expect(f.log).toEqual([]);
  });

  it("reads the tree's live ports again after a restart (a revoke may have caused it)", async () => {
    let n = 0;
    const f = fake(() => {
      if (n++ > 0) return { ok: true, page: PAGE, blockedHosts: [] };
      // the port is revoked while the service restarts
      f.setLivePorts([]);
      return { ok: false, error: "restart", message: "installed", blockedHosts: [] };
    }, ["T1", "T2"]);
    f.setLivePorts([3999]);
    await f.run("browser_snapshot", {});
    expect(f.sent.map((q) => q.loopbackPorts)).toEqual([[3999], []]);
  });

  it("a restart reply waits for the old process to exit, starts the service again and retries", async () => {
    // the daemon installed the browser into the install directory, sealed it and exits; the
    // device reports the old process (its start time) until it is gone, so the next two ensures
    // find it still running and no request goes to it
    let n = 0;
    const f = fake(
      () =>
        n++ === 0
          ? { ok: false, error: "restart", message: "installed", blockedHosts: [] }
          : { ok: true, page: PAGE, blockedHosts: [] },
      ["T1", "T1", "T1", "T2"],
    );
    const r = await f.run("browser_snapshot", {});
    expect(textOf(r)).toContain("Example");
    expect(f.log).toEqual([
      "ensure:browser",
      "request:browser:snapshot",
      "ensure:browser",
      "ensure:browser",
      "ensure:browser",
      "request:browser:snapshot",
    ]);
  });

  it("a request failing while the new process starts is retried in the same call", async () => {
    let n = 0;
    const f = fake(
      () =>
        n++ === 0
          ? { ok: false, error: "restart", message: "installed", blockedHosts: [] }
          : { ok: true, page: PAGE, blockedHosts: [] },
      ["T1", "T2"],
    );
    f.failRequest(1, new Error("device service browser.browser is not running"));
    const r = await f.run("browser_snapshot", {});
    expect(textOf(r)).toContain("Example");
    expect(f.log).toEqual([
      "ensure:browser",
      "request:browser:snapshot",
      "ensure:browser",
      "request:browser:snapshot",
      "ensure:browser",
      "request:browser:snapshot",
    ]);
  });

  it("dispatches a once-approved site action only once to a replacement that loses its reply", async () => {
    const f = fake(
      (_request) => ({
        ok: false,
        error: "restart",
        message: "installed",
        blockedHosts: [],
      }),
      ["old", "replacement", "replacement"],
    );
    f.failRequest(1, new Error("reply lost after execution"));
    const siteAccess = {
      action: "evaluate",
      origin: "https://fixture.example",
      detailSha256: "a".repeat(64),
      source: "human",
    } as const;
    await expect(
      f.run("browser_evaluate", { expression: "document.title" }, call({ siteAccess })),
    ).rejects.toThrow(/outcome is unknown/i);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]).toMatchObject({ op: "evaluate", siteAccess });
  });

  it("a daemon that keeps asking for a restart ends in an actionable error", async () => {
    const f = fake(
      () => ({ ok: false, error: "restart", message: "installed", blockedHosts: [] }),
      ["T1", "T2", "T3", "T4", "T5", "T6"],
    );
    await expect(f.run("browser_snapshot", {})).rejects.toThrow(new ToolError(RESTARTING_MESSAGE));
    expect(f.log.filter((l) => l.startsWith("ensure"))).toHaveLength(RESTART_ATTEMPTS + 1);
  });

  it("an installing reply is asked again within the call and passes once the browser runs", async () => {
    let n = 0;
    const installing = (done: number): ToolReply => ({
      ok: false,
      error: "installing",
      message: `The browser is being installed in the device (${done} of 180 MB downloaded); this happens once per browser version. Call the tool again in a moment.`,
      blockedHosts: [],
    });
    const f = fake(() =>
      n++ < 2 ? installing(n * 60) : { ok: true, page: PAGE, blockedHosts: [] },
    );
    f.deps.installWait = { maxMs: 10_000, firstPauseMs: 1 };
    const r = await f.run("browser_snapshot", {});
    expect(textOf(r)).toContain("Example");
    expect(f.log.filter((l) => l.startsWith("request"))).toHaveLength(3);
  });

  it("reauthorizes site grants after the browser reports that it is installing", async () => {
    let installing = true;
    const f = fake(() => {
      if (!installing) return { ok: true, page: PAGE, blockedHosts: [] };
      installing = false;
      f.setSiteGrants([]);
      return {
        ok: false,
        error: "installing",
        message: "The browser is installing.",
        blockedHosts: [],
      };
    });
    f.deps.installWait = { maxMs: 1000, firstPauseMs: 1 };
    const grant = {
      origin: "https://fixture.example",
      action: "evaluate",
      source: "human",
      expiresAt: "2099-01-01T00:00:00.000Z",
    } as const;
    f.setSiteGrants([grant]);
    await f.run("browser_evaluate", { expression: "document.title" });
    expect(f.sent[0]?.siteGrants).toHaveLength(1);
    expect(f.sent[1]?.siteGrants).toEqual([]);
  });

  it("a long install ends the call with the daemon's progress, never a service timeout", async () => {
    const f = fake(() => ({
      ok: false,
      error: "installing",
      message:
        "The browser is being installed in the device (120 of 180 MB downloaded); this happens once per browser version. Call the tool again in a moment.",
      blockedHosts: [],
    }));
    f.deps.installWait = { maxMs: 5, firstPauseMs: 1 };
    await expect(f.run("browser_navigate", { url: "https://example.com/" })).rejects.toThrow(
      /being installed in the device \(120 of 180 MB downloaded\).*Call the tool again/,
    );
    expect(f.log.filter((l) => l.startsWith("request")).length).toBeGreaterThanOrEqual(1);
  });

  it("a failed request without a restart is not retried", async () => {
    const f = fake();
    f.failRequest(0, new Error("boom"));
    await expect(f.run("browser_snapshot", {})).rejects.toBeInstanceOf(ToolError);
    expect(f.log).toEqual(["ensure:browser", "request:browser:snapshot"]);
  });

  it("blocked hosts are reported to deviceAccess with their layers", async () => {
    const f = fake(() => ({
      ok: true,
      page: PAGE,
      blockedHosts: [
        { host: "cdn.example.net", port: 443, layer: "device" },
        { host: "intranet.example.net", port: 443, layer: "address" },
      ],
    }));
    await f.run("browser_navigate", { url: "https://example.com" });
    expect(f.reported).toEqual([
      {
        hosts: [
          { host: "cdn.example.net", port: 443, layer: "device" },
          { host: "intranet.example.net", port: 443, layer: "address" },
        ],
        url: PAGE.url,
      },
    ]);
  });

  it("reports the exact private host and port after failed navigation without escalating", async () => {
    const target = { host: "10.42.0.7", port: 8080, layer: "address" } as const;
    const f = fake(() => ({
      ok: false,
      error: "blocked",
      message: "Private host blocked",
      blockedHosts: [target],
    }));
    await expect(f.run("browser_navigate", { url: "http://10.42.0.7:8080/path" })).rejects.toThrow(
      "Private host blocked",
    );
    expect(f.reported).toEqual([{ hosts: [target], url: undefined }]);
    expect(f.reportedServices).toEqual(["browser"]);
    expect(f.siteAsks).toEqual([]);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).not.toHaveProperty("outsideSandbox");
  });

  it("reports a loopback refusal with port and class to the kernel", async () => {
    const f = fake(() => ({
      ok: false,
      error: "blocked",
      message:
        "127.0.0.1:3999 is a local port on the device, which the browser reaches only after the port is approved for this conversation.",
      blockedHosts: [{ host: "127.0.0.1", port: 3999, layer: "address", class: "loopback" }],
    }));
    await expect(
      f.run("browser_navigate", { url: "http://127.0.0.1:3999/" }),
    ).rejects.toBeInstanceOf(ToolError);
    expect(f.reported).toEqual([
      {
        hosts: [{ host: "127.0.0.1", port: 3999, layer: "address", class: "loopback" }],
        url: undefined,
      },
    ]);
    expect(f.reportedServices).toEqual(["browser"]);
  });

  it("sends the root's live ports with each daemon request", async () => {
    const f = fake();
    f.setLivePorts([3999, 5432]);
    const sub = call({ conversationId: "child", rootConversationId: "root", accountId: "acc" });
    await f.run("browser_snapshot", {}, sub);
    expect(f.sent[0]?.loopbackPorts).toEqual([3999, 5432]);
    expect(f.portScopes).toEqual([
      { orgId: "org", conversationId: "child", accountId: "acc", service: "browser" },
    ]);
    // a grant that ended: the next request carries the narrower set
    f.setLivePorts([]);
    await f.run("browser_snapshot", {}, sub);
    expect(f.sent[1]?.loopbackPorts).toEqual([]);
  });

  it("closes every port when the live ports cannot be read", async () => {
    const f = fake();
    f.deps.deviceAccess.loopbackPorts = async () => {
      throw new DeviceAccessError("no_device", "No device.");
    };
    await f.run("browser_snapshot", {});
    expect(f.sent[0]?.loopbackPorts).toEqual([]);
  });

  it("a malformed blocked host entry is dropped, an unknown layer is the device's", async () => {
    const f = fake(
      () =>
        ({
          ok: true,
          page: PAGE,
          blockedHosts: ["bare.example", { host: "" }, null, { host: "odd.example", layer: "x" }],
        }) as never,
    );
    await f.run("browser_navigate", { url: "https://example.com" });
    expect(f.reported).toEqual([
      { hosts: [{ host: "odd.example", layer: "device" }], url: PAGE.url },
    ]);
  });

  it("blocked hosts on a failed reply are reported before the error", async () => {
    const f = fake(() => ({
      ok: false,
      error: "blocked",
      message: "The device's network settings block a.example.",
      blockedHosts: [{ host: "a.example", port: 443, layer: "device" }],
    }));
    await expect(f.run("browser_navigate", { url: "https://a.example" })).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(f.reported).toEqual([
      { hosts: [{ host: "a.example", port: 443, layer: "device" }], url: undefined },
    ]);
  });

  it("taken_over maps to the actionable ToolError", async () => {
    const f = fake(() => ({ ok: false, error: "taken_over", message: "x", blockedHosts: [] }));
    await expect(f.run("browser_click", { ref: "e1" })).rejects.toThrow(
      new ToolError("The user is controlling the browser; call browser_wait or browser_handoff."),
    );
    expect(TAKEN_OVER_MESSAGE).toBe(
      "The user is controlling the browser; call browser_wait or browser_handoff.",
    );
  });

  it("first result after takeover carries the user-control note", async () => {
    const f = fake(() => ({
      ok: true,
      page: PAGE,
      blockedHosts: [],
      userControlledSince: "2026-11-24T10:00:00.000Z",
    }));
    const r = await f.run("browser_snapshot", {});
    expect(
      textOf(r).startsWith(
        "The user controlled the browser from 2026-11-24T10:00:00.000Z; now at https://example.com/ (Example).",
      ),
    ).toBe(true);
  });

  it("the user-control note is kept when the reply has no page (the person closed its tabs)", async () => {
    const f = fake(() => ({
      ok: true,
      blockedHosts: [],
      userControlledSince: "2026-11-24T10:00:00.000Z",
      tabs: { open: 0, max: 6 },
    }));
    const r = await f.run("browser_tabs", { action: "list" });
    expect(textOf(r)).toBe(
      `The user controlled the browser from 2026-11-24T10:00:00.000Z.\n${NO_TAB_MESSAGE}\nTabs open in this conversation: 0 of 6.`,
    );
  });

  it("daemon errors become actionable ToolErrors", async () => {
    const f = fake(() => ({
      ok: false,
      error: "no_such_ref",
      message: "No element e9.",
      blockedHosts: [],
    }));
    const e = await f.run("browser_click", { ref: "e9" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toContain("No element e9.");
    expect((e as Error).message).toContain("browser_snapshot");
  });

  it("the device's network being down is said with its own next step", async () => {
    const message =
      "https://a.test/ could not be loaded (net::ERR_PROXY_CONNECTION_FAILED): the device's network proxy is not reachable, so no page loads on the device right now; this is not a problem of the address.";
    const f = fake(() => ({ ok: false, error: "network_unavailable", message, blockedHosts: [] }));
    await expect(f.run("browser_navigate", { url: "https://a.test/" })).rejects.toThrow(
      new ToolError(
        `${message} Retry after a while; if it keeps failing, ask the user to check the device's network.`,
      ),
    );
  });

  it("an unreachable page is said as the daemon found it", async () => {
    const message =
      "https://down.test/ could not be loaded (net::ERR_TUNNEL_CONNECTION_FAILED): the device's network could not connect to down.test:443 (the name did not resolve, or the host refused or did not answer the connection).";
    const f = fake(() => ({ ok: false, error: "unreachable", message, blockedHosts: [] }));
    await expect(f.run("browser_navigate", { url: "https://down.test/" })).rejects.toThrow(
      new ToolError(`${message} Check the address before retrying.`),
    );
  });

  it("device access refusals map to actionable text", async () => {
    const f = fake();
    f.fail(new DeviceAccessError("no_device", "kernel text"));
    await expect(f.run("browser_snapshot", {})).rejects.toThrow(
      new ToolError(
        "This conversation has no device; ask the user to pick a device for the conversation first.",
      ),
    );
    const g = fake();
    g.fail(new DeviceAccessError("capability_missing", "kernel text"));
    const e = await g.run("browser_snapshot", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toMatch(/device/);
  });

  it("an unrecognised failure is a generic retryable error, the cause logged only", async () => {
    const f = fake(() => {
      throw new Error("ECONNRESET 10.0.0.7:6379");
    });
    const warned: unknown[] = [];
    f.deps.log = { warn: (_m, meta) => void warned.push(meta) };
    const e = await f.run("browser_snapshot", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toBe(
      "The browser service in the device failed; retry, and ask the user to check the device if it keeps failing.",
    );
    expect(JSON.stringify(warned)).not.toBe("[]");
    const g = fake();
    g.fail(new ToolError("The device service browser was not started: denied. Ask the user."));
    await expect(g.run("browser_snapshot", {})).rejects.toThrow(/was not started/);
  });

  it("screenshot retries once with half the bytes when the reply was too large", async () => {
    const sizes: number[] = [];
    const f = fake((req) => {
      if (req.op !== "screenshot") return { ok: true, page: PAGE, blockedHosts: [] };
      sizes.push(req.maxBytes);
      return sizes.length === 1
        ? { ok: false, error: "failed", message: REPLY_TOO_LARGE_MESSAGE, blockedHosts: [] }
        : { ok: true, page: PAGE, blockedHosts: [], image: "AAAA" };
    });
    const r = (await f.run("browser_screenshot", {})) as ToolResult;
    expect(r.content).toContainEqual({ type: "image", mimeType: "image/jpeg", data: "AAAA" });
    expect(sizes).toEqual([SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_BYTES / 2]);
    // once only
    const g = fake(() => ({
      ok: false,
      error: "failed",
      message: REPLY_TOO_LARGE_MESSAGE,
      blockedHosts: [],
    }));
    await expect(g.run("browser_screenshot", {})).rejects.toThrow(/too large/);
    expect(g.requests).toHaveLength(2);
  });

  it("a blocked host gets one next step", async () => {
    const f = fake(() => ({
      ok: false,
      error: "blocked",
      message: "The device's network settings block x.test.",
      blockedHosts: [{ host: "x.test", port: 443, layer: "device" }],
    }));
    const e = await f.run("browser_navigate", { url: "https://x.test" }).catch((x: unknown) => x);
    expect((e as Error).message).toBe(
      "The device's network settings block x.test. The network note says whether the host can be allowed from this conversation; if it is not allowed, use another site.",
    );
  });

  it("a refused browser download host gets its own next step", async () => {
    const f = fake(() => ({
      ok: false,
      error: "blocked",
      message: `${DOWNLOAD_BLOCKED_PREFIX}cdn.playwright.dev.`,
      blockedHosts: [{ host: "cdn.playwright.dev", port: 443, layer: "device" }],
    }));
    const e = await f.run("browser_snapshot", {}).catch((x: unknown) => x);
    expect((e as Error).message).toBe(
      `${DOWNLOAD_BLOCKED_PREFIX}cdn.playwright.dev. Ask the user to allow these hosts so the browser can be installed, then retry.`,
    );
    expect((e as Error).message).not.toMatch(/another site/);
  });

  it("a service start that fails has its own text", async () => {
    const f = fake();
    f.fail(new Error("spawn failed"));
    const e = await f.run("browser_snapshot", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toBe(
      "The browser could not start in the device; retry, and ask the user to check the device if it keeps failing.",
    );
  });

  it("screenshot returns an image block", async () => {
    const f = fake(() => ({
      ok: true,
      page: PAGE,
      blockedHosts: [],
      image: "AAAA",
      text: "Screenshot 1280x800",
    }));
    const r = (await f.run("browser_screenshot", { fullPage: true })) as ToolResult;
    expect(r.content).toContainEqual({ type: "image", mimeType: "image/jpeg", data: "AAAA" });
    const req = f.requests[0] as Extract<ToolOp, { op: "screenshot" }>;
    expect(req.fullPage).toBe(true);
    expect(req.maxBytes).toBeGreaterThan(0);
  });

  it("maps each tool to its daemon request", async () => {
    const f = fake();
    await f.run("browser_tabs", { action: "open", url: "https://a.example" });
    await f.run("browser_type", { ref: "e2", text: "hi", submit: true });
    await f.run("browser_select", { ref: "e3", values: ["a"] });
    await f.run("browser_press", { key: "Enter" });
    await f.run("browser_scroll", { dy: 400 });
    await f.run("browser_hover", { ref: "e4" });
    await f.run("browser_upload", { ref: "e5", path: "/work/a.pdf" });
    await f.run("browser_click_at", { x: 10, y: 20 });
    await f.run("browser_type_at", { x: 10, y: 20, text: "q" });
    await f.run("browser_wait", { text: "Done", timeoutMs: 5000 });
    expect(f.requests).toEqual([
      { op: "tabs", action: "open", url: "https://a.example" },
      { op: "type", ref: "e2", text: "hi", submit: true },
      { op: "select", ref: "e3", values: ["a"] },
      { op: "press", key: "Enter" },
      { op: "scroll", dy: 400 },
      { op: "hover", ref: "e4" },
      { op: "upload", ref: "e5", path: "/work/a.pdf" },
      { op: "click_at", x: 10, y: 20 },
      { op: "type_at", x: 10, y: 20, text: "q" },
      { op: "wait", text: "Done", timeoutMs: 5000 },
    ]);
  });

  it("every request carries the call's conversation and root, never tool input's", async () => {
    const f = fake();
    const sub = call({ conversationId: "child", rootConversationId: "root" });
    await f.run("browser_navigate", { url: "https://example.com" }, sub);
    // input fields of those names (not in any schema) are neither forwarded nor trusted
    await f.run(
      "browser_tabs",
      { action: "list", conversationId: "evil", rootConversationId: "evil" },
      sub,
    );
    await f.run("browser_snapshot", { conversationId: "evil" }, call());
    expect(f.sent).toEqual([
      {
        op: "navigate",
        url: "https://example.com",
        conversationId: "child",
        rootConversationId: "root",
        loopbackPorts: [],
        siteGrants: [],
      },
      {
        op: "tabs",
        action: "list",
        conversationId: "child",
        rootConversationId: "root",
        loopbackPorts: [],
        siteGrants: [],
      },
      {
        op: "snapshot",
        conversationId: "conv",
        rootConversationId: "conv",
        loopbackPorts: [],
        siteGrants: [],
      },
    ]);
    expect(JSON.stringify(f.sent)).not.toContain("evil");
  });

  it("a result without a page says the conversation has no tab yet", async () => {
    const f = fake(() => ({ ok: true, blockedHosts: [], text: "No tabs of other conversations." }));
    const r = await f.run("browser_tabs", { action: "list" });
    expect(NO_TAB_MESSAGE).toBe("This conversation has no browser tab yet.");
    expect(textOf(r)).toBe(`${NO_TAB_MESSAGE}\nNo tabs of other conversations.`);
    expect(textOf(r)).not.toContain("Page:");
  });

  it("every answered result ends with the conversation's tab count", async () => {
    const tabs = { open: 2, max: MAX_TABS_PER_CONVERSATION };
    const ok = fake(() => ({ ok: true, page: PAGE, blockedHosts: [], text: "tree", tabs }));
    const r = await ok.run("browser_snapshot", {});
    expect(textOf(r).split("\n").at(-1)).toBe("Tabs open in this conversation: 2 of 6.");
    // a reply without a page
    const none = fake(() => ({ ok: true, blockedHosts: [], tabs: { open: 0, max: 6 } }));
    expect(textOf(await none.run("browser_tabs", { action: "list" }))).toBe(
      `${NO_TAB_MESSAGE}\nTabs open in this conversation: 0 of 6.`,
    );
    // an error the daemon answered
    const err = fake(() => ({
      ok: false,
      error: "no_such_ref",
      message: "No element e9.",
      blockedHosts: [],
      tabs: { open: 1, max: 6 },
    }));
    const e = (await err.run("browser_click", { ref: "e9" }).catch((x: unknown) => x)) as Error;
    expect(e).toBeInstanceOf(ToolError);
    expect(e.message).toBe(
      "No element e9. Call browser_snapshot for the current element refs.\nTabs open in this conversation: 1 of 6.",
    );
    // the takeover refusal too
    const taken = fake(() => ({
      ok: false,
      error: "taken_over",
      message: "x",
      blockedHosts: [],
      tabs: { open: 3, max: 6 },
    }));
    const t = (await taken.run("browser_click", { ref: "e1" }).catch((x: unknown) => x)) as Error;
    expect(t.message.split("\n").at(-1)).toBe("Tabs open in this conversation: 3 of 6.");
    // a reply with no (or a malformed) count adds no line
    const bad = fake(() => ({
      ok: true,
      page: PAGE,
      blockedHosts: [],
      tabs: { open: "2", max: 6 } as never,
    }));
    expect(textOf(await bad.run("browser_snapshot", {}))).not.toContain("Tabs open");
  });

  it("browser_tabs adopt sends the tab and needs a tabId", async () => {
    const f = fake();
    await f.run("browser_tabs", { action: "adopt", tabId: "t3" });
    expect(f.requests).toEqual([{ op: "tabs", action: "adopt", tabId: "t3" }]);
    for (const action of ["adopt", "switch", "close"])
      await expect(f.run("browser_tabs", { action })).rejects.toThrow(
        new ToolError(
          `browser_tabs needs a tabId for ${action}; call browser_tabs with action list for the tab ids, then retry.`,
        ),
      );
    expect(f.requests).toHaveLength(1);
    const spec = f.tools.get("browser_tabs")?.spec;
    if (spec === undefined) throw new Error("no browser_tabs");
    const props = spec.inputSchema.properties as { action: { enum: string[] } };
    expect(props.action.enum).toContain("adopt");
    expect(spec.description).toMatch(/other conversations/);
    expect(spec.description).toMatch(/adopt moves one of them/);
  });

  it("asks before cross-conversation tab actions and privileged developer operations", () => {
    const f = fake();
    expect([...f.tools.keys()].sort()).toEqual(Object.keys(POLICIES).sort());
    for (const [name, policy] of Object.entries(POLICIES)) {
      expect(f.tools.get(name)?.spec.defaultPolicy, name).toBe(policy);
    }
  });

  it("every tool declares a time limit that covers the device's first start and its own wait", () => {
    const f = fake();
    // any tool may be the first call: the instance start, the service files, the Chromium
    // download, then one daemon request (REQUEST_TIMEOUT_MS covers browser_wait's own wait)
    expect(TOOL_TIMEOUT_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS + 120_000);
    for (const name of f.tools.keys())
      expect(f.tools.get(name)?.spec.timeoutMs, name).toBe(TOOL_TIMEOUT_MS);
  });

  it("tool descriptions are English and pass validateToolSpec", () => {
    const f = fake();
    for (const { spec } of f.tools.values()) {
      expect(validateToolSpec(spec), spec.name).toEqual([]);
      expect(spec.name).not.toContain(".");
      expect(spec.description, spec.name).not.toMatch(/[㐀-鿿]/);
      expect(spec.description.length, spec.name).toBeGreaterThanOrEqual(20);
    }
    expect(f.tools.get("browser_upload")?.spec.description).toMatch(/workspace/);
  });

  it("every browser tool inputSchema fits the isolated tool-schema subset", () => {
    const f = fake();
    expect([...f.tools.keys()].sort()).toEqual(Object.keys(POLICIES).sort());
    const rejected: string[] = [];
    for (const { spec } of f.tools.values()) {
      try {
        assertIsolatedToolSchema(spec.inputSchema);
      } catch {
        rejected.push(spec.name);
      }
    }
    expect(rejected.sort()).toEqual([]);
  });

  it("browser_permissions refuses duplicate permission names without calling the device", async () => {
    const f = fake();
    await expect(
      f.run("browser_permissions", {
        action: "grant",
        origin: "https://example.com",
        permissions: ["camera", "camera"],
      }),
    ).rejects.toThrow(
      new ToolError(
        "browser_permissions does not accept duplicate permission names; pass each permission once and retry.",
      ),
    );
    expect(f.requests).toEqual([]);
  });

  it("browser_permissions forwards unique permissions and nullable geolocation", async () => {
    const f = fake();
    await f.run("browser_permissions", {
      action: "grant",
      origin: "https://example.com",
      permissions: ["camera", "microphone"],
      geolocation: { latitude: 37.7749, longitude: -122.4194, accuracy: 10 },
    });
    await f.run("browser_permissions", {
      action: "list",
      geolocation: null,
    });
    expect(f.requests).toEqual([
      {
        op: "permissions",
        action: "grant",
        origin: "https://example.com",
        permissions: ["camera", "microphone"],
        geolocation: { latitude: 37.7749, longitude: -122.4194, accuracy: 10 },
      },
      {
        op: "permissions",
        action: "list",
        geolocation: null,
      },
    ]);
  });

  it("browser_storage refuses duplicate storage kinds without calling the device", async () => {
    const f = fake();
    await expect(
      f.run("browser_storage", {
        action: "list",
        kinds: ["cookies", "cookies"],
      }),
    ).rejects.toThrow(
      new ToolError(
        "browser_storage does not accept duplicate storage kinds; pass each kind once and retry.",
      ),
    );
    expect(f.requests).toEqual([]);
  });

  it("browser_storage forwards unique storage kinds", async () => {
    const f = fake();
    await f.run("browser_storage", {
      action: "clear",
      origin: "http://localhost:4000",
      kinds: ["cookies", "localStorage"],
    });
    expect(f.requests).toEqual([
      {
        op: "storage",
        action: "clear",
        origin: "http://localhost:4000",
        kinds: ["cookies", "localStorage"],
      },
    ]);
  });

  it("browser_fill_form requires exactly one of text, checked, or values per field", async () => {
    const f = fake();
    const expected = (ref: string) =>
      new ToolError(
        `Field ${ref} in browser_fill_form requires exactly one of text, checked, or values; pass one of them and retry.`,
      );
    await expect(f.run("browser_fill_form", { fields: [{ ref: "e1" }] })).rejects.toThrow(
      expected("e1"),
    );
    await expect(
      f.run("browser_fill_form", {
        fields: [{ ref: "e2", text: "Ada", checked: true }],
      }),
    ).rejects.toThrow(expected("e2"));
    await expect(
      f.run("browser_fill_form", {
        fields: [{ ref: "e3", checked: false, values: ["a"] }],
      }),
    ).rejects.toThrow(expected("e3"));
    await expect(
      f.run("browser_fill_form", {
        fields: [{ ref: "e4", text: "Ada", checked: true, values: ["a"] }],
      }),
    ).rejects.toThrow(expected("e4"));
    expect(f.requests).toEqual([]);
  });

  it("browser_fill_form maps text, checked, and values to the daemon fill_form request", async () => {
    const f = fake();
    await f.run("browser_fill_form", {
      fields: [
        { ref: "e1", text: "Ada Lovelace" },
        { ref: "e2", text: "" },
        { ref: "e3", checked: true },
        { ref: "e4", checked: false },
        { ref: "e5", values: ["a", "b"] },
      ],
    });
    expect(f.requests).toEqual([
      {
        op: "fill_form",
        fields: [
          { ref: "e1", value: "Ada Lovelace" },
          { ref: "e2", value: "" },
          { ref: "e3", value: true },
          { ref: "e4", value: false },
          { ref: "e5", value: ["a", "b"] },
        ],
      },
    ]);
  });
});

describe("browser_handoff", () => {
  it("the title takes the reason's first sentence, cut at 40 characters", () => {
    expect(shortReason("请登录百度账号。登录后点完成。")).toBe("请登录百度账号");
    expect(shortReason("Sign in.\nThen continue")).toBe("Sign in");
    const long =
      "百度首页上已经弹出登录框（标签页 t1，左侧二维码 + 右侧「账号登录 / 短信登录」），登录必须由你本人完成";
    const s = shortReason(long);
    expect(Array.from(s)).toHaveLength(40);
    expect(s.endsWith("…")).toBe(true);
  });

  it("handoff returns InputRequired then resumes with the page state", async () => {
    const f = fake((req) =>
      req.op === "snapshot"
        ? { ok: true, page: PAGE, blockedHosts: [], text: '- button "Go" [ref=e1]' }
        : { ok: true, page: PAGE, blockedHosts: [] },
    );
    const first = (await f.run("browser_handoff", { message: "Please sign in." })) as InputRequired;
    expect(first.kind).toBe("input_required");
    expect(validateInputForm(first.form)).toEqual([]);
    // a short fixed title with the reason's start; the agent's full reason is the body
    expect(first.form.title).toEqual({
      zh: "请在浏览器中完成：Please sign in",
      en: "Finish in the browser: Please sign in",
    });
    expect(first.form.body).toBe("Please sign in.");
    const field = first.form.fields[0];
    expect(field?.key).toBe("done");
    expect(field?.schema).toEqual({ type: "boolean" });
    expect(field?.required).toBe(true);
    expect(field?.label).toEqual({ zh: "完成", en: "Done" });
    // two buttons on { done }: 完成 first (primary), 取消; the panel banner answers the same
    expect(field?.choices).toEqual([
      { value: true, label: { zh: "完成", en: "Done" } },
      { value: false, label: { zh: "取消", en: "Cancel" } },
    ]);
    // the person's conversation page opens the browser panel (a panel of this extension)
    expect(first.open).toEqual({ contribution: "browser" });
    expect(f.requests).toEqual([
      { op: "handoff_notice", callId: "call-1", message: "Please sign in." },
    ]);

    const resumed = call({
      resume: { state: first.state, answer: { done: true }, outcome: "answered" },
    });
    const r = await f.run("browser_handoff", { message: "Please sign in." }, resumed);
    expect(f.contexts[1]).toBe(resumed);
    expect(f.contexts[2]).toBe(resumed);
    expect(f.requests.slice(1).map((q) => q.op)).toEqual(["handoff_clear", "snapshot"]);
    // Done hands the browser back (a takeover the person still holds ends before the snapshot)
    expect(f.requests[1]).toEqual({ op: "handoff_clear", callId: "call-1", handback: true });
    expect(textOf(r)).toContain("https://example.com/");
    expect(textOf(r)).toContain("[ref=e1]");
  });

  it("cancel resumes with the cancel error", async () => {
    const f = fake();
    for (const answer of [null, { done: false }]) {
      await expect(
        f.run(
          "browser_handoff",
          { message: "m" },
          call({
            resume: { state: {}, answer, outcome: answer === null ? "expired" : "answered" },
          }),
        ),
      ).rejects.toThrow(
        new ToolError(
          "The user cancelled the handoff; ask the user how to continue, or try another approach.",
        ),
      );
    }
    expect(f.requests.map((q) => q.op)).toEqual(["handoff_clear", "handoff_clear"]);
    // a cancel leaves a takeover as it is
    for (const q of f.requests) expect(q).toEqual({ op: "handoff_clear", callId: "call-1" });
  });

  it("the cancel error ends with the tab count of the clear's reply", async () => {
    const f = fake(() => ({ ok: true, blockedHosts: [], tabs: { open: 2, max: 6 } }));
    const e = (await f
      .run(
        "browser_handoff",
        { message: "m" },
        call({ resume: { state: {}, answer: null, outcome: "expired" } }),
      )
      .catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(
      "The user cancelled the handoff; ask the user how to continue, or try another approach.\nTabs open in this conversation: 2 of 6.",
    );
  });

  it("a failed clear keeps the person's answer, unless the call was aborted", async () => {
    const boom = (req: ToolRequest): ToolReply => {
      if (req.op === "handoff_clear") throw new Error("relay dropped");
      return { ok: true, page: PAGE, blockedHosts: [], text: "tree" };
    };
    const f = fake(boom);
    const r = await f.run(
      "browser_handoff",
      { message: "m" },
      call({ resume: { state: {}, answer: { done: true }, outcome: "answered" } }),
    );
    expect(textOf(r)).toContain("tree");
    const g = fake(boom);
    await expect(
      g.run(
        "browser_handoff",
        { message: "m" },
        call({ resume: { state: {}, answer: null, outcome: "expired" } }),
      ),
    ).rejects.toThrow(/cancelled the handoff/);
    const aborted = new AbortController();
    aborted.abort();
    const h = fake(boom);
    await expect(
      h.run(
        "browser_handoff",
        { message: "m" },
        call({
          signal: aborted.signal,
          resume: { state: {}, answer: { done: true }, outcome: "answered" },
        }),
      ),
    ).rejects.toThrow("relay dropped");
  });

  it("the handoff notice and clear carry the call's conversation and root", async () => {
    const f = fake();
    const sub = { conversationId: "child", rootConversationId: "root" };
    await f.run("browser_handoff", { message: "m" }, call(sub));
    await f.run(
      "browser_handoff",
      { message: "m" },
      call({ ...sub, resume: { state: {}, answer: { done: true }, outcome: "answered" } }),
    );
    expect(f.sent.map((q) => [q.op, q.conversationId, q.rootConversationId])).toEqual([
      ["handoff_notice", "child", "root"],
      ["handoff_clear", "child", "root"],
      ["snapshot", "child", "root"],
    ]);
  });

  it("handoff refuses a non-owner", async () => {
    const f = fake();
    await expect(
      f.run("browser_handoff", { message: "m" }, call({ accountId: "x" })),
    ).rejects.toThrow(NOT_OWNER_MESSAGE);
  });
});

describe("service spec", () => {
  it("lists every file under the service directory, keyed by relative path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-svc-"));
    try {
      await mkdir(join(dir, "vendor", "pw"), { recursive: true });
      await writeFile(join(dir, "daemon.mjs"), "x");
      await writeFile(join(dir, "vendor", "pw", "index.mjs"), "y");
      const spec = await serviceSpecLoader(pathToFileURL(`${dir}/`))();
      expect(spec).toMatchObject({
        name: "browser",
        runtime: "node",
        entry: "daemon.mjs",
        args: [],
      });
      expect(Object.keys(spec.files).sort()).toEqual(["daemon.mjs", "vendor/pw/index.mjs"]);
      expect(new TextDecoder().decode(spec.files["vendor/pw/index.mjs"])).toBe("y");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a missing build fails the load and the next call retries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-svc-"));
    try {
      const load = serviceSpecLoader(pathToFileURL(`${dir}/`));
      await expect(load()).rejects.toThrow(/daemon\.mjs is missing/);
      await writeFile(join(dir, "daemon.mjs"), "x");
      await expect(load()).resolves.toMatchObject({ entry: "daemon.mjs" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("browser_dialog and dialog lines", () => {
  const CONFIRM: PendingDialogView = {
    id: "d3",
    tabId: "t1",
    kind: "confirm",
    message: "Delete\r\n  this   draft?",
  };

  it("spec: key, ask policy, required dialogId and message, keyArgs", () => {
    const f = fake();
    const spec = f.tools.get("browser_dialog")?.spec as ToolSpec;
    expect(spec.defaultPolicy).toBe("ask");
    expect(spec.keyArgs).toEqual(["action", "message", "text"]);
    expect((spec.inputSchema as { required: string[] }).required).toEqual([
      "dialogId",
      "message",
      "action",
    ]);
    expect(validateToolSpec(spec)).toEqual([]);
  });

  it("accept maps to op dialog with dialogId, message and text", async () => {
    const f = fake();
    await f.run("browser_dialog", {
      dialogId: "d3",
      message: "Your name?",
      action: "accept",
      text: "Bo",
    });
    expect(f.requests[0]).toEqual({
      op: "dialog",
      dialogId: "d3",
      message: "Your name?",
      action: "accept",
      text: "Bo",
    });
  });

  it("the dialog line names the id and the normalized 300-character quote", async () => {
    const long = `${"x".repeat(DIALOG_QUOTE_CHARS)}tail`;
    const f = fake(() => ({
      ok: true,
      page: PAGE,
      blockedHosts: [],
      dialog: { ...CONFIRM, message: long },
    }));
    const r = textOf(await f.run("browser_snapshot", {}));
    expect(r).toContain(
      `confirm dialog d3: ${JSON.stringify("x".repeat(DIALOG_QUOTE_CHARS))} (cut)`,
    );
    expect(r).toContain("browser_dialog (dialogId d3");
    const g = fake(() => ({ ok: true, page: PAGE, blockedHosts: [], dialog: CONFIRM }));
    expect(textOf(await g.run("browser_snapshot", {}))).toContain('d3: "Delete this draft?"');
    expect(dialogQuote(CONFIRM.message)).toBe("Delete this draft?");
  });

  it("toResult renders prompt, beforeunload and auth lines", async () => {
    const line = async (d: PendingDialogView) =>
      textOf(
        await fake(() => ({ ok: true, page: PAGE, blockedHosts: [], dialog: d })).run(
          "browser_snapshot",
          {},
        ),
      );
    expect(await line({ ...CONFIRM, kind: "prompt", defaultValue: "Ann" })).toContain(
      '(default value "Ann")',
    );
    expect(await line({ ...CONFIRM, kind: "beforeunload" })).toContain(
      "The page asks whether to leave (it may have unsaved changes)",
    );
    const auth = await line({
      id: "d4",
      tabId: "t1",
      kind: "auth",
      message: "HTTP sign-in for https://intra.example",
      origin: "https://intra.example",
      realm: "Team",
    });
    expect(auth).toContain(AUTH_SIGN_IN_TEXT);
    expect(auth).toContain('realm "Team"; page-supplied');
  });

  it("stale, mismatching or missing dialogs and an auth accept come back as the daemon's actionable text", async () => {
    for (const message of [
      "The dialog changed; call browser_snapshot to see the current one.",
      "No dialog is open on this tab; call browser_snapshot to see the page.",
      AUTH_SIGN_IN_TEXT,
    ]) {
      const f = fake(() => ({ ok: false, error: "failed", message, blockedHosts: [] }));
      await expect(
        f.run("browser_dialog", { dialogId: "d9", message: "x", action: "accept" }),
      ).rejects.toThrow(message);
    }
  });

  it("dialog_open names browser_dialog", async () => {
    const message = blockedByDialogText(CONFIRM);
    const f = fake(() => ({ ok: false, error: "dialog_open", message, blockedHosts: [] }));
    const e = await f.run("browser_click", { ref: "e1" }).catch((x: unknown) => x as Error);
    expect((e as Error).message).toContain("browser_dialog (dialogId d3");
  });
});
