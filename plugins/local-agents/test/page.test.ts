import {
  DeviceAccessError,
  type JsonValue,
  type PersonalDeviceView,
  type UiOrgActionArgs,
  type UiOrgQueryArgs,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDetection, AgentKind, UsageReport } from "../daemon/protocol.js";
import { CALL_BUDGET_MS, START_BUDGET_MS } from "../src/device-link.js";
import { createPage, registerPage, START_WAIT_MS } from "../src/page.js";
import type { DevicesResult, UsageResult } from "../src/page-types.js";
import {
  BOX,
  detection,
  fakeCtx,
  MAC,
  ME,
  MemStore,
  ORG,
  OTHER,
  person,
  SPEC,
} from "./fixtures/mem.js";

const OWNER = { orgId: ORG, accountId: ME };

let store: MemStore;
let c: ReturnType<typeof fakeCtx>;
let now: number;

beforeEach(() => {
  store = new MemStore();
  now = Date.parse("2026-12-04T10:00:00Z");
  store.clock = () => now;
  c = fakeCtx();
  waitMs = undefined;
  startWaitMs = undefined;
});

let waitMs: number | undefined;
let startWaitMs: number | undefined;
const page = () =>
  createPage({
    store,
    deviceAccess: c.deviceAccess,
    spec: async () => SPEC,
    log: c.log,
    now: () => new Date(now),
    ...(waitMs !== undefined && { backgroundWaitMs: waitMs }),
    ...(startWaitMs !== undefined && { startWaitMs }),
  });

const base = (accountId = ME) => ({
  scope: "org" as const,
  orgId: ORG,
  accountId,
  role: "member" as const,
  person: person(),
});

const query = (name: string, accountId = ME) =>
  page().query({
    ...base(accountId),
    query: name,
    params: {},
    signal: new AbortController().signal,
  } as UiOrgQueryArgs);

const act = (actionId: string, payload?: unknown) =>
  page().action({ ...base(), actionId, payload } as unknown as UiOrgActionArgs);

const devices = async () => (await query("devices")) as unknown as DevicesResult;
const usage = async () => (await query("usage")) as unknown as UsageResult;

const toastText = (r: unknown) => (r as { toast?: { en: string; zh: string } }).toast;

/** The daemon answers detect with `agents` and usage with `report` for the kind asked. */
function daemon(agents: AgentDetection[], reports: Partial<Record<AgentKind, UsageReport>> = {}) {
  c.answer((body) => {
    if (body.op === "detect") return body.background === true ? { ok: true } : { ok: true, agents };
    if (body.op === "usage")
      return body.background === true
        ? { ok: true }
        : {
            ok: true,
            usage: reports[body.kind as AgentKind] ?? { unsupported: true, reason: "none" },
          };
    return { ok: true };
  });
}

const saveDetect = (agents: AgentDetection[]) => store.saveDetect(OWNER, MAC, agents, 60_000);

describe("devices", () => {
  it("lists the personal devices with each agent's status, version and options", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await store.setDefaults(OWNER, MAC, "claude", { model: "claude-big" });
    await saveDetect([
      detection("claude", {
        modes: [
          { id: "manual", label: "Ask" },
          { id: "bypassPermissions", label: "Bypass (yolo)" },
        ],
      }),
      detection("codex", { version: "0.180.0" }),
      detection("agy", { installed: false, loggedIn: null }),
    ]);
    const r = await devices();
    expect(r.devices).toHaveLength(1);
    const [mac] = r.devices;
    expect(mac).toMatchObject({ deviceId: MAC, name: "Mac", online: true });
    expect(mac?.step).toBeUndefined();
    const [claude, codex, agy] = mac?.agents ?? [];
    expect(claude).toMatchObject({
      kind: "claude",
      status: "ready",
      version: "2.0.0",
      defaults: { model: "claude-big" },
    });
    expect(claude?.modes.map((m) => [m.id, m.noPrompts])).toEqual([
      ["manual", false],
      ["bypassPermissions", true],
    ]);
    expect(codex).toMatchObject({
      kind: "codex",
      status: "not_added",
      found: true,
      version: "0.180.0",
    });
    expect(agy).toMatchObject({ kind: "agy", status: "not_added", found: false });
  });

  it("shows an added agent pending with the fix while detect says it cannot run", async () => {
    for (const k of ["claude", "codex", "agy"] as const) await store.addAgent(OWNER, MAC, k);
    await saveDetect([
      detection("claude", { loggedIn: false }),
      detection("codex", { outdated: true, version: "0.100.0", minVersion: "0.171" }),
      detection("agy", { installed: false }),
    ]);
    const [claude, codex, agy] = (await devices()).devices[0]?.agents ?? [];
    expect(claude).toMatchObject({ status: "pending", step: { command: "claude" } });
    expect(claude?.step?.text.en).toContain("Run `claude` in a terminal to log in");
    expect(codex?.status).toBe("pending");
    expect(codex?.step?.text.en).toContain("0.171");
    expect(agy?.status).toBe("pending");
  });

  it("pending shows the dialog step and turns ready once allowed", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await saveDetect([detection("claude")]);
    now += 2 * 60_000;
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    const blocked = (await devices()).devices[0];
    expect(blocked?.step?.text.en).toContain("Allow local agents in the dialog on this computer");
    expect(blocked?.step?.text.en).toContain("capybara-device prompts list");
    expect(blocked?.step?.text.zh).toContain("capybara-device prompts list");
    expect(blocked?.step?.command).toBeUndefined();
    expect(blocked?.agents[0]).toMatchObject({ status: "pending" });
    expect(blocked?.agents[0]?.step?.text.en).toContain("in the dialog");
    c.failEnsure(undefined);
    now += 31_000;
    const ok = (await devices()).devices[0];
    expect(ok?.step).toBeUndefined();
    expect(ok?.agents[0]?.status).toBe("ready");
  });

  it("never shows services enable as the step", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await saveDetect([detection("claude")]);
    (c.devices[0] as PersonalDeviceView).hostServices = "never";
    const d = (await devices()).devices[0];
    expect(d?.step?.text.en).toContain("capybara-device services enable");
    expect(d?.step?.text.zh).toContain("capybara-device services enable");
    expect(d?.step?.command).toBeUndefined();
    expect(d?.agents[0]?.status).toBe("pending");
  });

  it("shows an offline device with one message's worth of state and keeps added agents removable", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    (c.devices[0] as PersonalDeviceView).online = false;
    const d = (await devices()).devices[0];
    expect(d?.online).toBe(false);
    expect(d?.agents.map((a) => a.kind)).toEqual(["codex"]);
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("asks for a background detect when the cache is stale, with the person's handle", async () => {
    const who = person();
    await page().query({
      ...base(),
      person: who,
      query: "devices",
      params: {},
      signal: new AbortController().signal,
    } as unknown as UiOrgQueryArgs);
    expect(c.requests.map((r) => r.body)).toEqual([{ op: "detect", background: true }]);
    expect(c.requests[0]?.person).toBe(who);
    expect(c.requests[0]?.deviceId).toBe(MAC);
  });

  it("answers the first load of a device that never ran the service without waiting for its start", async () => {
    waitMs = 20;
    await store.addAgent(OWNER, MAC, "claude");
    let started: () => void = () => undefined;
    c.holdEnsure(
      new Promise<void>((r) => {
        started = r;
      }),
    );
    const r = await devices();
    // nothing known yet: checking, no step, and the page reads again soon
    expect(r.refreshing).toBe(true);
    expect(r.devices[0]?.step).toBeUndefined();
    expect(r.devices[0]?.agents[0]?.status).toBe("unknown");
    started();
  });

  it("names the right step for each refusal: consent, an old capybara-device, or its own message", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    const stepFor = async (code: string, message: string) => {
      await store.saveBlocked(OWNER, MAC, null);
      store.claims.clear();
      c.failEnsure(new DeviceAccessError(code as never, message));
      return (await devices()).devices[0]?.step;
    };
    expect((await stepFor("host_consent_missing", "allow it"))?.text.en).toContain("prompts list");
    (c.devices[0] as PersonalDeviceView).hostServices = "never";
    expect((await stepFor("host_consent_missing", "never"))?.text.en).toContain("services enable");
    for (const state of ["off", "on"] as const) {
      (c.devices[0] as PersonalDeviceView).hostServices = state;
      expect((await stepFor("host_consent_missing", state))?.text.en).toContain("prompts list");
    }
    const old = await stepFor("capability_missing", "update capybara-device");
    expect(old?.text.en).toContain("capybara-device 0.1.0-rc.57 or later on macOS");
    expect(old?.text.en).not.toContain("prompts list");
    expect((await stepFor("no_device", "The device is gone."))?.text.en).toBe(
      "The device is gone.",
    );
  });

  describe("the machine's reason for a consent refusal", () => {
    const stepWith = async (details: {
      reason: string;
      signingRequestId?: string;
      prompt?: string;
    }) => {
      await store.addAgent(OWNER, MAC, "claude");
      await store.saveBlocked(OWNER, MAC, null);
      store.claims.clear();
      c.failEnsure(
        new DeviceAccessError("host_consent_missing", "refused", {
          details: details as never,
        }),
      );
      return (await devices()).devices[0]?.step;
    };

    it("keeps a page-start signature request pending", async () => {
      await store.addAgent(OWNER, MAC, "claude");
      c.failEnsure(
        new DeviceAccessError("signature_required", "Sign", {
          details: { reason: "pending", signingRequestId: "sign" },
        }),
      );
      expect((await devices()).devices[0]?.step).toMatchObject({ signingRequestId: "sign" });
    });
    it.each(["full", "never", "unreadable", "allowed-late"])(
      "does not offer remote consent for %s",
      async (reason) => {
        expect(
          (await stepWith({ reason, signingRequestId: "id" }))?.signingRequestId,
        ).toBeUndefined();
      },
    );
    it("offers a pending signature on the device page", async () => {
      expect(await stepWith({ reason: "pending", signingRequestId: "id" })).toMatchObject({
        signingRequestId: "id",
      });
    });
    it("explains that only the owner can undo Never, whatever the device last reported", async () => {
      (c.devices[0] as PersonalDeviceView).hostServices = "on";
      const step = await stepWith({ reason: "never", signingRequestId: "id" });
      expect(step?.signingRequestId).toBeUndefined();
      expect(step?.text.en).toContain("Only the owner can change this");
      expect(step?.text.zh).toContain("只有电脑所有者可以更改");
      expect(step?.text.en).toContain("capybara-device services enable");
      expect(step?.text.zh).toContain("capybara-device services enable");
    });

    it("explains how to answer a queued question on the computer or over SSH", async () => {
      const step = await stepWith({ reason: "timeout", prompt: "0a1b2c3d" });
      expect(step?.text.en).toContain("An approval request is waiting on this computer");
      expect(step?.text.en).toContain("over SSH");
      expect(step?.text.zh).toContain("这台电脑上有一条授权请求等待处理");
      expect(step?.text.zh).toContain("通过 SSH");
      expect(step?.command).toBe("capybara-device prompts allow 0a1b2c3d");
    });

    it("keeps no question id that is not a plain token", async () => {
      for (const prompt of ["x; rm -rf ~", "abc_DEF", "0A1B2C3D"]) {
        const step = await stepWith({ reason: "timeout", prompt });
        expect(step?.text.en, prompt).toContain("approval request timed out");
        expect(step?.command, prompt).toBeUndefined();
      }
    });

    it.each([
      [
        "changed",
        "updated and needs the owner's approval again",
        "插件已更新，需要电脑所有者重新授权",
      ],
      ["timeout", "approval request timed out", "授权请求已超时"],
      ["not-now", "about 5 minutes", "大约 5 分钟后"],
      ["declined", "was declined or went unanswered", "被拒绝或无人应答"],
      ["revoked", "Approval for local agents was revoked", "本地智能体的授权已被撤销"],
      [
        "rate_limited",
        "too many approval requests on this computer. Try again later.",
        "授权请求过多。请稍后重试",
      ],
      ["pending", "An approval request is open on this computer", "这台电脑上正显示一条授权请求"],
      [
        "future_reason",
        "Allow local agents in the dialog",
        "请在这台电脑弹出的对话框中允许本地智能体",
      ],
    ])("shows the localized step for %s", async (reason, en, zh) => {
      const step = await stepWith({ reason });
      expect(step?.text.en).toContain(en);
      expect(step?.text.zh).toContain(zh);
      expect(step?.command).toBeUndefined();
    });

    it("explains how the owner can free an approval slot when the device is full", async () => {
      const step = await stepWith({ reason: "full" });
      expect(step?.text.en).toContain("reached the limit of approved host services");
      expect(step?.text.zh).toContain("已批准的主机服务已达到上限");
      for (const locale of ["en", "zh"] as const) {
        expect(step?.text[locale]).toContain("capybara-device services list");
        expect(step?.text[locale]).toContain(
          "capybara-device services revoke <extension>.<service>",
        );
      }
    });
  });

  it("lists nothing for a person with no devices", async () => {
    expect((await query("devices", OTHER)) as unknown as DevicesResult).toEqual({
      devices: [],
      refreshing: false,
    });
  });
});

describe("add", () => {
  const add = (kind: AgentKind, deviceId = MAC) => act("add", { deviceId, kind });

  it("detects first and adds an agent that can run", async () => {
    daemon([detection("claude")]);
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.requests[0]?.body).toEqual({ op: "detect" });
    expect(await store.addedAgents(OWNER)).toEqual([
      { deviceId: MAC, kind: "claude", defaults: {} },
    ]);
    // the detect result is kept as the device's cache
    expect((await store.deviceStates(OWNER, [MAC]))[0]?.detect?.[0]?.kind).toBe("claude");
  });

  it("refuses an agent that is not installed, with the install command", async () => {
    daemon([detection("claude", { installed: false })]);
    const r = await add("claude");
    expect(toastText(r)?.en).toContain("npm install -g @anthropic-ai/claude-code");
    expect(r).not.toHaveProperty("invalidate");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses an agent the daemon did not list at all", async () => {
    daemon([]);
    expect(toastText(await add("codex"))?.en).toContain("Codex was not found");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it.each([
    ["claude", "claude"],
    ["codex", "codex login"],
    ["agy", "agy"],
  ] as const)(
    "shows an error with the login command when %s is signed out",
    async (kind, command) => {
      daemon([detection(kind, { loggedIn: false })]);
      const result = await add(kind);
      expect(result).toHaveProperty("tone", "error");
      expect(result).not.toHaveProperty("invalidate");
      const t = toastText(result);
      expect(t?.en).toContain(`Run \`${command}\` in a terminal to log in`);
      expect(t?.zh).toContain(`\`${command}\``);
      expect(await store.addedAgents(OWNER)).toEqual([]);
    },
  );

  it("refuses an agent below the minimum version with the upgrade hint", async () => {
    daemon([detection("codex", { outdated: true, version: "0.100.0", minVersion: "0.171" })]);
    const t = toastText(await add("codex"));
    expect(t?.en).toContain("0.171");
    expect(t?.en).toContain("Upgrade");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses when the device is offline, asking it nothing", async () => {
    (c.devices[0] as PersonalDeviceView).online = false;
    expect(toastText(await add("claude"))?.en).toContain("offline");
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses an add on an old or non-macOS capybara-device with the update, not a device refusal", async () => {
    c.failEnsure(
      new DeviceAccessError(
        "capability_missing",
        "This machine's capybara-device does not support host services",
      ),
    );
    const t = toastText(await add("claude"));
    expect(t?.en).toContain("Update capybara-device");
    expect(t?.en).toContain("does not support host services");
    expect(t?.en).not.toContain("not one of your personal devices");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses a device that is not the person's", async () => {
    expect(toastText(await add("claude", BOX))?.en).toContain("not one of your personal devices");
    expect(c.requests).toEqual([]);
  });

  it("adds as pending when consent is missing, and the page shows the dialog step", async () => {
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect((await store.addedAgents(OWNER)).map((a) => a.kind)).toEqual(["claude"]);
    const d = (await devices()).devices[0];
    expect(d?.step?.text.en).toContain("in the dialog");
    expect(d?.agents[0]?.status).toBe("pending");
  });

  it("adds as pending under a never answer without asking the device", async () => {
    (c.devices[0] as PersonalDeviceView).hostServices = "never";
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.ensured).toEqual([]);
    expect((await devices()).devices[0]?.agents[0]?.status).toBe("pending");
  });

  it("asks the device when it has not reported its consent yet (hostServices null)", async () => {
    expect((c.devices[0] as PersonalDeviceView).hostServices).toBeNull();
    daemon([detection("claude")]);
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.ensured.length).toBe(1);
    expect((await devices()).devices[0]?.step).toBeUndefined();
  });

  describe("a start that waits for the owner's dialog", () => {
    let release: () => void = () => undefined;
    const hold = () =>
      c.holdEnsure(
        new Promise<void>((r) => {
          release = r;
        }),
      );
    beforeEach(() => {
      startWaitMs = 20;
      hold();
    });

    it("answers within the short wait while the ensure is still pending", async () => {
      const r = await add("claude");
      expect(toastText(r)?.en).toBe("Starting; confirm on this computer.");
      expect(toastText(r)?.zh).not.toContain("agent");
      expect((r as { invalidate?: string[] }).invalidate).toEqual(["devices", "usage"]);
      // added as pending, and the page reads again while the start is in flight
      expect((await store.addedAgents(OWNER)).map((x) => x.kind)).toEqual(["claude"]);
      expect((await devices()).refreshing).toBe(true);
      release();
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
    });

    it("saves a later refusal as blocked and stops polling", async () => {
      await add("claude");
      c.failEnsure(new DeviceAccessError("host_consent_missing", "denied"));
      release();
      await vi.waitFor(async () =>
        expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked?.code).toBe(
          "host_consent_missing",
        ),
      );
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
    });

    it("clears a stored block when the start later succeeds", async () => {
      await store.saveBlocked(OWNER, MAC, { code: "host_consent_missing", message: "old" });
      await add("claude");
      release();
      await vi.waitFor(async () =>
        expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toBeNull(),
      );
    });

    it("never uses the person handle after the action returned", async () => {
      daemon([detection("claude")]);
      await add("claude");
      const calls = () => c.ensured.length + c.requests.length;
      const before = calls();
      expect(c.ensured[0]?.person).toBeDefined();
      release();
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
      expect(calls()).toBe(before);
    });

    it("a passive read during a start does not ensure again and says it is starting", async () => {
      await add("claude");
      const ensured = c.ensured.length;
      c.requests.length = 0;
      const r = await devices();
      expect(r.refreshing).toBe(true);
      expect(r.devices[0]?.starting).toBe(true);
      expect(c.ensured.length).toBe(ensured);
      expect(c.requests).toEqual([]);
      release();
      await vi.waitFor(async () => expect((await devices()).devices[0]?.starting).toBeUndefined());
    });

    it("two concurrent starts make exactly one ensure, and only the holder releases", async () => {
      const [x, y] = await Promise.all([add("claude"), act("refreshUsage", { deviceId: MAC })]);
      expect(toastText(x)?.en).toBe("Starting; confirm on this computer.");
      expect(toastText(y)?.en).toBe("Starting; confirm on this computer.");
      expect(c.ensured.length).toBe(1);
      // the claim is still held by the first start
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([MAC]);
      release();
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
    });

    it("logs a late failure that is no refusal", async () => {
      await add("claude");
      c.failEnsure(new Error("socket hang up"));
      release();
      await vi.waitFor(() =>
        expect(
          c.logs.some((l) => l.level === "warn" && l.msg.includes("after the action ended")),
        ).toBe(true),
      );
    });

    it("answers a refresh button the same way", async () => {
      const r = await act("refreshUsage", { deviceId: MAC });
      expect(toastText(r)?.en).toBe("Starting; confirm on this computer.");
      release();
    });
  });

  it("budgets: the short wait is below the page action limit, starts get the dialog's time", () => {
    expect(START_WAIT_MS).toBeLessThan(5_000);
    expect(START_BUDGET_MS).toBeGreaterThanOrEqual(110_000);
    expect(START_BUDGET_MS).toBeLessThan(120_000);
    expect(CALL_BUDGET_MS).toBeLessThan(60_000);
  });

  it("answers a device that cannot be reached with a retry hint, not a pending add", async () => {
    c.failEnsure(new Error("socket hang up"));
    expect(toastText(await add("claude"))?.en).toContain("could not be reached");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses a malformed payload", async () => {
    expect(toastText(await act("add", { deviceId: MAC, kind: "gpt" }))?.en).toContain("Reload");
    expect(toastText(await act("add", "x"))?.en).toContain("Reload");
  });
});

describe("remove and defaults", () => {
  it("removes an added agent", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    expect(await act("remove", { deviceId: MAC, kind: "claude" })).toEqual({
      invalidate: ["devices", "usage"],
    });
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("sets defaults that detect offers, and clears one with an empty value", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await saveDetect([detection("claude")]);
    const set = await act("setDefaults", {
      deviceId: MAC,
      kind: "claude",
      model: "claude-big",
      effort: "high",
      mode: "default",
    });
    expect(set).toEqual({ invalidate: ["devices", "usage"] });
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({
      model: "claude-big",
      effort: "high",
      mode: "default",
    });
    await act("setDefaults", { deviceId: MAC, kind: "claude", model: "claude-big", effort: "" });
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({ model: "claude-big" });
  });

  it("refuses a default detect does not offer, and keeps the old ones", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await store.setDefaults(OWNER, MAC, "claude", { model: "claude-big" });
    await saveDetect([detection("claude")]);
    for (const bad of [{ model: "nope" }, { effort: "max" }, { mode: "yolo" }, { model: 3 }]) {
      const r = await act("setDefaults", { deviceId: MAC, kind: "claude", ...bad });
      expect(toastText(r)).toBeDefined();
      expect(r).not.toHaveProperty("invalidate");
    }
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({ model: "claude-big" });
  });

  it("refuses defaults for an agent that is not added", async () => {
    await saveDetect([detection("claude")]);
    expect(toastText(await act("setDefaults", { deviceId: MAC, kind: "claude" }))?.en).toContain(
      "Add this agent first",
    );
  });
});

describe("usage", () => {
  const report: UsageReport = {
    windows: [
      { id: "5h", label: "5 hours", usedPercent: 40, resetsAt: "2026-12-04T15:00:00Z" },
      { id: "weekly", label: "Week", usedPercent: 93.4, resetsAt: "2026-12-07T00:00:00Z" },
    ],
    plan: "pro",
    account: "me@example.com",
  };

  it("shows the cached windows as percent left with reset times, and asks nothing while fresh", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    const r = await usage();
    expect(r.refreshing).toBe(false);
    expect(r.usage).toEqual([
      {
        deviceId: MAC,
        kind: "codex",
        fetchedAt: new Date(now).toISOString(),
        plan: "pro",
        account: "me@example.com",
        windows: [
          { id: "5h", label: "5 hours", leftPercent: 60, resetsAt: "2026-12-04T15:00:00Z" },
          { id: "weekly", label: "Week", leftPercent: 7, resetsAt: "2026-12-07T00:00:00Z" },
        ],
      },
    ]);
    expect(c.requests).toEqual([]);
  });

  it("shows an unsupported agent with its reason", async () => {
    await store.addAgent(OWNER, MAC, "agy");
    await saveDetect([detection("agy")]);
    await store.saveUsage(OWNER, MAC, "agy", { unsupported: true, reason: "No usage here." }, null);
    expect((await usage()).usage[0]).toMatchObject({ kind: "agy", unsupported: "No usage here." });
  });

  it("refreshes in the background on a passive load only once the cache is older than 10 minutes", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    now += 9 * 60_000;
    await store.saveDetect(OWNER, MAC, [detection("codex")], 60 * 60_000);
    await usage();
    expect(c.requests).toEqual([]);
    now += 2 * 60_000;
    const r = await usage();
    expect(r.refreshing).toBe(true);
    expect(c.requests.map((x) => x.body)).toEqual([
      { op: "usage", kind: "codex", background: true },
    ]);
    // the stale value is still what is shown meanwhile
    expect(r.usage[0]?.windows?.[1]?.leftPercent).toBe(7);
  });

  it("lists no usage for an offline device", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    (c.devices[0] as PersonalDeviceView).online = false;
    expect((await usage()).usage).toEqual([]);
  });

  it("refreshUsage always refreshes, whatever the cache's age, and keeps the hint", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", { windows: [] }, null);
    daemon([detection("codex")], { codex: report });
    expect(await act("refreshUsage", { deviceId: MAC })).toEqual({
      invalidate: ["devices", "usage"],
    });
    expect(c.requests.map((x) => x.body)).toEqual(
      expect.arrayContaining([{ op: "detect" }, { op: "usage", kind: "codex" }]),
    );
    const [row] = await store.usage(OWNER, [MAC]);
    expect(row?.report).toEqual(report);
    expect(row?.hint).toEqual({ zh: "每周剩 7%", en: "7% left this week" });
    // and again right away: it refreshes again
    c.requests.length = 0;
    await act("refreshUsage", { deviceId: MAC });
    expect(c.requests.map((x) => x.body.op)).toContain("usage");
  });

  it("refreshes every online device when no device is named", async () => {
    await store.addAgent(OWNER, MAC, "codex");
    c.devices.push({
      deviceId: BOX,
      name: "Box",
      online: false,
      hostServices: null,
    });
    daemon([detection("codex")], { codex: report });
    await act("refreshUsage");
    expect(new Set(c.requests.map((x) => x.deviceId))).toEqual(new Set([MAC]));
  });

  it("refuses to refresh an offline or foreign device", async () => {
    (c.devices[0] as PersonalDeviceView).online = false;
    expect(toastText(await act("refreshUsage", { deviceId: MAC }))?.en).toContain("offline");
    expect(toastText(await act("refreshUsage", { deviceId: BOX }))?.en).toContain(
      "not one of your",
    );
    expect(c.requests).toEqual([]);
  });
});

describe("scope", () => {
  it("refuses platform scope", async () => {
    const handlers: Record<string, (a: unknown) => Promise<unknown>> = {};
    const ctx = {
      db: {},
      log: c.log,
      deviceAccess: c.deviceAccess,
      ui: {
        query: (id: string, h: (a: unknown) => Promise<unknown>) => {
          handlers[`query:${id}`] = h;
        },
        action: (id: string, h: (a: unknown) => Promise<unknown>) => {
          handlers[`action:${id}`] = h;
        },
      },
    };
    registerPage(ctx as never, store, async () => SPEC);
    const platform = { scope: "platform", role: "superAdmin", query: "devices", params: {} };
    await expect(handlers["query:agents"]?.(platform)).rejects.toThrow("org-scoped");
    await expect(handlers["action:agents"]?.({ ...platform, actionId: "add" })).rejects.toThrow(
      "org-scoped",
    );
    const answer = (await handlers["query:agents"]?.({
      ...base(),
      query: "devices",
      params: {} as JsonValue,
      signal: new AbortController().signal,
    })) as DevicesResult;
    expect(answer.devices).toHaveLength(1);
  });

  it("keeps one person's agents from another's page", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    expect((await query("usage", OTHER)) as unknown as UsageResult).toEqual({
      usage: [],
      refreshing: false,
    });
    // a remove under another account touches nothing
    await page().action({
      ...base(OTHER),
      actionId: "remove",
      payload: { deviceId: MAC, kind: "claude" },
    } as unknown as UiOrgActionArgs);
    expect(await store.addedAgents(OWNER)).toHaveLength(1);
  });
});
