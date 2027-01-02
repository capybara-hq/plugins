// @vitest-environment jsdom

import * as client from "@capybara-hq/plugin-client";
import { type FakeHost, renderWithFakeHost } from "@capybara-hq/plugin-client/testing";
import { act, createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsPage } from "../src/client/page.js";
import { entries, stamp } from "../src/client/state.js";
import extension from "../src/client.js";
import type { DevicesResult, UsageResult } from "../src/page-types.js";

const quotaRing = () => document.querySelector('button[aria-label*="%"]');
let host: FakeHost | undefined;
afterEach(() => {
  host?.unmount();
  host = undefined;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
const text = () => document.body.textContent ?? "";

type Design = Record<string, (props: Record<string, unknown>) => ReactNode>;

/** The fake host's Button is a span: make it a clickable button and show item titles and actions. */
function richer() {
  const g = (globalThis as Record<string, unknown>).__CAPYBARA_CLIENT_HOST__ as { design: Design };
  const stub = g.design;
  const wrapped: Design = { ...stub };
  wrapped.EmptyState = (p) => {
    const action = p.action as { label: string; onSelect(): void } | undefined;
    return createElement(
      "div",
      null,
      p.text as ReactNode,
      action && createElement("button", { type: "button", onClick: action.onSelect }, action.label),
    );
  };
  wrapped.Button = (p) =>
    createElement(
      "button",
      {
        type: "button",
        onClick: p.onClick as () => void,
        "aria-label": String(p["aria-label"] ?? ""),
        disabled: Boolean(p.disabled || p.loading),
        "data-fake-design": "Button",
      },
      p.children as ReactNode,
    );
  wrapped.ItemListItem = (p) =>
    createElement(
      "div",
      { "data-fake-design": "ItemListItem" },
      String(p.title),
      String(p.code ?? ""),
      p.marks as ReactNode,
      (p.meta ?? null) as ReactNode,
      p.actions as ReactNode,
      p.children as ReactNode,
    );
  wrapped.KeyValue = (p) =>
    createElement(
      "dl",
      null,
      ...(p.rows as { k: string; v: string }[]).map((r) =>
        createElement("dt", { key: r.k }, `${r.k} ${r.v}`),
      ),
    );
  wrapped.FormSection = (p) =>
    createElement(
      "section",
      null,
      p.title as ReactNode,
      p.description as ReactNode,
      p.marks as ReactNode,
      p.children as ReactNode,
    );
  const template: Design[string] = (p) => {
    const h = p.header as { title: string; actions?: { label: string; onSelect(): void }[] };
    const row = p.actionRow as
      | { primary: { label: string; disabled: boolean; onSelect(): void } }
      | undefined;
    return createElement(
      "div",
      null,
      h.title,
      h.actions?.map((a) =>
        createElement("button", { type: "button", key: a.label, onClick: a.onSelect }, a.label),
      ),
      p.children as ReactNode,
      row &&
        createElement(
          "button",
          { type: "button", disabled: row.primary.disabled, onClick: row.primary.onSelect },
          row.primary.label,
        ),
    );
  };
  wrapped.FormPage = wrapped.DetailPage = wrapped.ListPage = template;
  g.design = wrapped;
}

const INVENTORY = "2026-12-21T00:00:00.000Z";
const DEVICES: DevicesResult = {
  refreshing: false,
  devices: [
    {
      deviceId: "dev-mac",
      name: "Mac",
      online: true,
      setupState: "running",
      lastSeenAt: null,
      serviceVersion: null,
      agents: [
        {
          kind: "claude",
          checkedAt: INVENTORY,
          label: "Claude Code",
          status: "ready",
          version: "2.1.3",
          found: true,
          showInPicker: true,
          defaults: {},
          models: [],
          efforts: [],
          modes: [],
        },
        {
          kind: "codex",
          label: "Codex",
          status: "pending",
          loggedIn: false,
          found: true,
          version: "0.180.0",
          step: {
            text: { zh: "在终端运行 `codex login` 登录后再试。", en: "Run `codex login`." },
            command: "codex login",
          },
          showInPicker: true,
          defaults: {},
          models: [],
          efforts: [],
          modes: [],
        },
        {
          kind: "agy",
          label: "Antigravity",
          status: "pending",
          found: false,
          showInPicker: true,
          defaults: {},
          models: [],
          efforts: [],
          modes: [],
        },
      ],
    },
    {
      deviceId: "dev-box",
      name: "Box",
      online: false,
      setupState: "unknown",
      lastSeenAt: null,
      serviceVersion: null,
      agents: [],
    },
  ],
};

const USAGE: UsageResult = {
  refreshing: false,
  usage: [
    {
      deviceId: "dev-mac",
      kind: "claude",
      inventoryAt: INVENTORY,
      fetchedAt: new Date().toISOString(),
      plan: "Max",
      account: "me@example.com",
      windows: [
        {
          id: "5h",
          label: "5 hours",
          leftPercent: 60,
          resetsAt: new Date(Date.now() + 3600000).toISOString(),
        },
        { id: "weekly", label: "Week", leftPercent: 7, resetsAt: null },
      ],
    },
  ],
};

type Call = { id: string; payload: unknown };
const calls: Call[] = [];

let params: Record<string, string> = {};
function mount(
  over: {
    locale?: "zh" | "en";
    usage?: UsageResult | Promise<UsageResult>;
    setupStatus?: (input: unknown) => unknown;
    params?: Record<string, string>;
    sizeClass?: "compact" | "medium" | "expanded";
    devices?: DevicesResult | Promise<DevicesResult>;
    answer?: (
      id: string,
    ) => { toast?: string; invalidate?: string[] } | Promise<{ invalidate: string[] }>;
  } = {},
) {
  calls.length = 0;
  params = over.params ?? {};
  host = renderWithFakeHost(createElement(AgentsPage), {
    slot: "org.page",
    params,
    plugin: "local-agents",
    contribution: "agents",
    locale: over.locale ?? "en",
    sizeClass: over.sizeClass ?? "expanded",
    queries: {
      setupStatus: over.setupStatus ?? (() => ({ state: "unknown" })),
      devices: () => over.devices ?? DEVICES,
      usage: () => over.usage ?? USAGE,
    },
    onAction: async (id, input) => {
      calls.push({ id, payload: input?.payload });
      return over.answer?.(id) ?? { invalidate: ["devices", "usage"] };
    },
  });
  richer();
  host.rerender();
}

describe("unavailable local agent details", () => {
  it("keeps a distinct settings title while device data is loading", async () => {
    const reply = deferred<DevicesResult>();
    mount({ params: { view: "settings" }, devices: reply.promise });
    await flush();
    expect(text()).toContain("Settings");
    expect(text()).not.toContain("Local agents");
    reply.resolve(DEVICES);
    await flush();
    expect(text()).toContain("Settings");
  });

  it.each(["zh", "en"] as const)(
    "returns from a missing device without suggesting a scan in %s",
    async (locale) => {
      mount({
        locale,
        sizeClass: "compact",
        params: { view: "detail", deviceId: "gone", kind: "claude" },
      });
      await flush();
      expect(text()).toContain(locale === "zh" ? "工具详情" : "Tool details");
      expect(text()).toContain(
        locale === "zh" ? "设备列表中没有这台设备。" : "This device is not in your device list.",
      );
      expect(text()).not.toContain(locale === "zh" ? "本地智能体" : "Local agents");
      await click(button(locale === "zh" ? "返回" : "Back"));
      expect(host?.navigations.at(-1)).toEqual({
        params: { view: null, deviceId: null, kind: null },
        replace: true,
      });
      expect(calls).toEqual([]);
    },
  );

  it("does not mistake an absent tool for a pending inventory during an unrelated refresh", async () => {
    mount({
      devices: { ...DEVICES, refreshing: true },
      params: { view: "detail", deviceId: "dev-mac", kind: "agy" },
    });
    await flush();
    expect(text()).toContain("This tool is unavailable on this device.");
    expect(calls).toEqual([]);
  });

  it("distinguishes a known offline device from a missing device", async () => {
    mount({ params: { view: "detail", deviceId: "dev-box", kind: "claude" } });
    await flush();
    expect(text()).toContain("The device is offline");
    expect(calls).toEqual([]);
  });

  it("waits only for the selected device's first report", async () => {
    const mac = DEVICES.devices[0];
    if (!mac) throw Error("missing Mac");
    mount({
      params: { view: "detail", deviceId: mac.deviceId, kind: "claude" },
      devices: {
        refreshing: false,
        devices: [{ ...mac, agents: mac.agents.map((a) => ({ ...a, found: null })) }],
      },
    });
    await flush();
    expect(text()).toContain("Waiting for the device to report installed tools");
    expect(calls).toEqual([]);
  });
});

describe("the local agents page", () => {
  it("registers the agents page component", () => {
    expect(Object.keys(extension.components ?? {})).toEqual(["agents"]);
  });

  it("asks the host for the registered tools' plugin icons", async () => {
    mount();
    await flush();
    expect(document.querySelector('[data-plugin-icon="claude"]')).toBeTruthy();
    expect(document.querySelector('[data-plugin-icon="codex"]')).toBeTruthy();
  });

  it("shows each device, its agents' status, and hides undetected tools", async () => {
    mount();
    await flush();
    expect(text()).toContain("Local agents");
    expect(text()).toContain("Mac");
    expect(text()).toContain("Online");
    expect(text()).toContain("Claude Code");
    expect(text().match(/Mac/g)).toHaveLength(1);
    expect(text()).not.toContain("2.1.3");
    expect(text()).toContain("Default mode");
    expect(text()).toContain("Sign in required");
    expect(text()).not.toContain("Antigravity");
    expect(text()).not.toContain("Not found");
  });

  it("shows the pending step with its command and a copy action", async () => {
    mount();
    await flush();
    await click(button("View steps"));
    expect(text()).toContain("Run `codex login`.");
    expect(text()).toContain("codex login");
    expect(document.querySelector("code")?.textContent).toBe("codex login");
  });
  it("keeps account data in details and displays the tightest window first", async () => {
    mount();
    await flush();
    expect(text()).not.toContain("me@example.com");
    expect(quotaRing()?.getAttribute("aria-label")).toContain("Week left 7%");
    expect(text()).not.toContain("60%");
    const ring = quotaRing();
    if (!ring) throw new Error("Missing quota control");
    await click(ring);
    const tip = document.querySelector('[role="tooltip"]');
    expect(tip?.textContent).toContain("Week left 7%");
    expect(tip?.textContent).toContain("5 hours left 60%");
    expect(tip?.textContent).not.toContain("me@example.com");
    expect(document.querySelector("a")?.getAttribute("href")).toBe(
      "/?agent=target%3Alocal-agents%3Aclaude&deviceId=dev-mac",
    );
    await openDetails();
    expect(text()).toContain("me@example.com");
    expect(document.querySelectorAll("meter")).toHaveLength(2);
  });
  it("hides expired and stale readings without dropping measured zero", async () => {
    const usage = structuredClone(USAGE);
    const windows = usage.usage[0]?.windows;
    if (!windows?.[0] || !windows[1]) throw Error("fixture");
    windows[0].resetsAt = new Date(0).toISOString();
    windows[1].leftPercent = 0;
    mount({ usage });
    await flush();
    expect(quotaRing()?.getAttribute("aria-label")).toContain("0%");
  });
  it("does not display old quota reports", async () => {
    mount({
      usage: {
        refreshing: false,
        usage: USAGE.usage.map((u) => ({ ...u, fetchedAt: new Date(0).toISOString() })),
      },
    });
    await flush();
    expect(quotaRing()).toBeNull();
  });
  it("keeps hidden tools in place and permits explicit restoration", async () => {
    const devices = structuredClone(DEVICES);
    const row = devices.devices[0]?.agents[0];
    if (!row) throw Error("fixture");
    row.showInPicker = false;
    const codex = devices.devices[0]?.agents[1];
    if (!codex) throw Error("fixture");
    codex.showInPicker = false;
    mount({ devices });
    await flush();
    expect(text()).toContain("Hidden");
    expect(text().indexOf("Claude Code")).toBeGreaterThan(text().indexOf("Codex"));
    await click(button("Show"));
    expect(calls).toEqual([
      {
        id: "setShowInPicker",
        payload: { deviceId: "dev-mac", kind: "codex", showInPicker: true },
      },
    ]);
    expect(document.querySelector("a")).toBeNull();
  });
  it("keeps unlisted defaults visible only with a confirmed detection", async () => {
    const devices = structuredClone(DEVICES);
    const row = devices.devices[0]?.agents[0];
    if (!row) throw Error("fixture");
    row.defaultModelUnavailable = true;
    row.defaults.model = "old";
    mount({ devices });
    await flush();
    await openDetails();
    expect(text()).toContain("Default model unavailable");
    expect(text()).not.toContain("old (not listed)");
  });
  it("permits owner launches for unknown sign-in and untested versions", async () => {
    const devices = structuredClone(DEVICES);
    for (const a of devices.devices[0]?.agents ?? []) {
      a.status = "ready";
      a.loggedIn = null;
      delete a.step;
      if (a.kind === "agy") {
        a.found = true;
        a.versionStatus = "unverified";
      }
    }
    mount({ devices });
    await flush();
    expect(document.querySelectorAll("a")).toHaveLength(3);
    await click(button("Details · Antigravity · Mac"));
    expect(text()).toContain("Untested");
  });
  it.each(["zh", "en"] as const)(
    "shows reported metadata on the right device in %s",
    async (locale) => {
      const devices = {
        ...DEVICES,
        devices: DEVICES.devices.map((d) => ({
          ...d,
          lastSeenAt: d.online ? null : "2026-12-19T08:30:00Z",
          serviceVersion: d.online ? "0.1.0-rc.17" : null,
        })),
      };
      const seen = locale === "zh" ? "上次在线" : "Last seen";
      const version = locale === "zh" ? "服务版本" : "Service version";
      mount({ devices, locale });
      await flush();
      expect(text()).toContain(seen);
      expect(text()).not.toContain(version);
      await click(button(locale === "zh" ? "系统设置" : "Settings"));
      const rows = [...document.querySelectorAll('[data-fake-design="ItemListItem"]')];
      const mac = rows.find((el) => el.textContent?.startsWith("Mac"))?.textContent;
      const box = rows.find((el) => el.textContent?.startsWith("Box"))?.textContent;
      expect(mac).toContain(`${version} 0.1.0-rc.17`);
      expect(mac).not.toContain(seen);
      expect(box).toContain(seen);
      expect(box).not.toContain(version);
      expect(text()).not.toMatch(/undefined|null|Invalid Date/);
    },
  );
  it("hides last seen for online devices even when a timestamp is reported", async () => {
    const devices = structuredClone(DEVICES);
    const mac = devices.devices.find((d) => d.online);
    if (!mac) throw Error("missing online device");
    mac.lastSeenAt = "2026-12-19T08:30:00Z";
    mac.serviceVersion = "1.2.3";
    mount({ devices });
    await flush();
    expect(text()).not.toContain("Last seen");
    await click(button("Settings"));
    expect(text()).not.toContain("Last seen");
    expect(text()).toContain("Service version 1.2.3");
  });
  it("keeps settings limited to member links and detection", async () => {
    mount();
    await flush();
    await click(button("Settings"));
    expect(host?.navigations.at(-1)).toEqual({ params: { view: "settings" } });
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Back")).toBe(
      false,
    );
    expect(text()).not.toMatch(/Token usage|Last seen|Service version/);
    expect(document.querySelector('a[href="/account/notifications"]')).toBeTruthy();
    expect(calls).toEqual([]);
  });
  it("uses localized copy and leaves unavailable service details out", async () => {
    mount({ locale: "zh" });
    await flush();
    expect(quotaRing()?.getAttribute("aria-label")).toContain("剩余");
    expect(text()).not.toMatch(/\bagents?\b|企业|undefined|null/i);
  });
});
const openDetails = () => click(button("Details · Claude Code · Mac"));
const button = (label: string) => {
  const b = [...document.querySelectorAll("button")].find(
    (x) => x.textContent === label || x.getAttribute("aria-label") === label,
  );
  if (b === undefined) throw new Error(`no button "${label}"`);
  return b;
};
const click = async (el: Element) => {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
  const nav = host?.navigations.at(-1);
  // The fake host records navigation. Mirror the URL params supplied by the web router.
  if (nav && "params" in nav) {
    for (const [k, v] of Object.entries(nav.params))
      if (v === null) delete params[k];
      else params[k] = v;
    host?.rerender();
    await flush();
  }
};

describe("the page's actions", () => {
  it("explains unsupported installations separately from missing tools", async () => {
    const devices = structuredClone(DEVICES);
    const row = devices.devices[0]?.agents[0];
    if (!row) throw Error("Missing fixture");
    row.found = false;
    row.unavailable = "identity";
    row.status = "pending";
    row.step = { text: { zh: "无法确认程序身份", en: "Check the executable" } };
    mount({ devices });
    await flush();
    await openDetails();
    expect(text()).toContain("Check the executable");
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it("keeps settings open after a refused save and hides unreported effort", async () => {
    mount({ answer: () => ({ toast: "Please refresh" }) });
    await flush();
    await openDetails();
    expect(document.querySelector('[aria-label="Effort"]')).toBeNull();
    await click(document.querySelector('[role="switch"]') as Element);
    await click(button("Save"));
    expect(text()).toContain("Please refresh");
    expect(button("Save")).toBeTruthy();
  });

  it("directly offers detected tools and only rescans the selected device", async () => {
    mount({ answer: () => ({ toast: "Try later" }) });
    await flush();
    expect(text()).not.toMatch(/Add selected|Remove from/);
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
    await click(button("Rescan"));
    expect(calls).toEqual([{ id: "rescan", payload: { deviceId: "dev-mac" } }]);
    expect(text()).toContain("Try later");
    await openDetails();
    expect(text()).toContain("2.1.3");
    expect(text()).not.toContain("Remove from");
  });
  it("refreshes one device's usage independently of detection", async () => {
    mount();
    await flush();
    await openDetails();
    await click(button("Refresh usage"));
    expect(calls.at(-1)).toEqual({ id: "refreshUsage", payload: { deviceId: "dev-mac" } });
  });

  it("keeps policy notes separate from the mode names in defaults", async () => {
    const claude = (DEVICES.devices[0]?.agents ?? [])[0];
    if (claude === undefined) throw new Error("fixture");
    const devices: DevicesResult = {
      refreshing: false,
      devices: [
        {
          ...(DEVICES.devices[0] as DevicesResult["devices"][number]),
          agents: [
            {
              ...claude,
              showInPicker: true,
              defaults: { model: "opus" },
              models: [{ id: "opus", label: "Opus" }],
              efforts: ["low", "high"],
              modes: [
                {
                  id: "manual",
                  label: { en: "Ask before acting", zh: "操作前询问" },
                  noPrompts: false,
                  tier: "ask",
                  mayAsk: true,
                  requiresOwnerReview: false,
                },
                {
                  id: "bypassPermissions",
                  label: { en: "Bypass permissions (yolo)", zh: "跳过权限检查" },
                  noPrompts: true,
                  tier: "full",
                  mayAsk: false,
                  requiresOwnerReview: true,
                },
              ],
            },
          ],
        },
      ],
    };
    mount({ devices });
    await flush();
    await openDetails();
    expect(text()).toContain("Applies to new conversations on this device only.");
    expect(text()).toContain("Bypass permissions (yolo)");

    await click(document.querySelector('input[value="bypassPermissions"]') as Element);
    expect(text()).toContain("Review before sending");
    expect(text()).not.toContain("may need your confirmation");
    expect(text()).not.toContain("Ask before acting — asks no permissions");
    await click(button("Save"));
    expect(calls.at(-1)).toEqual({
      id: "setDefaults",
      payload: {
        deviceId: "dev-mac",
        kind: "claude",
        model: "opus",
        effort: "",
        mode: "bypassPermissions",
      },
    });
  });
});

it.each(["zh", "en"] as const)(
  "distinguishes service rotation from initial consent in %s",
  async (locale) => {
    mount({
      locale,
      devices: {
        refreshing: false,
        devices: DEVICES.devices
          .slice(0, 1)
          .map((d) => ({ ...d, setupState: "restarting", starting: true, restarting: true })),
      },
    });
    await flush();
    expect(text()).toContain(
      locale === "zh" ? "正在重启本地智能体服务…" : "Restarting the local agent service…",
    );
    expect(text()).not.toContain(
      locale === "zh" ? "请在这台电脑上确认" : "confirm on this computer",
    );
  },
);
describe("bounded service restarts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  it("ends the detail wait when the first report does not arrive", async () => {
    vi.useFakeTimers();
    const devices = structuredClone(DEVICES);
    const mac = devices.devices[0];
    if (!mac) throw Error("missing Mac");
    for (const a of mac.agents) a.found = null;
    mount({ devices, params: { view: "detail", deviceId: mac.deviceId, kind: "claude" } });
    await advance(0);
    for (let i = 0; i < 4; i++) await advance(5000);
    expect(text()).toContain("No reply yet");
    expect(host?.queryCalls("devices")).toBe(5);
    await advance(10000);
    expect(host?.queryCalls("devices")).toBe(5);
    expect(calls).toEqual([]);
  });
  it("gives each device its own wait despite usage refreshes and frequent renders", async () => {
    vi.useFakeTimers();
    const devices = structuredClone(DEVICES);
    const [mac, box] = devices.devices;
    if (!mac || !box) throw Error("fixture");
    mac.setupState = "restarting";
    mount({ devices, sizeClass: "compact", usage: { ...USAGE, refreshing: true } });
    await advance(0);
    for (let i = 0; i < 6; i++) {
      await advance(1000);
      host?.rerender();
    }
    expect(host?.queryCalls("devices")).toBe(4);
    for (let i = 0; i < 19; i++) await advance(5000);
    box.online = true;
    box.setupState = "restarting";
    host?.rerender();
    await advance(5000);
    await advance(5000);
    expect(text().match(/Restarting the local agent service/g)).toHaveLength(1);
    expect(text().match(/taking longer than usual/g)).toHaveLength(1);
    const before = host?.queryCalls("devices") ?? 0;
    await advance(5000);
    expect(host?.queryCalls("devices")).toBeGreaterThan(before);
    expect(document.querySelector('a[href="/devices/dev-mac"]')?.textContent).toBe(
      "Open device details",
    );
    expect(document.querySelector('a[href="/devices/dev-box"]')).toBeNull();
    mac.setupState = "running";
    const inventory = mac.agents;
    mac.agents = mac.agents.map((a) => ({ ...a, found: null, status: "unknown" }));
    await advance(5000);
    expect(text()).toContain("Waiting for the device to report installed tools");
    mac.agents = inventory;
    await advance(5000);
    expect(button("Details · Claude Code · Mac")).toBeTruthy();
    expect(text()).not.toContain("taking longer than usual");
    await advance(100000);
    expect(text()).not.toContain("Restarting");
    expect(document.querySelector('a[href="/devices/dev-box"]')).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("gives a newly running service four inventory checks after a long restart", async () => {
    vi.useFakeTimers();
    const devices = structuredClone(DEVICES);
    const mac = devices.devices[0];
    if (!mac) throw Error("fixture");
    mac.setupState = "restarting";
    mac.agents = mac.agents.map((a) => ({ ...a, found: null, status: "unknown" }));
    mount({ devices });
    await advance(0);
    for (let i = 0; i < 8; i++) await advance(5000);
    mac.setupState = "running";
    await advance(5000);
    expect(text()).toContain("Waiting for the device to report installed tools");
    const reads = host?.queryCalls("devices") ?? 0;
    for (let i = 0; i < 4; i++) {
      host?.rerender();
      await advance(5000);
    }
    expect(text()).toContain("No reply yet");
    for (let i = 0; i < 3; i++) {
      host?.rerender();
      await advance(5000);
    }
    expect(host?.queryCalls("devices")).toBe(reads + 4);
    expect(calls).toEqual([]);
  });

  it("offers a guarded action when setup polling exhausts without an outcome", async () => {
    vi.useFakeTimers();
    mount({
      locale: "zh",
      params: { view: "setup", deviceId: "dev-box" },
      setupStatus: () => ({ name: "Box", state: "waiting" }),
      answer: () => ({ invalidate: ["setupStatus"] }),
    });
    await advance(0);
    for (let i = 0; i < 24; i++) await advance(i < 3 ? 1500 : 5000);
    expect(text()).toContain("已请求启动，还没收到结果");
    expect(calls).toEqual([]);
    await act(async () => button("再次检测").click());
    expect(calls).toEqual([{ id: "setup", payload: { deviceId: "dev-box" } }]);
  });

  it("picks up late success during the remaining setup polls", async () => {
    vi.useFakeTimers();
    let running = false;
    mount({
      params: { view: "setup", deviceId: "dev-box" },
      setupStatus: () =>
        running
          ? { name: "Box", state: "running" }
          : { name: "Box", state: "blocked", reason: "timeout" },
    });
    await advance(0);
    expect(text()).toContain("No result yet");
    running = true;
    await advance(1500);
    expect(text()).toContain("The service is running");
    expect(calls).toEqual([]);
  });

  it("keeps approval passive after polling ends", async () => {
    vi.useFakeTimers();
    mount({
      locale: "zh",
      params: { view: "setup", deviceId: "dev-box" },
      setupStatus: () => ({ name: "Box", state: "waiting", reason: "approval" }),
    });
    await advance(0);
    for (let i = 0; i < 24; i++) await advance(i < 3 ? 1500 : 5000);
    expect(text()).toContain("请在电脑上批准");
    expect(text()).not.toContain("再次检测");
    expect(calls).toEqual([]);
  });

  it("checks only the setup status after a prolonged restart", async () => {
    vi.useFakeTimers();
    let state = "restarting";
    mount({
      locale: "zh",
      params: { view: "setup", deviceId: "dev-mac" },
      setupStatus: () => ({ state, name: "Mac" }),
    });
    await advance(0);
    expect(text()).toContain("正在重启本地智能体服务…");
    for (let i = 0; i < 3; i++) await advance(1500);
    for (let i = 0; i < 21; i++) await advance(5000);
    await advance(500);
    expect(host?.queryCalls("setupStatus")).toBe(25);
    expect(text()).not.toContain("正在重启");
    expect(text()).toContain("本地智能体服务仍未就绪。");
    const reads = host?.queryCalls("setupStatus") ?? 0;
    await advance(900000);
    expect(host?.queryCalls("setupStatus")).toBe(reads);
    await act(async () => button("查看最新状态").click());
    expect(text()).not.toContain("正在重启");
    state = "running";
    await act(async () => button("查看最新状态").click());
    expect(host?.queryCalls("setupStatus")).toBe(reads + 2);
    expect(host?.queryCalls("devices")).toBe(0);
    expect(text()).toContain("服务正在运行");
    expect(text()).not.toContain("查看最新状态");
    expect(calls).toEqual([]);
  });
});

it("does not infer a decision from a start attempt", async () => {
  mount({
    devices: {
      refreshing: false,
      devices: DEVICES.devices
        .slice(0, 1)
        .map((d) => ({ ...d, setupState: "waiting", starting: true })),
    },
  });
  await flush();
  expect(text()).toContain("Checking service status");
  expect(text()).not.toContain("confirm on this computer");
  expect(text()).not.toContain("Restarting");
});
it.each(["zh", "en"] as const)(
  "shows localized Kimi risk, version and login notices in %s",
  async (locale) => {
    const base = DEVICES.devices[0];
    const row = base?.agents[0];
    if (!row || !base) throw Error("Missing test fixture");
    mount({
      locale,
      devices: {
        refreshing: false,
        devices: [
          {
            ...base,
            agents: [
              {
                ...row,
                kind: "kimi",
                label: "Kimi Code CLI",
                versionStatus: "newer",
                loginHint: { zh: "登录状态未知", en: "Unknown login" },
                showInPicker: true,
                defaults: { mode: "yolo" },
                modes: [
                  {
                    id: "yolo",
                    label: { zh: "自动", en: "Auto" },
                    tier: "auto",
                    mayAsk: true,
                    requiresOwnerReview: false,
                    noPrompts: false,
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    await flush();
    await click(
      button(locale === "zh" ? "查看详情 · Kimi Code CLI · Mac" : "Details · Kimi Code CLI · Mac"),
    );
    expect(text()).toContain(locale === "zh" ? "登录状态未知" : "Unknown login");
    expect(text()).toContain(locale === "zh" ? "智能体无法启动" : "agents cannot start");
    expect(text()).toContain(locale === "zh" ? "可能需要你确认" : "may need your confirmation");
    expect(text()).toContain(locale === "zh" ? "工具没有更新" : "without a tool update");
  },
);

it.each([
  ["update", { outdated: true }, "Update needed"],
  ["missing", { found: false }, "No supported tools found"],
  ["checking", { status: "unknown" as const }, "Claude Code"],
  ["offline", {}, "Offline"],
] as const)("does not offer a launch for a %s tool", async (reason, fields, label) => {
  const d = DEVICES.devices[0],
    a = d?.agents[0];
  if (!d || !a) throw Error("fixture");
  mount({
    devices: {
      refreshing: false,
      devices: [{ ...d, online: reason !== "offline", agents: [{ ...a, ...fields }] }],
    },
  });
  await flush();
  expect(text()).toContain(label);
  expect(document.querySelector("a")).toBeNull();
});
it("does not infer an invalid model from the absence of cached detection", async () => {
  const d = DEVICES.devices[0],
    a = d?.agents[0];
  if (!d || !a) throw Error("fixture");
  mount({
    devices: {
      refreshing: false,
      devices: [
        { ...d, agents: [{ ...a, found: null, status: "unknown", defaults: { model: "saved" } }] },
      ],
    },
  });
  await flush();
  await openDetails();
  expect(text()).toContain("saved");
  expect(text()).not.toMatch(/not listed|Default model unavailable/);
});
it("saves visibility alone without clearing any defaults", async () => {
  mount();
  await flush();
  await openDetails();
  await click(document.querySelector('[role="switch"]') as Element);
  await click(button("Save"));
  expect(calls).toEqual([
    {
      id: "setShowInPicker",
      payload: { deviceId: "dev-mac", kind: "claude", showInPicker: false },
    },
  ]);
});
it("never submits a model known to be unavailable", async () => {
  const d = DEVICES.devices[0],
    a = d?.agents[0];
  if (!d || !a) throw Error("fixture");
  mount({
    devices: {
      refreshing: false,
      devices: [
        {
          ...d,
          agents: [
            {
              ...a,
              efforts: ["high"],
              defaultModelUnavailable: true,
              defaults: { model: "legacy" },
            },
          ],
        },
      ],
    },
  });
  await flush();
  await openDetails();
  const field = document.querySelector('select[aria-label="Effort"]') as HTMLSelectElement;
  await act(async () => {
    field.value = "high";
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(button("Save"));
  expect(calls[0]?.payload).toMatchObject({ model: "", effort: "high" });
});

it.each([
  ["homebrew", "Homebrew"],
  ["npm", "npm"],
  ["asdf", "asdf"],
  ["official", "Official"],
  ["unknown", ""],
] as const)("renders the reported install source %s", async (installSource, label) => {
  const devices = structuredClone(DEVICES),
    row = devices.devices[0]?.agents[0];
  if (!row) throw Error("fixture");
  row.installSource = installSource;
  mount({ devices });
  await flush();
  await openDetails();
  if (label) expect(text()).toContain(`Install source ${label}`);
  else expect(text()).not.toContain("Install source");
});

it.each(["zh", "en"] as const)(
  "rechecks a pending service without claiming consent is due in %s",
  async (locale) => {
    const devices: DevicesResult = {
      refreshing: false,
      devices: DEVICES.devices.slice(0, 1).map((d) => ({ ...d, setupState: "waiting" })),
    };
    vi.useFakeTimers();
    try {
      mount({ devices, locale });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(text()).not.toContain(locale === "zh" ? "等待确认" : "Needs consent");
      expect(text()).not.toContain(locale === "zh" ? "已确认" : "Check confirmation");
      expect(text()).toContain(locale === "zh" ? "正在检查服务状态" : "Checking service status");
      expect(document.querySelector("a")).toBeNull();
      devices.devices = devices.devices.map((d) => ({ ...d, setupState: "running" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(text()).toContain(locale === "zh" ? "在线" : "Online");
      expect(document.querySelector("a")).toBeTruthy();
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("links to the affected device for file review without submitting a decision", async () => {
  mount({
    devices: {
      refreshing: false,
      devices: DEVICES.devices.slice(0, 1).map((d) => ({
        ...d,
        deviceId: "a/b",
        setupState: "blocked",
        step: { text: { zh: "审核", en: "Review" }, reviewDevice: true },
      })),
    },
  });
  await flush();
  expect(document.querySelector('a[href="/devices/a%2Fb"]')?.textContent).toContain(
    "Open device details",
  );
  expect(calls).toEqual([]);
});

it("clears an incompatible effort when changing models and hides an empty list", async () => {
  const d = DEVICES.devices[0],
    a = d?.agents[0];
  if (!d || !a) throw Error("fixture");
  const models = [
    { id: "first", label: "First", efforts: ["high"] },
    { id: "second", label: "Second", efforts: ["low"] },
    { id: "off", label: "Off", efforts: [] },
  ];
  mount({
    devices: {
      refreshing: false,
      devices: [
        {
          ...d,
          agents: [
            {
              ...a,
              models,
              efforts: ["low", "high"],
              defaults: { model: "first", effort: "high" },
            },
          ],
        },
      ],
    },
  });
  await flush();
  await openDetails();
  const effort = () => document.querySelector<HTMLSelectElement>('select[aria-label="Effort"]');
  const change = async (value: string) =>
    act(async () => {
      const field = document.querySelector('select[aria-label="Model"]') as HTMLSelectElement;
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  expect(effort()?.value).toBe("high");
  await change("second");
  expect(effort()?.value).toBe("");
  expect(effort()?.querySelector('option[value="high"]')).toBeNull();
  await change("off");
  expect(effort()).toBeNull();
  await click(button("Save"));
  expect(calls[0]?.payload).toMatchObject({ model: "off", effort: "" });
});

describe("quota freshness", () => {
  const start = Date.parse("2026-12-26T01:03:00.000Z");
  const iso = (ms: number) => new Date(start + ms).toISOString();
  const minutes = (n: number) => n * 60_000;
  function reading() {
    const usage = structuredClone(USAGE);
    const report = usage.usage[0];
    if (!report?.windows?.[0] || !report.windows[1]) throw Error("fixture");
    report.fetchedAt = iso(0);
    report.windows[0].resetsAt = iso(minutes(15));
    report.windows[1].leftPercent = 0;
    return { usage, report, windows: report.windows };
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  it.each(["zh", "en"] as const)(
    "ages in place and recovers in list and detail (%s)",
    async (locale) => {
      vi.useFakeTimers({ now: start });
      const { usage, report } = reading();
      mount({ usage, locale });
      await advance(0);
      function detail(on: boolean) {
        if (on) Object.assign(params, { view: "detail", deviceId: "dev-mac", kind: "claude" });
        else delete params.view;
        host?.rerender();
      }
      const history = `${locale === "zh" ? "上次记录" : "Last reading"} · ${stamp(iso(0), locale)}`;
      const pending = locale === "zh" ? "额度待刷新" : "Quota refresh pending";
      await advance(minutes(10));
      expect(quotaRing()?.getAttribute("aria-label")).toContain("0%");

      await advance(1);
      expect(text()).toContain(history);
      expect(text()).toContain("0%");
      expect(quotaRing()).toBeNull();
      detail(true);
      expect(text()).toContain(history);
      expect(text()).toContain("60%");
      expect(document.querySelector("meter")).toBeNull();
      await advance(minutes(5) - 1);
      expect(text()).not.toContain("60%");
      expect(text()).toContain("0%");
      await advance(minutes(15));
      expect(text()).toContain(history);
      expect(text()).toContain("0%");
      expect(document.querySelector("meter")).toBeNull();
      await advance(1);
      expect(text()).toContain(pending);
      expect(text()).not.toMatch(/%|me@example/);
      detail(false);
      expect(text()).not.toContain(pending);
      expect(text()).not.toContain("%");
      expect(host?.queryCalls("usage")).toBe(1);
      expect(host?.queryCalls("devices")).toBe(1);
      report.fetchedAt = new Date().toISOString();
      host?.invalidate(["usage"]);
      await advance(0);
      expect(quotaRing()?.getAttribute("aria-label")).toContain("0%");
      expect(text()).not.toContain(pending);
    },
  );
  it("rejects malformed, future, expired and out-of-range readings", () => {
    const { report, windows } = reading();
    const select = () =>
      entries(DEVICES.devices, [report], start).find((e) => e.a.kind === "claude")?.quota;
    for (const fetchedAt of ["bad", "0", "2026-02-30T00:00:00.000Z", iso(1)]) {
      report.fetchedAt = fetchedAt;
      expect(select()).toMatchObject({ status: "unavailable" });
    }
    report.fetchedAt = iso(0);
    const row = windows[0];
    if (!row) throw Error("fixture");
    report.windows = [
      ...[-1, 101, NaN, Infinity].map((leftPercent) => ({ ...row, leftPercent })),
      ...["bad", "2099", iso(0)].map((resetsAt) => ({ ...row, resetsAt })),
    ];
    expect(select()).toMatchObject({ status: "unavailable" });
    report.windows.push({ ...row, leftPercent: 100 });
    expect(select()).toMatchObject({ status: "current", rows: [{ leftPercent: 100 }] });
  });
  it("accepts whole-second UTC resets and rejects impossible calendar days", () => {
    const { report, windows } = reading();
    const row = windows[0];
    if (!row) throw Error("fixture");
    report.windows = [
      { ...row, resetsAt: "2026-12-27T15:00:00Z" },
      { ...row, id: "invalid", resetsAt: "2027-02-30T15:00:00Z" },
    ];
    expect(
      entries(DEVICES.devices, [report], start).find((e) => e.a.kind === "claude")?.quota,
    ).toMatchObject({
      status: "current",
      rows: [{ id: row.id }],
    });
  });
  it("keeps only the pending message for a stale report even after the last reset", () => {
    const { report, windows } = reading();
    report.windows = windows.slice(0, 1);
    expect(
      entries(DEVICES.devices, [report], start + minutes(30) + 1).find((e) => e.a.kind === "claude")
        ?.quota,
    ).toEqual({
      status: "pending",
    });
  });
  it("withdraws readings for offline, changed or removed devices and unsupported tools", async () => {
    vi.useFakeTimers({ now: start });
    const { usage, report } = reading();
    const devices = structuredClone(DEVICES);
    const d = devices.devices[0];
    if (!d?.agents[0]) throw Error("fixture");
    mount({ devices, usage });
    await advance(0);
    expect(quotaRing()?.getAttribute("aria-label")).toContain("0%");
    const refresh = async () => {
      host?.invalidate(["devices", "usage"]);
      await advance(0);
      expect(text()).not.toMatch(/%|raw provider error/);
      expect(quotaRing()).toBeNull();
    };
    d.online = false;
    await refresh();
    d.online = true;
    d.deviceId = "other";
    await refresh();
    d.deviceId = report.deviceId;
    report.unsupported = "raw provider error";
    await refresh();
    Object.assign(params, { view: "detail", deviceId: d.deviceId, kind: report.kind });
    host?.rerender();
    expect(text()).toContain("No quota reported");
    expect(text()).not.toMatch(/%|raw provider error/);
    await act(async () => {
      button("Refresh usage").click();
    });
    expect(calls.at(-1)).toEqual({ id: "refreshUsage", payload: { deviceId: d.deviceId } });
    delete report.unsupported;
    d.agents[0].found = false;
    delete params.view;
    await refresh();
    expect(text()).not.toContain("Details · Claude Code · Mac");
  });
  it("explains a known missing quota only in details", async () => {
    const usage = structuredClone(USAGE);
    const [row] = usage.usage;
    if (!row) throw Error("fixture");
    row.unsupported = "Claude Code reported no usage windows for this login.";
    mount({ usage });
    await flush();
    expect(text()).not.toMatch(/%|No quota reported/);
    await openDetails();
    expect(text()).toContain("No quota reported for this account");
    expect(text()).not.toMatch(/%|me@example/);
  });
  it("keeps a failed probe neutral and retryable in Chinese", async () => {
    const { usage, report } = reading();
    report.unsupported = "raw provider error";
    mount({ usage, locale: "zh" });
    await flush();
    expect(text()).not.toContain("未报告额度");
    Object.assign(params, { view: "detail", deviceId: report.deviceId, kind: report.kind });
    host?.rerender();
    expect(text()).toContain("未报告额度");
    expect(text()).toContain("刷新用量");
    expect(text()).not.toMatch(/%|raw provider error/);
  });
  it.each(["usage", "devices"])(
    "keeps the previous observation during a %s refresh and hides it on error",
    async (query) => {
      const original = client.usePluginQuery;
      let override: "error" | "loading" | undefined;
      vi.spyOn(client, "usePluginQuery").mockImplementation(
        <T>(...args: Parameters<typeof original>) => {
          const result = original<T>(...args);
          if (override && args[0] === query)
            return { ...result, status: override, error: "raw provider error" };
          return result;
        },
      );
      mount();
      await flush();
      await openDetails();
      expect(text()).toContain("7%");
      override = "loading";
      host?.rerender();
      expect(text()).toContain("7%");
      override = "error";
      host?.rerender();
      expect(text()).not.toMatch(/%|me@example|raw provider error/);
      if (query === "usage") expect(text()).toContain("Refresh usage");
      override = undefined;
      host?.rerender();
      expect(text()).toContain("7%");
    },
  );
});

describe("setup for a single personal device", () => {
  const single = () => {
    expect(host?.queryCalls("devices")).toBe(0);
    expect(host?.queryCalls("usage")).toBe(0);
  };
  it.each(["", "   ", undefined])("never falls through for invalid id %s", async (deviceId) => {
    mount({ params: { view: "setup", ...(deviceId !== undefined && { deviceId }) } });
    await flush();
    single();
    expect(host?.queryCalls("setupStatus")).toBe(0);
    expect(text()).toContain("Device status unavailable");
    expect(calls).toEqual([]);
  });
  it.each(["zh", "en"] as const)(
    "starts only on explicit selection and preserves device in %s",
    async (locale) => {
      const setupStatus = vi.fn(() => ({ state: "setup", name: "Tablet" }));
      mount({
        locale,
        params: { view: "setup", deviceId: "desk/1", returnUrl: "/other" },
        setupStatus,
        answer: () => ({ invalidate: ["setupStatus"] }),
      });
      await flush();
      expect(setupStatus).toHaveBeenCalledExactlyOnceWith({ deviceId: "desk/1" });
      expect(text()).toContain("Tablet");
      expect(document.querySelector("a")).toBeNull();
      expect(calls).toEqual([]);
      await click(button(locale === "zh" ? "启动并检测" : "Start and detect"));
      expect(calls).toEqual([{ id: "setup", payload: { deviceId: "desk/1" } }]);
      single();
      await click(button(locale === "zh" ? "返回列表" : "Back to list"));
      expect(host?.navigations.at(-1)).toEqual({
        params: { view: null, deviceId: null, kind: null },
        replace: true,
      });
      expect(text()).toContain("Claude Code");
    },
  );
  it.each(["zh", "en"] as const)("sends one protected retry while busy in %s", async (locale) => {
    const pending = deferred<{ invalidate: string[] }>();
    mount({
      locale,
      params: { view: "setup", deviceId: "dev-box" },
      setupStatus: () => ({ name: "Box", state: "blocked", reason: "timeout" }),
      answer: () => pending.promise,
    });
    await flush();
    expect(text()).toContain(
      locale === "zh" ? "已请求启动，还没收到结果" : "Start requested. No result yet.",
    );
    const retry = button(locale === "zh" ? "再次检测" : "Check again");
    await click(retry);
    expect(retry.disabled).toBe(true);
    await click(retry);
    expect(calls).toEqual([{ id: "setup", payload: { deviceId: "dev-box" } }]);
    pending.resolve({ invalidate: ["setupStatus"] });
    await flush();
  });

  it.each(["waiting", "restarting", "running", "blocked", "unknown"])(
    "limits the %s state to status and owner controls",
    async (state) => {
      mount({
        params: { view: "setup", deviceId: "dev-box" },
        setupStatus: () => ({ state, name: "Box" }),
      });
      await flush();
      expect(text()).not.toMatch(/Start and detect|Approve|Check confirmation/);
      if (state !== "running")
        expect(document.querySelector('a[href="/devices/dev-box"]')).toBeTruthy();
      expect(calls).toEqual([]);
      if (state === "blocked") {
        await click(button("Retry"));
        expect(calls).toEqual([{ id: "setup", payload: { deviceId: "dev-box" } }]);
      }
      single();
    },
  );
  it("ignores a late response for the previous device and refuses an unmatched one", async () => {
    const late = deferred<unknown>();
    mount({
      params: { view: "setup", deviceId: "dev-mac" },
      setupStatus: (input) =>
        (input as { deviceId: string }).deviceId === "dev-mac"
          ? late.promise
          : { state: "unknown" },
    });
    await flush();
    params.deviceId = "foreign";
    host?.rerender();
    await flush();
    late.resolve({ name: "Mac", state: "setup" });
    await flush();
    single();
    expect(text()).not.toMatch(/Mac|Start and detect/);
    expect(document.querySelector('a[href^="/devices/"]')).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("stable detection results", () => {
  it.each(["compact", "medium", "expanded"] as const)(
    "does not wait for quota, move a tool or drop chat at %s",
    async (sizeClass) => {
      const devices = structuredClone(DEVICES);
      const d = devices.devices[0];
      if (!d?.agents[0]) throw Error("fixture");
      const ready = d.agents[0];
      d.agents = (["claude", "kimi", "copilot", "codex", "qwen", "agy"] as const).map((kind) => ({
        ...ready,
        kind,
        label: kind,
      }));
      devices.devices.push({ ...d, deviceId: "other", name: "Work", agents: [ready] });
      const late = deferred<UsageResult>();
      mount({ devices, usage: late.promise, locale: "zh", sizeClass });
      await flush();
      const links = () => [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
      const before = links();
      expect(before).toEqual(
        ["codex", "claude", "agy", "copilot", "kimi", "qwen", "claude"].map(
          (kind, i) =>
            `/?agent=target%3Alocal-agents%3A${kind}&deviceId=${i === 6 ? "other" : "dev-mac"}`,
        ),
      );
      expect(text()).not.toMatch(/%|等待确认|正在启动/);
      late.resolve(USAGE);
      await flush();
      expect(links()).toEqual(before);
      expect(quotaRing()?.getAttribute("aria-label")).toContain("本周剩余 7%");
      expect(document.querySelectorAll('button[aria-label*="%"]')).toHaveLength(1);

      expect(text()).not.toContain("Week");
      expect(calls).toEqual([]);
    },
  );
  it.each([true, false])("bounds both reads while refreshing=%s", async (refreshing) => {
    vi.useFakeTimers();
    try {
      const devices = structuredClone(DEVICES);
      const first = devices.devices[0];
      if (!first) throw Error("fixture");
      if (!refreshing)
        first.agents = first.agents.map((a) => ({ ...a, found: null, status: "unknown" }));
      mount({ devices, usage: { ...USAGE, refreshing } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      for (let i = 0; i < 30; i++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000);
        });
      const expected = refreshing ? 25 : 5;
      expect(host?.queryCalls("devices")).toBe(expected);
      expect(host?.queryCalls("usage")).toBe(expected);
      expect(calls).toEqual([]);
      if (!refreshing) expect(text()).toContain("No reply yet");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("preferences across inventory changes", () => {
  it("hides with missing inventory without rewriting a saved effort", async () => {
    const devices = structuredClone(DEVICES);
    const a = devices.devices[0]?.agents[0];
    if (!a) throw Error("fixture");
    a.found = null;
    a.status = "unknown";
    a.defaults = { model: "saved", effort: "high" };
    mount({ devices });
    await flush();
    await openDetails();
    expect(button("Save").disabled).toBe(true);
    await click(document.querySelector('[role="switch"]') as Element);
    await click(button("Save"));
    expect(calls).toEqual([
      {
        id: "setShowInPicker",
        payload: { deviceId: "dev-mac", kind: "claude", showInPicker: false },
      },
    ]);
  });
  it.each(["visibility", "mode"])(
    "reconciles choices removed during a rescan before saving %s",
    async (edit) => {
      const devices = structuredClone(DEVICES);
      const a = devices.devices[0]?.agents[0];
      if (!a) throw Error("fixture");
      a.models = [{ id: "old", label: "Old", efforts: ["high"] }];
      a.defaultMode = "manual";
      a.modes = ["manual", "plan", "auto"].map((id) => ({
        id,
        tier: "ask",
        label: { en: id, zh: id },
        requiresOwnerReview: false,
        mayAsk: true,
        noPrompts: false,
      }));
      mount({ devices });
      await flush();
      await openDetails();
      for (const [label, value] of [
        ["Model", "old"],
        ["Effort", "high"],
      ]) {
        await act(async () => {
          const field = document.querySelector(
            `select[aria-label="${label}"]`,
          ) as HTMLSelectElement;
          field.value = String(value);
          field.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      await click(document.querySelector('input[value="auto"]') as Element);
      if (edit === "visibility") await click(document.querySelector('[role="switch"]') as Element);
      a.models = [];
      a.modes = a.modes.slice(0, 2);
      host?.invalidate(["devices"]);
      await flush();
      expect(document.querySelector<HTMLInputElement>('input[value="manual"]')?.checked).toBe(true);
      expect(document.querySelector('select[aria-label="Effort"]')).toBeNull();
      if (edit === "mode") await click(document.querySelector('input[value="plan"]') as Element);
      await click(button("Save"));
      const key = { deviceId: "dev-mac", kind: "claude" };
      expect(calls).toEqual(
        edit === "mode"
          ? [{ id: "setDefaults", payload: { ...key, model: "", mode: "plan", effort: "" } }]
          : [{ id: "setShowInPicker", payload: { ...key, showInPicker: false } }],
      );
    },
  );
});
it.each(["zh", "en"] as const)(
  "groups version and login caveats before chat in %s",
  async (locale) => {
    const devices = structuredClone(DEVICES);
    const d = devices.devices[0];
    const ready = d?.agents[0];
    if (!ready || !d) throw Error("fixture");
    d.agents = (["claude", "codex", "agy"] as const).map((kind) => ({
      ...ready,
      kind,
      label: kind,
      loggedIn: null,
      versionStatus: "newer",
      showInPicker: kind !== "agy",
    }));
    mount({ locale, devices });
    await flush();
    expect(text().split(locale === "zh" ? "版本未验证" : "Unverified versions")).toHaveLength(2);
    expect(text().split(locale === "zh" ? "登录待确认" : "Sign-in unknown")).toHaveLength(2);
    expect(text().split(locale === "zh" ? "codex、claude" : "codex, claude")).toHaveLength(3);
    expect(document.querySelectorAll("a")).toHaveLength(2);
  },
);
it("drops the previous account when its usage arrives after a rescan", async () => {
  const devices = structuredClone(DEVICES);
  const agent = devices.devices[0]?.agents[0];
  if (!agent) throw Error("fixture");
  const late = deferred<UsageResult>();
  const options = { devices, usage: late.promise };
  mount(options);
  await flush();
  await openDetails();
  agent.checkedAt = "2026-12-22T00:00:00.000Z";
  host?.invalidate(["devices"]);
  await flush();
  late.resolve(USAGE);
  await flush();
  expect(text()).not.toMatch(/%|me@example|Max/);
  options.usage = Promise.resolve({
    ...USAGE,
    usage: USAGE.usage.map((row) => ({
      ...row,
      inventoryAt: String(agent.checkedAt),
      account: "current@example.com",
    })),
  });
  host?.invalidate(["usage"]);
  await flush();
  expect(text()).toContain("current@example.com");
  expect(text()).toContain("7%");
  delete agent.checkedAt;
  host?.invalidate(["devices"]);
  await flush();
  expect(text()).not.toMatch(/%|current@example|Max/);
});
