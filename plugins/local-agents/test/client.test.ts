// @vitest-environment jsdom

import * as client from "@capybara-hq/plugin-client";
import { type FakeHost, renderWithFakeHost } from "@capybara-hq/plugin-client/testing";
import { act, createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsPage } from "../src/client/page.js";
import { entries, stamp } from "../src/client/state.js";
import extension from "../src/client.js";
import type { DevicesResult, UsageResult } from "../src/page-types.js";

let host: FakeHost | undefined;
afterEach(() => {
  host?.unmount();
  host = undefined;
});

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
  wrapped.Button = (p) =>
    createElement(
      "button",
      { type: "button", onClick: p.onClick as () => void, "data-fake-design": "Button" },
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

const DEVICES: DevicesResult = {
  refreshing: false,
  devices: [
    {
      deviceId: "dev-mac",
      name: "Mac",
      online: true,
      lastSeenAt: null,
      serviceVersion: null,
      agents: [
        {
          kind: "claude",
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
          status: "not_added",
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
    usage?: UsageResult;
    devices?: DevicesResult;
    answer?: (id: string) => { toast?: string; invalidate?: string[] };
  } = {},
) {
  calls.length = 0;
  params = {};
  host = renderWithFakeHost(createElement(AgentsPage), {
    slot: "org.page",
    params,
    plugin: "local-agents",
    contribution: "agents",
    locale: over.locale ?? "en",
    queries: { devices: () => over.devices ?? DEVICES, usage: () => over.usage ?? USAGE },
    onAction: async (id, input) => {
      calls.push({ id, payload: input?.payload });
      return over.answer?.(id) ?? { invalidate: ["devices", "usage"] };
    },
  });
  richer();
  host.rerender();
}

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
    expect(text()).toContain("2.1.3");
    expect(text()).toContain("Ready");
    expect(text()).toContain("Signed out");
    expect(text()).not.toContain("Antigravity");
    expect(text()).not.toContain("Not found");
  });

  it("shows the pending step with its command and a copy action", async () => {
    mount();
    await flush();
    expect(text()).toContain("Run `codex login`.");
    expect(text()).toContain("codex login");
    expect(document.querySelector("code")?.textContent).toBe("codex login");
  });
  it("keeps account data in details and displays the tightest window first", async () => {
    mount();
    await flush();
    expect(text()).not.toContain("me@example.com");
    expect(document.querySelectorAll("meter")).toHaveLength(1);
    expect(document.querySelector("meter")?.value).toBe(7);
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
    expect(document.querySelector("meter")?.value).toBe(0);
  });
  it("does not display old quota reports", async () => {
    mount({
      usage: {
        refreshing: false,
        usage: USAGE.usage.map((u) => ({ ...u, fetchedAt: new Date(0).toISOString() })),
      },
    });
    await flush();
    expect(document.querySelector("meter")).toBeNull();
  });
  it("keeps hidden cards last and never links them", async () => {
    const devices = structuredClone(DEVICES);
    const row = devices.devices[0]?.agents[0];
    if (!row) throw Error("fixture");
    row.showInPicker = false;
    mount({ devices });
    await flush();
    expect(text()).toContain("Hidden");
    expect(text().indexOf("Claude Code")).toBeGreaterThan(text().indexOf("Codex"));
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
    expect(text()).toContain("Default model unavailable");
    await openDetails();
    expect(text()).toContain("old (not listed)");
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
    await click(button("Check all devices now"));
    expect(calls.at(-1)).toEqual({ id: "refreshUsage", payload: {} });
  });
  it("uses localized copy and leaves unavailable service details out", async () => {
    mount({ locale: "zh" });
    await flush();
    expect(text()).toContain("剩余");
    expect(text()).not.toMatch(/\bagents?\b|企业|undefined|null/i);
  });
});
const openDetails = () => click(button("Details · Claude Code · Mac"));
const button = (label: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent === label);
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
  function candidates() {
    const devices = structuredClone(DEVICES);
    const mac = devices.devices[0];
    if (!mac) throw Error("Missing fixture");
    mac.agents = mac.agents
      .slice(0, 2)
      .map(({ step, ...row }) => ({ ...row, status: "not_added", found: true }));
    return devices;
  }
  it("explains unsupported installations separately from missing tools", async () => {
    const devices = candidates();
    const row = devices.devices[0]?.agents[0];
    if (!row) throw Error("Missing fixture");
    row.found = false;
    row.unavailable = "identity";
    row.step = { text: { zh: "无法确认程序身份", en: "Check the executable" } };
    mount({ devices });
    await flush();
    expect(text()).toContain("Check the executable");
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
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

  it("adds checked tools together and opens just the first settings on refresh", async () => {
    const devices = candidates();
    mount({
      devices,
      answer: () => {
        for (const row of devices.devices[0]?.agents ?? []) row.status = "ready";
        return { invalidate: ["devices", "usage"] };
      },
    });
    await flush();
    for (const box of document.querySelectorAll('input[type="checkbox"]')) await click(box);
    await click(button("Add selected"));
    expect(calls).toEqual([
      { id: "add", payload: { deviceId: "dev-mac", kinds: ["claude", "codex"] } },
    ]);
    host?.rerender();
    await flush();
    expect(
      [...document.querySelectorAll("button")].filter((b) => b.textContent === "Save"),
    ).toHaveLength(1);
    await click(document.querySelector('[role="switch"]') as Element);
    await click(button("Save"));
    expect(calls.at(-1)?.payload).toMatchObject({ kind: "claude", deviceId: "dev-mac" });
  });

  it("shows a refusal inline and keeps the selection", async () => {
    mount({ devices: candidates(), answer: () => ({ toast: "Run codex login." }) });
    await flush();
    const box = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await click(box);
    await click(button("Add selected"));
    expect(text()).toContain("Run codex login.");
    expect(box.checked).toBe(true);
  });

  it("removes an added agent", async () => {
    mount();
    await flush();
    await openDetails();
    await click(button("Remove from Capybara"));
    expect(calls).toHaveLength(0);
    await click(button("Remove"));
    expect(calls[0]).toEqual({ id: "remove", payload: { deviceId: "dev-mac", kind: "claude" } });
  });

  it("refreshes one device's usage and all of it", async () => {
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
          .map((d) => ({ ...d, starting: true, restarting: true })),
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
it("keeps the normal first start prompt", async () => {
  mount({
    devices: {
      refreshing: false,
      devices: DEVICES.devices.slice(0, 1).map((d) => ({ ...d, starting: true })),
    },
  });
  await flush();
  expect(text()).toContain("Starting; confirm on this computer.");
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
  ["missing", { found: false }, "Not found"],
  ["checking", { status: "unknown" as const }, "Checking"],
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
it("sends an unlisted model unchanged when only the effort changes", async () => {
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
  expect(calls[0]?.payload).toMatchObject({ model: "legacy", effort: "high" });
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
      devices: DEVICES.devices.slice(0, 1).map((d) => ({ ...d, serviceState: "waiting" })),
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
      devices.devices = devices.devices.map((d) => ({ ...d, serviceState: "running" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(text()).toContain(locale === "zh" ? "运行中" : "Running");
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
      expect(document.querySelector("meter")?.value).toBe(0);
      await advance(1);
      expect(text()).toContain(history);
      expect(text()).toContain("0%");
      expect(document.querySelector("meter")).toBeNull();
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
      await advance(1);
      expect(text()).toContain(pending);
      expect(text()).not.toMatch(/%|me@example/);
      detail(false);
      expect(text()).toContain(pending);
      expect(text()).not.toContain("%");
      expect(host?.queryCalls("usage")).toBe(1);
      expect(host?.queryCalls("devices")).toBe(1);
      report.fetchedAt = new Date().toISOString();
      host?.invalidate(["usage"]);
      await advance(0);
      expect(document.querySelector("meter")?.value).toBe(0);
      expect(text()).not.toContain(pending);
    },
  );
  it("rejects malformed, future, expired and out-of-range readings", () => {
    const { report, windows } = reading();
    const select = () => entries(DEVICES.devices, [report], start)[0]?.quota;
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
    expect(entries(DEVICES.devices, [report], start)[0]?.quota).toMatchObject({
      status: "current",
      rows: [{ id: row.id }],
    });
  });
  it("keeps only the pending message for a stale report even after the last reset", () => {
    const { report, windows } = reading();
    report.windows = windows.slice(0, 1);
    expect(entries(DEVICES.devices, [report], start + minutes(30) + 1)[0]?.quota).toEqual({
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
    expect(text()).toContain("0%");
    const refresh = async () => {
      host?.invalidate(["devices", "usage"]);
      await advance(0);
      expect(text()).not.toMatch(/%|raw provider error/);
      expect(document.querySelector("meter")).toBeNull();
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
    d.agents[0].status = "not_added";
    delete params.view;
    await refresh();
    expect(text()).not.toContain("Details · Claude Code · Mac");
  });
  it("keeps a failed probe neutral and retryable in Chinese", async () => {
    const { usage, report } = reading();
    report.unsupported = "raw provider error";
    mount({ usage, locale: "zh" });
    await flush();
    expect(text()).toContain("未报告额度");
    Object.assign(params, { view: "detail", deviceId: report.deviceId, kind: report.kind });
    host?.rerender();
    expect(text()).toContain("未报告额度");
    expect(text()).toContain("刷新用量");
    expect(text()).not.toMatch(/%|raw provider error/);
  });
  it.each(["usage", "devices"])("hides retained data when %s fails", async (query) => {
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
    expect(text()).not.toMatch(/%|me@example|raw provider error/);
    override = "error";
    host?.rerender();
    expect(text()).not.toMatch(/%|me@example|raw provider error/);
    if (query === "usage") expect(text()).toContain("Refresh usage");
    override = undefined;
    host?.rerender();
    expect(text()).toContain("7%");
  });
});
