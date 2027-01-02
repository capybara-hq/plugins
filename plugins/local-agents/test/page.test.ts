import {
  DeviceAccessError,
  type JsonValue,
  localAgentModePolicy,
  localAgentSpecs,
  type PersonalDeviceView,
  type UiOrgActionArgs,
  type UiOrgQueryArgs,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDetection, AgentKind, UsageReport } from "../daemon/protocol.js";
import { CALL_BUDGET_MS, START_BUDGET_MS } from "../src/device-link.js";
import { createMirror, parseDetections } from "../src/mirror.js";
import {
  createPage,
  NOT_STARTED,
  registerPage,
  START_DENIED,
  START_DIALOG_MS,
  START_WAIT_MS,
} from "../src/page.js";
import type { DevicesResult, UsageResult } from "../src/page-types.js";
import {
  BOX,
  fakeCtx,
  detection as fixtureDetection,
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
const detection = (kind: AgentKind, over: Partial<AgentDetection> = {}) =>
  fixtureDetection(kind, { checkedAt: new Date(now).toISOString(), ...over });

beforeEach(() => {
  store = new MemStore();
  now = Date.parse("2026-12-04T10:00:00Z");
  store.clock = () => now;
  c = fakeCtx();
  (c.devices[0] as PersonalDeviceView).hostServiceStarts = [outcome("running", now - 1000)];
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
  page().action({
    ...base(),
    signal: new AbortController().signal,
    actionId,
    payload,
  } as unknown as UiOrgActionArgs);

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

/** What an isolated child's call answers when its person handle ended with the action. */
const cutByActionEnd = () =>
  Object.assign(new Error("Device access was refused"), {
    name: "DeviceAccessError",
    code: "refused",
  });

const saveDetect = (agents: AgentDetection[]) => store.saveDetect(OWNER, MAC, agents, 60_000);

const outcome = (state: "running" | "denied" | "waiting", at = now) => ({
  service: "agents",
  state,
  version: null,
  at: new Date(at).toISOString(),
});
const emit = async (body: unknown) =>
  createMirror({ store, conversations: c.conversations, log: c.log })({
    ...OWNER,
    deviceId: MAC,
    seq: 1,
    body: new TextEncoder().encode(JSON.stringify(body)),
  });
const setup = () => act("setup", { deviceId: MAC });
const status = (params: unknown = { deviceId: MAC }) =>
  page().query({
    ...base(),
    query: "setupStatus",
    params,
    signal: new AbortController().signal,
  } as UiOrgQueryArgs);
describe("devices", () => {
  it("lists the personal devices with each agent's status, version and options", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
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
    expect(claude?.modes[1]?.label).toEqual({ zh: "跳过权限检查", en: "Bypass permissions" });
    expect(claude?.modes.map((m) => [m.id, m.noPrompts])).toEqual([
      ["manual", false],
      ["bypassPermissions", true],
    ]);
    expect(codex).toMatchObject({
      kind: "codex",
      status: "ready",
      found: true,
      version: "0.180.0",
    });
    expect(agy).toMatchObject({ kind: "agy", status: "pending", found: false });
  });

  it("shows a detected agent pending with the fix while detect says it cannot run", async () => {
    await saveDetect([
      detection("claude", { loggedIn: false }),
      detection("codex", { outdated: true, version: "0.100.0", minVersion: "0.171" }),
      detection("agy", { installed: false }),
    ]);
    const [claude, codex, agy] = (await devices()).devices[0]?.agents ?? [];
    expect(claude).toMatchObject({ status: "pending", step: { command: "claude" } });
    expect(claude?.step?.text.en).toContain("Run `claude` in a terminal to log in");
    expect(codex?.status).toBe("pending");
    expect(codex?.outdated).toBe(true);
    expect(codex?.step?.text.en).toContain("0.171");
    expect(agy?.status).toBe("pending");
  });

  it("pending shows the settings step and turns ready once allowed", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    await saveDetect([detection("claude")]);
    now += 2 * 60_000;
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
    await setup();
    const blocked = (await devices()).devices[0];
    expect(blocked?.step?.text.zh).toContain("审核");
    expect(blocked?.step?.reviewDevice).toBe(true);
    expect(blocked?.step?.command).toBeUndefined();
    expect(blocked?.agents[0]).toMatchObject({ status: "pending" });
    expect(blocked?.agents[0]?.step?.text.en).toContain("review");
    c.failEnsure(undefined);
    now += 31_000;
    await setup();
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [outcome("running")];
    await saveDetect([detection("claude")]);
    const ok = (await devices()).devices[0];
    expect(ok?.step).toBeUndefined();
    expect(ok?.agents[0]?.status).toBe("ready");
  });

  it("shows disabled host services as the step", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    await saveDetect([detection("claude")]);
    (c.devices[0] as PersonalDeviceView).hostServices = false;
    const d = (await devices()).devices[0];
    expect(d?.step?.text.en).toContain("enable host services");
    expect(d?.step?.text.zh).toContain("开启主机服务");
    expect(d?.step?.command).toBeUndefined();
    expect(d?.agents[0]?.status).toBe("pending");
  });

  it("shows an offline device with one message's worth of state and keeps saved preferences visible", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    (c.devices[0] as PersonalDeviceView).online = false;
    const d = (await devices()).devices[0];
    expect(d?.online).toBe(false);
    expect(d?.agents.map((a) => a.kind)).toEqual(["codex"]);
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("waits for startup inventory without probing, then rescans only the requested device", async () => {
    c.devices.push({ ...(c.devices[0] as PersonalDeviceView), deviceId: BOX });
    expect((await devices()).devices[0]?.agents[0]?.found).toBeNull();
    await usage();
    await act("refreshUsage", {});
    expect(c.requests).toEqual([]);
    daemon([detection("claude")]);
    expect(await act("rescan", { deviceId: MAC })).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.requests.map((r) => [r.deviceId, r.body])).toEqual([
      [MAC, { op: "detect", background: true }],
    ]);
    expect(c.ensured).toEqual([]);
    expect(c.requestOpts[0]?.ifRunning).toBe(true);
    expect((await devices()).refreshing).toBe(true);
    await emit({ detect: [detection("claude")] });
    expect((await devices()).refreshing).toBe(false);
    expect((await devices()).devices[0]?.agents[0]?.status).toBe("ready");
    expect(store.added).toEqual([]);
  });

  it.each([
    "offline",
    "disabled",
    "waiting",
    "denied",
    "ambiguous",
    "missing",
    "blocked",
    "rotating",
    "starting",
  ])("never rescans a %s device", async (state) => {
    const d = c.devices[0] as PersonalDeviceView;
    if (state === "offline") d.online = false;
    if (state === "disabled") d.hostServices = false;
    if (state === "waiting" || state === "denied") d.hostServiceStarts = [outcome(state)];
    if (state === "missing") d.hostServiceStarts = [];
    if (state === "ambiguous") d.hostServiceStarts.push(outcome("denied"));
    if (state === "blocked") await store.saveBlocked(OWNER, MAC, NOT_STARTED);
    if (state === "rotating") d.restartingHostServices = ["agents"];
    if (state === "starting") await store.claimRefresh(OWNER, MAC, "starting", 120000);
    await act("rescan", { deviceId: MAC });
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
  });

  it.each(["rescan", "refreshUsage"])(
    "bounds a slow %s acknowledgement and shares pending work",
    async (action) => {
      await saveDetect([detection("claude")]);
      waitMs = 10;
      let release!: () => void;
      const hold = new Promise<void>((r) => {
        release = r;
      });
      c.answer(async () => {
        await hold;
        return { ok: true };
      });
      const work = act(action, { deviceId: MAC });
      await vi.waitFor(() => expect(c.requests).toHaveLength(1));
      try {
        expect(c.requests[0]?.body.background).toBe(true);
        expect(c.requestOpts[0]?.timeoutMs).toBeLessThan(5000);
        expect(await work).toMatchObject({ invalidate: ["devices", "usage"] });
        await act(action, { deviceId: MAC });
        expect(c.requests).toHaveLength(1);
        expect((await devices()).devices[0]?.agents[0]?.status).toBe("ready");
        expect((await (action === "rescan" ? devices() : usage())).refreshing).toBe(true);
      } finally {
        release();
        await work;
      }
    },
  );

  it.each(["late", "bad", "newer"])("rejects a %s rescan event", async (change) => {
    await saveDetect([detection("claude", { loggedIn: false })]);
    now++;
    const old = detection("claude");
    await act("rescan", { deviceId: MAC });
    if (change === "late") now += 61000;
    if (change === "bad") delete old.checkedAt;
    if (change === "newer") {
      now++;
      await saveDetect([detection("claude", { installed: false })]);
    }
    await emit({ detect: [old] });
    expect((await store.deviceStates(OWNER, [MAC]))[0]?.detect?.[0]).toMatchObject(
      change === "newer" ? { installed: false } : { loggedIn: false },
    );
  });

  it.each([true, null])(
    "preserves the chat affordance after 60 seconds with login %s",
    async (loggedIn) => {
      const checkedAt = new Date(now).toISOString();
      await saveDetect([detection("claude", { loggedIn })]);
      now += 60001;
      const pending = await devices();
      const agent = pending.devices[0]?.agents[0];
      expect(agent).toMatchObject({ checkedAt, status: "ready" });
      if (loggedIn === null) expect(agent?.loginHint?.en).toContain("login");
      expect(
        await act("setDefaults", { deviceId: MAC, kind: "claude", mode: "manual" }),
      ).not.toHaveProperty("tone", "error");
      expect(c.requests).toEqual([]);
      await saveDetect([detection("claude", { loggedIn: false })]);
      const result = (await devices()).devices[0]?.agents[0];
      expect(result).not.toHaveProperty("rechecking");
      expect(result).toMatchObject({ loggedIn: false, status: "pending" });
    },
  );
  it("signals one follow-up when quota observes a stop after the device list returned", async () => {
    await saveDetect([detection("claude")]);
    const first = await devices();
    expect(first.refreshing).toBe(false);
    expect(first.devices[0]?.agents[0]?.status).toBe("ready");
    c.setRunning(false);
    expect(await usage()).toEqual({ usage: [], refreshing: true });
    const next = await devices();
    expect(next.devices[0]?.setupState).toBe("setup");
    expect(next.devices[0]?.agents[0]?.status).not.toBe("ready");
    expect(next.refreshing).toBe(false);
    expect(await usage()).toEqual({ usage: [], refreshing: false });
    expect(c.requests).toHaveLength(1);
    expect(c.ensured).toEqual([]);
  });
  it("supersedes a stopped observation only with a strictly newer running outcome", async () => {
    const d = c.devices[0] as PersonalDeviceView;
    const at = now;
    d.hostServiceStarts = [outcome("running", at)];
    await saveDetect([detection("claude")]);
    c.setRunning(false);
    await usage();
    c.setRunning(true);
    now += 100;
    await saveDetect([detection("claude")]);
    for (const time of [at - 1, at]) {
      d.hostServiceStarts = [outcome("running", time)];
      expect(await status()).toMatchObject({ state: "setup" });
    }
    d.hostServiceStarts = [outcome("running", now), outcome("running", at)];
    expect(await status()).toMatchObject({ state: "unknown" });
    d.hostServiceStarts = [outcome("running", now)];
    expect(await status()).toMatchObject({ state: "running" });
    expect((await devices()).devices[0]?.agents[0]?.status).toBe("ready");
    await usage();
    await act("rescan", { deviceId: MAC });
    expect(c.requests.map((r) => r.body.op)).toEqual(["usage", "usage", "detect"]);
    expect(c.ensured).toEqual([]);
  });
  it("keeps a stopped observation when an ambiguous retry sees the same running timestamp", async () => {
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [outcome("running", now)];
    c.setRunning(false);
    await act("rescan", { deviceId: MAC });
    c.failEnsure(new Error("connection lost"));
    await setup();
    expect(await status()).toMatchObject({ state: "setup" });
  });
  it.each(["passive", "manual", "rescan"])(
    "permits explicit recovery after %s observation of a stopped service",
    async (mode) => {
      await saveDetect([detection("claude")]);
      c.setRunning(false);
      if (mode === "passive") await usage();
      else
        expect(
          await act(mode === "manual" ? "refreshUsage" : "rescan", { deviceId: MAC }),
        ).toHaveProperty("tone", "error");
      expect(await status()).toEqual({ name: "Mac", state: "setup" });
      expect(c.ensured).toEqual([]);
      await setup();
      expect(c.ensured).toHaveLength(1);
      expect(await status()).toEqual({ name: "Mac", state: "running" });
    },
  );
  it.each(["retry", "late success"])(
    "preserves an observed stop after ambiguous setup failure until %s",
    async (recovery) => {
      c.setRunning(false);
      await act("rescan", { deviceId: MAC });
      c.failEnsure(new Error("transport unavailable"));
      expect(await setup()).toHaveProperty("tone", "error");
      expect(await status()).toEqual({ state: "setup", name: "Mac" });
      expect((await devices()).devices[0]?.setupState).toBe("setup");
      expect(c.ensured).toHaveLength(1);
      c.failEnsure(undefined);
      if (recovery === "retry") {
        await setup();
        expect(c.ensured).toHaveLength(2);
      } else {
        (c.devices[0] as PersonalDeviceView).hostServiceStarts = [outcome("running", now + 1)];
        expect(c.ensured).toHaveLength(1);
      }
      expect(await status()).toEqual({ state: "running", name: "Mac" });
    },
  );
  it("ignores late not_running after successful setup even with an unchanged kernel timestamp", async () => {
    await saveDetect([detection("claude")]);
    now += 60001;
    c.answer(async () => {
      await store.saveBlocked(OWNER, MAC, NOT_STARTED);
      await setup();
      throw new DeviceAccessError("not_running", "stopped");
    });
    await usage();
    expect(c.ensured).toHaveLength(1);
    expect(await status()).toEqual({ name: "Mac", state: "running" });
  });
  it("does not infer a stopped service from a transport error", async () => {
    c.answer(() => {
      throw new Error("not_running");
    });
    await act("rescan", { deviceId: MAC });
    await setup();
    expect(await status()).toEqual({ name: "Mac", state: "running" });
    expect(c.ensured).toEqual([]);
  });

  it("does no work on cold devices until explicit setup, even for a fleet refresh", async () => {
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
    expect((await devices()).devices[0]).toMatchObject({ setupState: "setup" });
    await usage();
    await act("refreshUsage", {});
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
    expect(store.claims.size).toBe(0);
  });

  it("names the right step for each refusal: consent, an old capybara-device, or its own message", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    const stepFor = async (code: string, message: string) => {
      await store.saveBlocked(OWNER, MAC, null);
      store.claims.clear();
      c.failEnsure(new DeviceAccessError(code as never, message));
      (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
      await setup();
      return (await devices()).devices[0]?.step;
    };
    expect((await stepFor("host_consent_missing", "untrusted message"))?.text.en).toContain(
      "review",
    );
    const old = await stepFor("capability_missing", "update capybara-device");
    expect(old?.text.en).toContain("capybara-device with protocol 10 support on macOS");
    expect(old?.text.en).not.toContain("prompts list");
    // each code has the plugin's own copy, never the kernel's message (an isolated kernel sends
    // one fixed text for every refusal)
    const gone = await stepFor("no_device", "Device access was refused");
    expect(gone?.text).toEqual({ zh: "找不到这台设备。", en: "The device was not found." });
    expect((await stepFor("not_personal_device", "dev-1 (Laptop)"))?.text.en).toBe(
      "This device is not one of your personal devices.",
    );
    expect((await stepFor("host_not_declared", "x"))?.text.en).toContain("does not declare");
  });

  it("respects a disabled refusal even if the device listing still says enabled", async () => {
    c.failEnsure(
      new DeviceAccessError("host_consent_missing", "off", { details: { reason: "disabled" } }),
    );
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
    await setup();
    const step = (await devices()).devices[0]?.step;
    expect(step?.text.en).toContain("enable host services");
    expect(step?.reviewDevice).toBeUndefined();
  });

  it("explains unreadable local settings without offering a remote approval", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    c.failEnsure(
      new DeviceAccessError("host_consent_missing", "refused", {
        details: { reason: "unreadable" },
      }),
    );
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
    await setup();
    expect((await devices()).devices[0]?.step?.text.en).toContain("Cannot read");
  });

  it("lists nothing for a person with no devices", async () => {
    expect((await query("devices", OTHER)) as unknown as DevicesResult).toEqual({
      devices: [],
      refreshing: false,
    });
  });
});

describe("scoped setup", () => {
  it("limits the owner action to a single device and invalidates only setupStatus", async () => {
    const mac = c.devices[0] as PersonalDeviceView;
    c.devices.push({ ...mac, deviceId: BOX });
    mac.hostServiceStarts = [];
    expect(await status()).toEqual({ name: "Mac", state: "setup" });
    expect(await setup()).toEqual({ invalidate: ["setupStatus"] });
    expect(c.ensured.map((r) => r.deviceId)).toEqual([MAC]);
    expect(c.requests).toEqual([]);
    expect(store.added).toEqual([]);
  });
  it("does not ensure a running service or override a confirmed start when probing fails", async () => {
    const mac = c.devices[0] as PersonalDeviceView;
    await setup();
    await store.claimRefresh(OWNER, MAC, "starting", 120000);
    now += START_DIALOG_MS + 1;
    mac.hostServiceStarts = [outcome("running")];
    c.answer(() => {
      throw Error("timeout");
    });
    expect((await devices()).devices[0]?.setupState).toBe("running");
    expect(c.ensured).toEqual([]);
    expect(store.claims.size).toBe(0);
  });
  it("rejects unknown, ambiguous and malformed requests without fleet fallback", async () => {
    for (const payload of [
      null,
      "x",
      [],
      {},
      { deviceId: 3 },
      { deviceId: "" },
      { deviceId: BOX },
      { deviceId: MAC, extra: true },
    ]) {
      expect(await status(payload)).toEqual({ state: "unknown" });
      expect(await act("rescan", payload)).toHaveProperty("tone", "error");
      expect(await act("setup", payload)).toHaveProperty("tone", "error");
      if (JSON.stringify(payload) !== "{}")
        expect(await act("refreshUsage", payload)).toHaveProperty("tone", "error");
    }
    c.devices.push({ ...(c.devices[0] as PersonalDeviceView) });
    expect(await status()).toEqual({ state: "unknown" });
    expect(await setup()).toHaveProperty("tone", "error");
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });
  it("settles only the selected device and preserves unrelated claims and refusals", async () => {
    const mac = c.devices[0] as PersonalDeviceView;
    c.devices.push({ ...mac, deviceId: BOX });
    const states = vi.spyOn(store, "deviceStates");
    const quotas = vi.spyOn(store, "usage");
    await store.claimRefresh(OWNER, BOX, "starting", 120000);
    expect(await status()).toEqual({ name: "Mac", state: "running" });
    await store.claimRefresh(OWNER, MAC, "starting", 120000);
    expect(await status()).toEqual({ name: "Mac", state: "waiting" });
    mac.hostServiceStarts = [outcome("waiting")];
    expect(await status()).toEqual({ name: "Mac", state: "waiting", reason: "approval" });
    now++;
    mac.hostServiceStarts = [outcome("denied")];
    expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "denied" });
    expect(await store.claimedWithin(OWNER, [MAC, BOX], "starting", 120000)).toEqual([BOX]);
    mac.hostServiceStarts = [outcome("running")];
    expect(await status()).toEqual({ name: "Mac", state: "running" });
    await store.saveBlocked(OWNER, MAC, NOT_STARTED);
    expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "timeout" });
    mac.restartingHostServices = ["agents"];
    expect(await status()).toEqual({ name: "Mac", state: "restarting" });
    mac.online = false;
    expect(await status()).toEqual({ name: "Mac", state: "unknown" });
    expect(states.mock.calls.every(([, ids]) => ids.length === 1 && ids[0] === MAC)).toBe(true);
    expect(quotas).not.toHaveBeenCalled();
    expect(store.claims.size).toBe(1);
    expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual(NOT_STARTED);
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });
  it.each([
    { online: false },
    { hostServices: null },
    { hostServices: false },
    { restartingHostServices: ["agents"] },
    { hostServiceStarts: [outcome("waiting", 0)] },
  ])("never starts an unavailable device %j", async (patch) => {
    Object.assign(c.devices[0] as PersonalDeviceView, patch);
    await setup();
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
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
      (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
      // the service runs only once the owner allowed the start
      c.setRunning(false);
      hold();
    });

    it.each([91_000, 180_000])("retries from setup alone after %i ms", async (elapsed) => {
      await setup();
      kernelSaw("waiting", now);
      now += elapsed;
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "timeout" });
      expect(c.ensured).toHaveLength(1);
      await setup();
      expect(c.ensured).toHaveLength(2);
      release();
    });

    it("holds a start through repeated clicks and a fresh approval", async () => {
      await setup();
      now += START_DIALOG_MS - 1;
      await setup();
      expect(c.ensured).toHaveLength(1);
      kernelSaw("waiting", now);
      now += 35_000;
      expect(await status()).toEqual({ name: "Mac", state: "waiting", reason: "approval" });
      expect(store.claims.size).toBe(1);
      await setup();
      expect(c.ensured).toHaveLength(1);
      release();
    });

    it("admits one retry from two tabs without an intervening read", async () => {
      await setup();
      now += START_DIALOG_MS + 1;
      await Promise.all([setup(), setup()]);
      expect(c.ensured).toHaveLength(2);
      release();
    });

    it("accepts late success after expiry but ignores an older running record", async () => {
      await setup();
      kernelSaw("running", now - 1);
      now += 180_000;
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "timeout" });
      kernelSaw("running", now);
      expect(await status()).toEqual({ name: "Mac", state: "running" });
      await setup();
      expect(c.ensured).toHaveLength(1);
      release();
    });

    it("does not attribute a previous denial to a lost retry", async () => {
      kernelSaw("denied", now - 1);
      await setup();
      now += 180_000;
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "timeout" });
      kernelSaw("denied", now);
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "denied" });
      release();
    });

    it("allows a retry after an orphaned dialog expires", async () => {
      kernelSaw("waiting", now);
      await setup();
      expect(c.ensured).toHaveLength(0);
      now += START_DIALOG_MS;
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "timeout" });
      await setup();
      expect(c.ensured).toHaveLength(1);
      release();
    });

    it("settles a lost start on the list beyond the claim guard", async () => {
      await setup();
      now += 180_000;
      expect((await devices()).devices[0]?.setupState).toBe("blocked");
      expect(store.claims.size).toBe(0);
      release();
    });

    it("retries a denial only at the owner's request", async () => {
      await setup();
      kernelSaw("denied", ++now);
      expect(await status()).toEqual({ name: "Mac", state: "blocked", reason: "denied" });
      expect(c.ensured).toHaveLength(1);
      now++;
      await setup();
      expect(c.ensured).toHaveLength(2);
      release();
    });

    it.each([{ online: false }, { hostServices: false }, { restartingHostServices: ["agents"] }])(
      "does not retry an expired start on %j",
      async (patch) => {
        await setup();
        now += 180_000;
        Object.assign(c.devices[0] as PersonalDeviceView, patch);
        await status();
        await setup();
        expect(c.ensured).toHaveLength(1);
        expect(store.claims.size).toBe(1);
        release();
      },
    );

    it("answers within the short wait while the ensure is still pending", async () => {
      const r = await setup();
      expect(toastText(r)?.en).toBe("Starting the local agents service.");
      expect(toastText(r)?.zh).not.toContain("agent");
      expect(r.invalidate).toEqual(["setupStatus"]);
      expect(store.added).toEqual([]);
      expect((await devices()).refreshing).toBe(true);
      release();
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
    });

    it("saves a later refusal as blocked and stops polling", async () => {
      await setup();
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
      await setup();
      release();
      await vi.waitFor(async () =>
        expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toBeNull(),
      );
    });

    it("never uses the person handle after the action returned", async () => {
      daemon([detection("claude")]);
      await setup();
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
      await setup();
      const ensured = c.ensured.length;
      c.requests.length = 0;
      c.requestOpts.length = 0;
      const r = await devices();
      expect(r.refreshing).toBe(true);
      expect(r.devices[0]?.starting).toBe(true);
      expect(c.ensured.length).toBe(ensured);
      c.setRunning(true);
      daemon([detection("claude")]);
      kernelSaw("waiting", now);
      await usage();
      await devices();
      await setup();
      expect(c.ensured).toHaveLength(1);
      expect(c.requests).toEqual([]);
      kernelSaw("running", now + 1);
      release();
      await vi.waitFor(async () => expect((await devices()).devices[0]?.starting).toBeUndefined());
    });

    it("two concurrent starts make exactly one ensure, and only the holder releases", async () => {
      const [x, y] = await Promise.all([setup(), setup()]);
      expect(toastText(x)?.en).toBe("Starting the local agents service.");
      expect(toastText(y)?.en).toBe("Starting the local agents service.");
      expect(c.ensured.length).toBe(1);
      // the claim is still held by the first start
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([MAC]);
      release();
      await vi.waitFor(async () =>
        expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]),
      );
    });

    it("never lets a late refusal release or overwrite a newer retry", async () => {
      await setup();
      const late = release;
      now += 1000;
      kernelSaw("denied", now);
      now += 1000;
      hold();
      await setup();
      expect(c.ensured).toHaveLength(2);
      c.failEnsure(new DeviceAccessError("host_consent_missing", "denied"));
      const done = vi.spyOn(store, "finishClaim");
      late();
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      expect(await status()).toEqual({ state: "waiting", name: "Mac" });
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
      c.failEnsure(undefined);
      release();
    });

    it("keeps waiting when the start is cut after the action answered", async () => {
      await setup();
      // an isolated person handle ends with its invocation: the plugin's call fails, the
      // kernel's start goes on
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([MAC]);
      const r = await devices();
      expect(r.devices[0]?.starting).toBe(true);
      expect(r.refreshing).toBe(true);
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
    });

    it("shows a cut start running once the owner allows it, without a reload", async () => {
      daemon([detection("claude")]);
      await setup();
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      expect((await devices()).devices[0]?.starting).toBe(true);
      // the owner allows later: the kernel's start finished, the service answers
      c.setRunning(true);
      kernelSaw("running", now + 1);
      const r = await devices();
      expect(r.devices[0]?.starting).toBeUndefined();
      expect(c.requests).toEqual([]);
      await saveDetect([detection("claude")]);
      expect((await devices()).devices[0]?.agents.find((x) => x.kind === "claude")?.status).toBe(
        "ready",
      );
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]);
    });

    it("shows a cut start not running after the dialog's limit as not started", async () => {
      await setup();
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      now += START_DIALOG_MS + 1_000;
      const ensured = c.ensured.length;
      const r = await devices();
      expect(r.devices[0]?.starting).toBeUndefined();
      const claude = r.devices[0]?.agents.find((x) => x.kind === "claude");
      expect(claude?.status).toBe("pending");
      expect(claude?.step?.text.en).toBe(
        "The service did not start. Check the device status and try again.",
      );
      expect(claude?.step?.text.zh).toBe("服务未启动，请检查设备状态后重试。");
      // a later read asks nothing of the owner: only the person asks again
      await devices();
      expect(c.ensured.length).toBe(ensured);
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual({
        ...NOT_STARTED,
        retryAt: now - START_DIALOG_MS - 1000,
      });
    });

    /** The kernel's record of this plugin's start on the device (`hostServiceStarts`). */
    const kernelSaw = (state: "waiting" | "denied" | "running", atMs: number) => {
      const mac = c.devices[0];
      if (mac === undefined) throw new Error("no device");
      mac.hostServiceStarts = [
        { service: "agents", version: null, state, at: new Date(atMs).toISOString() },
      ];
    };
    const DENIED_EN = "Denied on this computer: allow it there and try again.";

    it("shows a cut start the owner denied as denied at once, without waiting out the dialog", async () => {
      await setup();
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      kernelSaw("waiting", now);
      expect((await devices()).devices[0]?.starting).toBe(true);
      now += 5_000;
      kernelSaw("denied", now);
      const ensured = c.ensured.length;
      c.requestOpts.length = 0;
      const r = await devices();
      expect(r.devices[0]?.starting).toBeUndefined();
      const claude = r.devices[0]?.agents.find((x) => x.kind === "claude");
      expect(claude?.status).toBe("pending");
      expect(claude?.step?.text.en).toBe(DENIED_EN);
      expect(claude?.step?.text.zh).toBe("已在这台电脑上拒绝启动：请在这台电脑上允许后重试。");
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]);
      // a later read asks nothing of the owner: only the person asks again
      await devices();
      expect(c.ensured.length).toBe(ensured);
      expect(c.requestOpts.some((o) => !o.ifRunning)).toBe(false);
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual({
        ...START_DENIED,
        retryAt: now - 5000,
      });
      // observed in the kernel's record by the read
      expect(c.logs.find((l) => l.msg.includes("denied on the device"))?.fields).toMatchObject({
        code: "start_denied",
        inferred: false,
      });
    });

    it("ignores a denial recorded before this start's claim", async () => {
      kernelSaw("denied", now - 1_000);
      await setup();
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      const r = await devices();
      expect(r.devices[0]?.starting).toBe(true);
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
    });

    it("shows a denial within the action's wait as denied, not as host services off", async () => {
      await setup();
      kernelSaw("denied", now);
      c.failEnsure(new DeviceAccessError("host_consent_missing", "denied"));
      release();
      await vi.waitFor(async () =>
        expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual(START_DENIED),
      );
      const claude = (await devices()).devices[0]?.agents.find((x) => x.kind === "claude");
      expect(claude?.step?.text.en).toBe(DENIED_EN); // inferred from a reasonless refusal: the log says so
      expect(c.logs.find((l) => l.msg.includes("denied on the device"))?.fields).toMatchObject({
        code: "start_denied",
        inferred: true,
      });
    });

    it("keeps a disabled machine setting as host services off, even after a denial", async () => {
      await setup();
      kernelSaw("denied", now);
      c.failEnsure(
        new DeviceAccessError("host_consent_missing", "off", { details: { reason: "disabled" } }),
      );
      release();
      await vi.waitFor(async () =>
        expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked?.code).toBe(
          "host_consent_missing",
        ),
      );
    });

    it("a new start by the person clears denied", async () => {
      await store.saveBlocked(OWNER, MAC, START_DENIED);
      await setup();
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
      release();
    });

    it("a new start by the person clears not started", async () => {
      await store.saveBlocked(OWNER, MAC, NOT_STARTED);
      await setup();
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
      release();
    });

    it("answers a second setup attempt the same way", async () => {
      await setup();
      const r = await setup();
      expect(toastText(r)?.en).toBe("Starting the local agents service.");
      release();
    });
  });

  it("budgets: the short wait is below the page action limit, starts get the dialog's time", () => {
    expect(START_WAIT_MS).toBeLessThan(5_000);
    expect(START_BUDGET_MS).toBeGreaterThanOrEqual(110_000);
    expect(START_BUDGET_MS).toBeLessThan(120_000);
    expect(CALL_BUDGET_MS).toBeLessThan(60_000);
  });

  it("answers a device that cannot be reached with a retry hint, without changing preferences", async () => {
    (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
    c.failEnsure(new Error("socket hang up"));
    expect(toastText(await setup())?.en).toContain("could not be reached");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });
});

describe("preferences", () => {
  it("projects tools without registration and preserves a hide during simultaneous edits, detection and reset", async () => {
    await saveDetect([detection("claude"), detection("codex")]);
    const key = { deviceId: MAC, kind: "claude" };
    expect((await devices()).devices[0]?.agents[0]).toMatchObject({
      showInPicker: true,
      status: "ready",
    });
    expect(store.added).toEqual([]);
    await Promise.all([
      act("setShowInPicker", { ...key, showInPicker: false }),
      act("setDefaults", { ...key, model: "claude-big" }),
    ]);
    expect(await store.addedAgents(OWNER)).toEqual([
      { ...key, showInPicker: false, defaults: { model: "claude-big" } },
    ]);
    now++;
    await saveDetect([detection("claude")]);
    await act("setDefaults", key);
    expect((await devices()).devices[0]?.agents[0]).toMatchObject({ showInPicker: false });
    expect(await store.addedAgents(OWNER)).toEqual([{ ...key, showInPicker: false, defaults: {} }]);
    await act("setShowInPicker", { ...key, showInPicker: true });
    expect((await devices()).devices[0]?.agents[0]?.showInPicker).toBe(true);
  });
  it("refuses absent and revoked-device options even with saved preferences", async () => {
    await saveDetect([detection("claude")]);
    const key = { deviceId: MAC, kind: "claude" };
    await store.setDefaults(OWNER, MAC, "claude", {});
    expect(await act("setDefaults", { ...key, kind: "codex", model: "claude-big" })).toHaveProperty(
      "tone",
      "error",
    );
    now += 61000;
    await saveDetect([detection("claude", { loggedIn: false })]);
    expect(await act("setDefaults", { ...key, model: "claude-big" })).toHaveProperty(
      "tone",
      "error",
    );
    c.devices.length = 0;
    expect(await act("setDefaults", key)).toHaveProperty("tone", "error");
    expect(await act("setShowInPicker", { ...key, showInPicker: false })).toHaveProperty(
      "tone",
      "error",
    );
    expect(await store.addedAgents(OWNER)).toEqual([{ ...key, showInPicker: true, defaults: {} }]);
  });
  it("sets defaults that detect offers, and clears one with an empty value", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    await saveDetect([detection("claude")]);
    const set = await act("setDefaults", {
      deviceId: MAC,
      kind: "claude",
      model: "claude-big",
      effort: "high",
      mode: "manual",
    });
    expect(set).toEqual({ invalidate: ["devices", "usage"] });
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({
      model: "claude-big",
      effort: "high",
      mode: "manual",
    });
    await act("setDefaults", { deviceId: MAC, kind: "claude", model: "claude-big", effort: "" });
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({ model: "claude-big" });
  });

  it("checks saved effort against the submitted model including explicit opt-out", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    const models = [
      { id: "limited", label: "Limited", efforts: ["raw-id"] },
      { id: "off", label: "Off", efforts: [] },
    ];
    await saveDetect(parseDetections([detection("codex", { models })]) ?? []);
    const save = (model: string, effort: string) =>
      act("setDefaults", { deviceId: MAC, kind: "codex", model, effort });
    for (const id of ["limited", "off"])
      expect(await save(id, "high")).not.toHaveProperty("invalidate");
    expect(await save("limited", "raw-id")).toHaveProperty("invalidate");
    const view = async () => (await devices()).devices[0]?.agents.find((a) => a.kind === "codex");
    expect((await view())?.defaults.effort).toBe("raw-id");
    now++;
    await saveDetect([
      detection("codex", { models: [{ id: "limited", label: "Limited", efforts: [] }] }),
    ]);
    expect((await view())?.defaults).not.toHaveProperty("effort");
    expect((await store.addedAgent(OWNER, MAC, "codex"))?.defaults.effort).toBe("raw-id");
  });

  it("refuses a default detect does not offer, and keeps the old ones", async () => {
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    await store.setDefaults(OWNER, MAC, "claude", { model: "claude-big" });
    await saveDetect([detection("claude")]);
    for (const bad of [{ model: "nope" }, { effort: "max" }, { mode: "yolo" }, { model: 3 }]) {
      const r = await act("setDefaults", { deviceId: MAC, kind: "claude", ...bad });
      expect(toastText(r)).toBeDefined();
      expect(r).not.toHaveProperty("invalidate");
    }
    expect((await store.addedAgents(OWNER))[0]?.defaults).toEqual({ model: "claude-big" });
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

  it.each([
    "offline",
    "disabled",
    "unknown",
    "denied",
    "waiting",
    "blocked",
    "stopped",
    "rotation",
    "rotation race",
  ])("withholds cached reports and chat hints during %s", async (state) => {
    const mac = c.devices[0] as PersonalDeviceView;
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    now += 610000;
    if (state === "offline") mac.online = false;
    if (state === "disabled") mac.hostServices = false;
    if (state === "unknown") mac.hostServices = null;
    if (state === "waiting" || state === "denied") mac.hostServiceStarts = [outcome(state)];
    if (state === "blocked") await store.saveBlocked(OWNER, MAC, NOT_STARTED);
    if (state === "stopped") c.setRunning(false);
    if (state === "rotation") mac.restartingHostServices = ["agents"];
    if (state === "rotation race")
      c.answer(() => {
        throw new DeviceAccessError("host_service_restarting", "busy");
      });
    expect((await usage()).usage).toEqual([]);
    const agent = (await devices()).devices[0]?.agents.find((a) => a.kind === "codex");
    expect(agent).not.toHaveProperty("rechecking");
    expect(c.ensured).toEqual([]);
  });
  it.each([false, true])(
    "reports a refused quota refresh and invalidates only the previous reading (newer %s)",
    async (newer) => {
      await saveDetect([detection("codex")]);
      await store.saveUsage(OWNER, MAC, "codex", report, null);
      c.answer(async (body) => {
        if (body.op === "detect") return { ok: true, agents: [detection("codex")] };
        if (newer) await store.saveUsage(OWNER, MAC, "codex", { windows: [], plan: "new" }, null);
        return { ok: false, error: "unavailable" };
      });
      const result = await act("refreshUsage", { deviceId: MAC });
      expect(result).toMatchObject({
        tone: "error",
        invalidate: expect.arrayContaining(["usage"]),
      });
      const rows = await store.usage(OWNER, [MAC]);
      if (newer) expect(rows[0]?.report).toMatchObject({ plan: "new" });
      else expect(rows).toEqual([]);
    },
  );
  it.each([false, true])(
    "withholds a refused background quota reading without erasing newer reports (newer %s)",
    async (newer) => {
      await saveDetect([detection("codex")]);
      await store.saveUsage(OWNER, MAC, "codex", report, null);
      now += 11 * 60_000;
      c.answer(async (body) => {
        expect(body).toMatchObject({ op: "usage", kind: "codex", background: true });
        if (newer) await store.saveUsage(OWNER, MAC, "codex", { windows: [], plan: "new" }, null);
        return { ok: false, error: "unavailable" };
      });
      const result = await usage();
      expect(result.refreshing).toBe(false);
      expect(result.usage.map((r) => r.plan)).toEqual(newer ? ["new"] : []);
      const rows = await store.usage(OWNER, [MAC]);
      if (newer) expect(rows[0]?.report).toMatchObject({ plan: "new" });
      else expect(rows).toEqual([]);
    },
  );
  it("refreshes quota only for detected, visible, eligible tools without creating preferences", async () => {
    await saveDetect([
      detection("claude"),
      detection("codex"),
      detection("agy", { loggedIn: false }),
    ]);
    await store.setShowInPicker(OWNER, MAC, "claude", false);
    await store.saveUsage(OWNER, MAC, "claude", report, null);
    expect((await usage()).usage).toEqual([]);
    expect(c.requests.map((r) => r.body)).toEqual([
      { op: "usage", kind: "codex", background: true },
    ]);
    expect(c.requestOpts[0]?.ifRunning).toBe(true);
    expect(c.ensured).toEqual([]);
    expect(store.added).toHaveLength(1);
  });
  it.each(["revoked", "hidden", "signed out", "error"])(
    "withholds historical quota after a concurrent change (%s)",
    async (change) => {
      await saveDetect([detection("codex")]);
      await store.saveUsage(OWNER, MAC, "codex", report, null);
      now += 660000;
      c.answer(async () => {
        if (change === "revoked") c.devices.length = 0;
        if (change === "hidden") await store.setShowInPicker(OWNER, MAC, "codex", false);
        if (change === "signed out") await saveDetect([detection("codex", { loggedIn: false })]);
        if (change === "error") throw Error("No connection");
        return { ok: true };
      });
      expect((await usage()).usage).toEqual([]);
      expect(c.requests.map((r) => r.body.op)).toEqual(["usage"]);
    },
  );

  it("discards quota from before an account rescan and preserves concurrent or unrelated readings", async () => {
    await saveDetect([detection("codex"), detection("claude")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    await store.saveUsage(OWNER, MAC, "claude", report, null);
    await store.saveUsage(OWNER, BOX, "codex", report, null);
    now++;
    expect(await act("rescan", { deviceId: MAC })).toEqual({ invalidate: ["devices", "usage"] });
    expect(await usage()).toEqual({ usage: [], refreshing: true });
    await emit({ detect: [detection("codex"), detection("claude")] });
    const time = new Date(now).toISOString();
    await emit({
      usage: {
        kind: "claude",
        report: { windows: [], account: "new" },
        inventoryAt: time,
        startedAt: time,
      },
    });
    await emit({
      usage: {
        kind: "codex",
        report,
        inventoryAt: new Date(now - 1).toISOString(),
        startedAt: time,
      },
    });
    expect(await store.usage(OWNER, [MAC])).toMatchObject([
      { kind: "claude", report: { account: "new" } },
    ]);
    expect(await store.usage(OWNER, [BOX])).toHaveLength(1);
    expect(c.requests.map((r) => r.body.op)).toEqual(["detect"]);
  });

  it("returns a ready list without reading quota, preserving historical quota through a quota refresh", async () => {
    const at = new Date(now).toISOString();
    await saveDetect([detection("codex")]);
    const read = vi.spyOn(store, "usage");
    expect((await devices()).devices[0]?.agents[1]?.status).toBe("ready");
    expect(read).not.toHaveBeenCalled();
    expect(c.requests).toEqual([]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    now += 11 * 60_000;
    const result = await devices();
    expect(result.devices[0]?.agents[1]).toMatchObject({ checkedAt: at, status: "ready" });
    expect((await usage()).usage[0]).toMatchObject({ fetchedAt: at, kind: "codex" });
    expect(c.requests.map((r) => r.body)).toEqual([
      { op: "usage", kind: "codex", background: true },
    ]);
    expect(c.ensured).toEqual([]);
  });

  it("shows the cached windows as percent left with reset times, and asks nothing while fresh", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    const r = await usage();
    expect(r.refreshing).toBe(false);
    expect(r.usage).toEqual([
      {
        deviceId: MAC,
        kind: "codex",
        inventoryAt: new Date(now).toISOString(),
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
    await store.setShowInPicker(OWNER, MAC, "agy", true);
    await saveDetect([detection("agy")]);
    await store.saveUsage(OWNER, MAC, "agy", { unsupported: true, reason: "No usage here." }, null);
    expect((await usage()).usage[0]).toMatchObject({ kind: "agy", unsupported: "No usage here." });
  });

  it("refreshes in the background on a passive load only once the cache is older than 10 minutes", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    now += 9 * 60_000;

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
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    await store.saveUsage(OWNER, MAC, "codex", report, null);
    (c.devices[0] as PersonalDeviceView).online = false;
    expect((await usage()).usage).toEqual([]);
  });

  it("refreshUsage always refreshes, whatever the cache's age, and keeps the hint", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    await saveDetect([detection("codex")]);
    await store.saveUsage(OWNER, MAC, "codex", { windows: [] }, null);
    daemon([detection("codex")], { codex: report });
    expect(await act("refreshUsage", { deviceId: MAC })).toEqual({
      invalidate: ["devices", "usage"],
    });
    expect(c.requests.map((x) => x.body)).toEqual([
      { op: "usage", kind: "codex", background: true },
    ]);
    expect((await usage()).refreshing).toBe(true);
    const inventoryAt = new Date(now).toISOString();
    now++;
    await emit({
      usage: { kind: "codex", report, inventoryAt, startedAt: new Date(now).toISOString() },
    });
    expect((await usage()).refreshing).toBe(false);
    const [row] = await store.usage(OWNER, [MAC]);
    expect(row?.report).toEqual(report);
    expect(row?.hint).toEqual({ zh: "每周剩 7%", en: "7% left this week" });
    // and again right away: it refreshes again
    c.requests.length = 0;
    await act("refreshUsage", { deviceId: MAC });
    expect(c.requests.map((x) => x.body.op)).toContain("usage");
    expect(c.ensured).toEqual([]);
    expect(c.requestOpts.every((o) => o.ifRunning)).toBe(true);
  });

  it("refreshes every online device when no device is named", async () => {
    await store.setShowInPicker(OWNER, MAC, "codex", true);
    await saveDetect([detection("codex")]);
    c.devices.push({
      deviceId: BOX,
      name: "Box",
      online: false,
      hostServices: null,
      restartingHostServices: [],
      lastSeenAt: null,
      hostServiceStarts: [],
    });
    daemon([detection("codex")], { codex: report });
    await act("refreshUsage", {});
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
    await expect(handlers["action:agents"]?.({ ...platform, actionId: "setup" })).rejects.toThrow(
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
    await store.setShowInPicker(OWNER, MAC, "claude", true);
    expect((await query("usage", OTHER)) as unknown as UsageResult).toEqual({
      usage: [],
      refreshing: false,
    });
    // A visibility change under another account touches nothing.
    await page().action({
      ...base(OTHER),
      actionId: "setShowInPicker",
      payload: { deviceId: MAC, kind: "claude", showInPicker: false },
    } as unknown as UiOrgActionArgs);
    expect((await store.addedAgent(OWNER, MAC, "claude"))?.showInPicker).toBe(true);
  });
});

it("gives rotation priority over consent and online state, then clears it from the next device view", async () => {
  const d = c.devices[0];
  if (!d) throw Error("Missing fixture device");
  d.hostServices = false;
  d.online = false;
  d.restartingHostServices = ["agents"];
  const result = await devices();
  expect(result.refreshing).toBe(true);
  expect(result.devices[0]?.restarting).toBe(true);
  expect(result.devices[0]?.step).toBeUndefined();
  expect(c.ensured).toHaveLength(0);
  d.online = true;
  d.restartingHostServices = [];
  expect((await devices()).devices[0]?.step).toBeDefined();
});

it.each(["ensure", "request"])(
  "refreshes status when rotation races %s without replay",
  async (phase) => {
    const e = Object.assign(new Error("busy"), {
      name: "DeviceAccessError",
      code: "host_service_restarting",
    });
    if (phase === "ensure") {
      (c.devices[0] as PersonalDeviceView).hostServiceStarts = [];
      c.failEnsure(e);
    } else {
      await saveDetect([detection("codex")]);
      c.answer(() => {
        throw e;
      });
    }
    const result =
      phase === "ensure" ? await setup() : await act("refreshUsage", { deviceId: MAC });
    expect(result).toEqual({
      toast: { zh: "正在重启本地智能体服务…", en: "Restarting the local agent service…" },
      invalidate: phase === "ensure" ? ["setupStatus"] : ["devices", "usage"],
    });
    expect(c.ensured).toHaveLength(phase === "ensure" ? 1 : 0);
    expect(c.requests).toHaveLength(phase === "ensure" ? 0 : 1);
  },
);
it("projects device status and SDK policy for all six tools without translating IDs", async () => {
  const rows = localAgentSpecs().map((s) =>
    detection(s.kind, {
      versionStatus: s.kind === "kimi" ? "newer" : "unverified",
      testedUpTo: s.kind === "kimi" ? "1.9.0" : "unverified",
      loggedIn: null,
      modes: s.modes.map((m) => ({ id: m.id, label: "raw" })),
    }),
  );
  await saveDetect(parseDetections(rows) ?? []);
  const agents = (await devices()).devices[0]?.agents ?? [];
  expect(agents).toHaveLength(6);
  for (const a of agents) {
    expect(a.status).toBe("ready");
    expect(a.loginHint?.en).toContain("login");
    expect(a.versionStatus).toBe(a.kind === "kimi" ? "newer" : "unverified");
    for (const m of a.modes) {
      const { tier, mayAsk, requiresOwnerReview } = localAgentModePolicy(a.kind, "person", m.id);
      expect(m).toMatchObject({ tier, mayAsk, requiresOwnerReview });
      expect(m.label.en).not.toBe("raw");
    }
  }
});
it.each(["legacy", "identity"] as const)(
  "explains %s executables before offering installation",
  async (unavailable) => {
    await saveDetect([detection("kimi", { installed: false, unavailable })]);
    const agent = (await devices()).devices[0]?.agents.find((a) => a.kind === "kimi");
    expect(agent?.step?.command).toContain("@moonshot-ai/kimi-code");
    expect(agent?.step?.text.en).toContain(unavailable === "legacy" ? "legacy" : "identity");
  },
);

it("keeps unknown connection and daemon metadata null even when another service started", async () => {
  const mac = c.devices[0] as PersonalDeviceView;
  mac.hostServiceStarts = [
    { service: "other", version: "2.0", state: "running", at: new Date(now).toISOString() },
  ];
  const device = (await devices()).devices[0];
  expect(device).toMatchObject({ lastSeenAt: null, serviceVersion: null });
  expect(device).not.toHaveProperty("serviceState");
});

it("projects bounded detection metadata and only this service's latest start state", async () => {
  const lastSeenAt = new Date(now - 3000).toISOString();
  const mac = c.devices[0] as PersonalDeviceView;
  mac.lastSeenAt = lastSeenAt;
  mac.hostServiceStarts = [
    { service: "other", version: "other", state: "waiting", at: new Date(now).toISOString() },
    { service: "agents", version: "1.2.3", state: "running", at: new Date(now).toISOString() },
  ];
  const metadata = {
    checkedAt: new Date(now).toISOString(),
    executablePath: "/opt/homebrew/Cellar/claude/bin/claude",
    installSource: "homebrew" as const,
    testedUpTo: "unverified",
    versionStatus: "unverified" as const,
    loggedIn: null,
  };
  const parsed =
    parseDetections([
      { ...detection("claude"), ...metadata },
      {
        ...detection("codex"),
        checkedAt: "invalid",
        executablePath: "bad",
        installSource: "shell",
      },
    ]) ?? [];
  for (const key of ["checkedAt", "executablePath", "installSource"])
    expect(parsed[1]).not.toHaveProperty(key);
  await saveDetect(parsed.slice(0, 1));
  const device = (await devices()).devices[0];
  expect(device).toMatchObject({ lastSeenAt, serviceState: "running", serviceVersion: "1.2.3" });
  expect(device?.agents[0]).toMatchObject({
    ...metadata,
    minVersion: detection("claude").minVersion,
  });
  for (const key of ["checkedAt", "executablePath", "installSource"])
    expect(device?.agents[1]).not.toHaveProperty(key);
});
it("saves picker visibility independently from defaults and rejects invalid and unowned updates", async () => {
  const row = { deviceId: MAC, kind: "claude" as const };
  const set = (showInPicker: unknown) => act("setShowInPicker", { ...row, showInPicker });
  await store.setShowInPicker({ ...OWNER, accountId: OTHER }, MAC, "claude", true);
  expect(toastText(await set(false))).toBeDefined();
  await store.setShowInPicker(OWNER, MAC, "claude", true);
  await store.setDefaults(OWNER, MAC, "claude", { model: "claude-big" });
  const view = async () => (await devices()).devices[0]?.agents[0];
  expect((await view())?.showInPicker).toBe(true);
  expect(toastText(await set("false"))).toBeDefined();
  expect(await set(false)).toMatchObject({ invalidate: expect.arrayContaining(["devices"]) });
  expect(await view()).toMatchObject({ showInPicker: false, defaults: { model: "claude-big" } });
  expect((await store.addedAgents({ ...OWNER, accountId: OTHER }))[0]?.showInPicker).toBe(true);
  await set(true);
  expect((await view())?.showInPicker).toBe(true);
});

it("keeps an obsolete saved model in storage but never accepts it as a choice", async () => {
  await store.setShowInPicker(OWNER, MAC, "claude", true);
  await store.setDefaults(OWNER, MAC, "claude", { model: "old", effort: "max", mode: "yolo" });
  await saveDetect([detection("claude", { models: [] })]);
  const payload = { deviceId: MAC, kind: "claude", model: "old" };
  for (const bad of [{ effort: "max" }, { mode: "yolo" }])
    expect(toastText(await act("setDefaults", { ...payload, ...bad }))).toBeDefined();
  expect(await act("setDefaults", { ...payload, effort: "high" })).toHaveProperty("tone", "error");
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults.model).toBe("old");
  expect((await devices()).devices[0]?.agents[0]).toMatchObject({
    defaultModelUnavailable: true,
    defaults: { mode: "manual" },
  });
});
it("rejects a different unlisted model and allows clearing the saved one", async () => {
  await store.setShowInPicker(OWNER, MAC, "claude", true);
  await store.setDefaults(OWNER, MAC, "claude", { model: "old" });
  await saveDetect([detection("claude")]);
  const row = { deviceId: MAC, kind: "claude" };
  expect(toastText(await act("setDefaults", { ...row, model: "new" }))).toBeDefined();
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults.model).toBe("old");
  expect(await act("setDefaults", { ...row, model: "" })).toHaveProperty("invalidate");
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults).toEqual({});
});

it("accepts clearing a saved model even before a detection is available", async () => {
  await store.setShowInPicker(OWNER, MAC, "claude", true);
  await store.setDefaults(OWNER, MAC, "claude", { model: "old" });
  expect(await act("setDefaults", { deviceId: MAC, kind: "claude", model: "" })).toHaveProperty(
    "invalidate",
  );
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults).toEqual({});
});

it("keeps the last check and model warning offline without claiming the tool is ready", async () => {
  await store.setShowInPicker(OWNER, MAC, "claude", true);
  await store.setDefaults(OWNER, MAC, "claude", { model: "old" });
  const checkedAt = new Date(now).toISOString();
  await saveDetect([detection("claude", { models: [], checkedAt })]);
  (c.devices[0] as PersonalDeviceView).online = false;
  expect((await devices()).devices[0]?.agents[0]).toMatchObject({
    checkedAt,
    defaultModelUnavailable: true,
    status: "unknown",
  });
});
