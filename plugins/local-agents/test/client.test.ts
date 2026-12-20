// @vitest-environment jsdom

import { type FakeHost, renderWithFakeHost } from "@capybara-hq/plugin-client/testing";
import { act, createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentsPage } from "../src/client/page.js";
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
  wrapped.DetailPage = (p) =>
    createElement(
      "div",
      { "data-fake-design": "DetailPage" },
      String((p.header as { title: string }).title),
      p.children as ReactNode,
    );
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
      fetchedAt: "2026-12-04T10:00:00.000Z",
      plan: "Max",
      account: "me@example.com",
      windows: [
        { id: "5h", label: "5 hours", leftPercent: 60, resetsAt: "2026-12-04T15:00:00.000Z" },
        { id: "weekly", label: "Week", leftPercent: 7, resetsAt: null },
      ],
    },
  ],
};

type Call = { id: string; payload: unknown };
const calls: Call[] = [];

function mount(
  over: {
    locale?: "zh" | "en";
    usage?: UsageResult;
    devices?: DevicesResult;
    answer?: (id: string) => { toast?: string; invalidate?: string[] };
  } = {},
) {
  calls.length = 0;
  host = renderWithFakeHost(createElement(AgentsPage), {
    slot: "org.page",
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

  it("shows each device, its agents' status, and hides undetected tools", async () => {
    mount();
    await flush();
    expect(text()).toContain("Local agents");
    expect(text()).toContain("Mac");
    expect(text()).toContain("Online");
    expect(text()).toContain("Claude Code");
    expect(text()).toContain("2.1.3");
    expect(text()).toContain("Ready");
    expect(text()).toContain("Pending");
    expect(text()).not.toContain("Antigravity");
    expect(text()).not.toContain("Not found");
  });

  it("shows the pending step with its command and a copy action", async () => {
    mount();
    await flush();
    expect(text()).toContain("Run `codex login`.");
    expect(text()).toContain("codex login");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Copy")).toBe(
      true,
    );
  });

  it("shows usage expanded with percent left, resets, a warning under 10% and the account", async () => {
    mount();
    await flush();
    expect(text()).toContain("60% left");
    expect(text()).toContain("7% left");
    expect(text()).toContain("Low");
    expect(text()).toContain("Resets");
    expect(text()).toContain("Max · me@example.com");
    expect([...document.querySelectorAll("meter")].map((m) => m.value)).toEqual([60, 7]);
  });

  it("says usage is not available for an agent without a report", async () => {
    mount({ usage: { refreshing: false, usage: [] } });
    await flush();
    expect(text()).toContain("Usage not available");
  });

  it("shows an offline device with the one message", async () => {
    mount();
    await flush();
    expect(text()).toContain("Box");
    expect(text()).toContain("The device is offline; connect it to add agents or see usage.");
  });

  it("says it in zh without the Latin word for agent", async () => {
    mount({ locale: "zh" });
    await flush();
    expect(text()).toContain("本地智能体");
    expect(text()).toContain("剩余 60%");
    expect(text()).not.toContain("未找到");
    expect(text()).not.toMatch(/\bagents?\b/i);
    expect(text()).not.toContain("企业");
    await click(button("默认选项"));
    expect(text()).toContain("仅用于这台设备上新建的会话。");
  });
});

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
    await click(button("Defaults"));
    expect(document.querySelector('[aria-label="Effort"]')).toBeNull();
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
    await click(button("Remove"));
    expect(calls[0]).toEqual({ id: "remove", payload: { deviceId: "dev-mac", kind: "claude" } });
  });

  it("refreshes one device's usage and all of it", async () => {
    mount();
    await flush();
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
    await click(button("Defaults"));
    expect(text()).toContain("Applies to new conversations on this device only.");
    expect(text()).toContain("Bypass permissions (yolo)");
    expect(text()).toContain("Review before sending");
    await click(document.querySelector('input[value="bypassPermissions"]') as Element);
    expect(text()).not.toContain("asks no permissions");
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
    expect(text()).toContain(locale === "zh" ? "登录状态未知" : "Unknown login");
    expect(text()).toContain(locale === "zh" ? "智能体无法启动" : "agents cannot start");
    expect(text()).toContain(locale === "zh" ? "可能需要你确认" : "may need your confirmation");
    expect(text()).toContain(locale === "zh" ? "工具没有更新" : "without a tool update");
  },
);
