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
import { parseDetections } from "../src/mirror.js";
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
  addWaitMs = undefined;
  waitMs = undefined;
  startWaitMs = undefined;
});

let addWaitMs: number | undefined;
let waitMs: number | undefined;
let startWaitMs: number | undefined;
const page = () =>
  createPage({
    store,
    deviceAccess: c.deviceAccess,
    spec: async () => SPEC,
    ...(addWaitMs !== undefined && { addWaitMs }),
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
    expect(claude?.modes[1]?.label).toEqual({ zh: "跳过权限检查", en: "Bypass permissions" });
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
    expect(codex?.outdated).toBe(true);
    expect(codex?.step?.text.en).toContain("0.171");
    expect(agy?.status).toBe("pending");
  });

  it("pending shows the settings step and turns ready once allowed", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await saveDetect([detection("claude")]);
    now += 2 * 60_000;
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    const blocked = (await devices()).devices[0];
    expect(blocked?.step?.text.zh).toContain("审核");
    expect(blocked?.step?.reviewDevice).toBe(true);
    expect(blocked?.step?.command).toBeUndefined();
    expect(blocked?.agents[0]).toMatchObject({ status: "pending" });
    expect(blocked?.agents[0]?.step?.text.en).toContain("review");
    c.failEnsure(undefined);
    now += 31_000;
    const ok = (await devices()).devices[0];
    expect(ok?.step).toBeUndefined();
    expect(ok?.agents[0]?.status).toBe("ready");
  });

  it("shows disabled host services as the step", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await saveDetect([detection("claude")]);
    (c.devices[0] as PersonalDeviceView).hostServices = false;
    const d = (await devices()).devices[0];
    expect(d?.step?.text.en).toContain("enable host services");
    expect(d?.step?.text.zh).toContain("开启主机服务");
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
    const step = (await devices()).devices[0]?.step;
    expect(step?.text.en).toContain("enable host services");
    expect(step?.reviewDevice).toBeUndefined();
  });

  it("explains unreadable local settings without offering a remote approval", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    c.failEnsure(
      new DeviceAccessError("host_consent_missing", "refused", {
        details: { reason: "unreadable" },
      }),
    );
    expect((await devices()).devices[0]?.step?.text.en).toContain("Cannot read");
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

  it("checks service access but reuses a fresh device scan for add", async () => {
    await saveDetect([detection("codex")]);
    expect(await add("codex")).toHaveProperty("invalidate");
    expect(c.ensured).toHaveLength(1);
    expect(c.requests).toEqual([]);
    expect(await store.addedAgents(OWNER)).toHaveLength(1);
  });

  it("checks the entire cached selection before adding anything", async () => {
    await saveDetect([detection("codex"), detection("claude", { loggedIn: false })]);
    const result = await act("add", { deviceId: MAC, kinds: ["codex", "claude"] });
    expect(toastText(result)?.en).toContain("not logged in");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("keeps an expired scan out of add and bounds a stalled device probe", async () => {
    await saveDetect([detection("codex")]);
    now += 60_000;
    addWaitMs = 50;
    c.answer(() => new Promise<never>(() => {}));
    const result = await add("codex");
    expect(toastText(result)?.en).toContain("Reload");
    expect(c.requests[0]?.body).toEqual({ op: "detect" });
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("does not start a scan when service startup used the entire add budget", async () => {
    const ensure = c.deviceAccess.ensureHostService;
    c.deviceAccess.ensureHostService = async (...args) => {
      now += 4_000;
      return ensure(...args);
    };
    expect(toastText(await add("codex"))?.en).toContain("Reload");
    expect(c.requests).toEqual([]);
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("does not use a fresh scan to bypass a device refusal", async () => {
    await saveDetect([detection("codex")]);
    c.failEnsure(new DeviceAccessError("capability_missing", "unsupported"));
    expect(await add("codex")).toHaveProperty("tone", "error");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("validates the whole selection in one probe and preserves existing defaults", async () => {
    await store.addAgent(OWNER, MAC, "claude");
    await store.setDefaults(OWNER, MAC, "claude", { model: "opus" });
    daemon([detection("codex"), detection("agy", { loggedIn: null })]);
    const payload = { deviceId: MAC, kinds: ["claude", "codex", "agy"] };
    expect(await act("add", payload)).toHaveProperty("invalidate");
    expect(c.requests.map((r) => r.body)).toEqual([{ op: "detect" }]);
    expect(await store.addedAgents(OWNER)).toEqual([
      { deviceId: MAC, kind: "claude", showInPicker: true, defaults: { model: "opus" } },
      { deviceId: MAC, kind: "codex", showInPicker: true, defaults: {} },
      { deviceId: MAC, kind: "agy", showInPicker: true, defaults: {} },
    ]);
  });

  it("does not partially add a stale or malformed selection", async () => {
    daemon([detection("codex"), detection("agy", { loggedIn: false })]);
    for (const kinds of [[], ["codex", "bogus"], ["codex", "codex"], ["codex", "agy"]])
      expect(await act("add", { deviceId: MAC, kinds })).not.toHaveProperty("invalidate");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("detects first and adds an agent that can run", async () => {
    daemon([detection("claude")]);
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.requests[0]?.body).toEqual({ op: "detect" });
    expect(await store.addedAgents(OWNER)).toEqual([
      { deviceId: MAC, kind: "claude", showInPicker: true, defaults: {} },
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
    // the kernel's message is not shown: the step names the fix
    expect(t?.en).not.toContain("does not support host services");
    expect(t?.en).not.toContain("not one of your personal devices");
    expect(await store.addedAgents(OWNER)).toEqual([]);
  });

  it("refuses a device that is not the person's", async () => {
    expect(toastText(await add("claude", BOX))?.en).toContain("not one of your personal devices");
    expect(c.requests).toEqual([]);
  });

  it("adds as pending when consent is missing, and the page shows the settings step", async () => {
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect((await store.addedAgents(OWNER)).map((a) => a.kind)).toEqual(["claude"]);
    const d = (await devices()).devices[0];
    expect(d?.step?.reviewDevice).toBe(true);
    expect(d?.agents[0]?.status).toBe("pending");
  });

  it("adds as pending under a never answer without asking the device", async () => {
    (c.devices[0] as PersonalDeviceView).hostServices = false;
    expect(await add("claude")).toEqual({ invalidate: ["devices", "usage"] });
    expect(c.ensured).toEqual([]);
    expect((await devices()).devices[0]?.agents[0]?.status).toBe("pending");
  });

  it("does not start the service with unknown consent", async () => {
    (c.devices[0] as PersonalDeviceView).hostServices = null;
    await add("claude");
    expect(c.ensured).toEqual([]);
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
      // the service runs only once the owner allowed the start
      c.setRunning(false);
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
      c.requestOpts.length = 0;
      const r = await devices();
      expect(r.refreshing).toBe(true);
      expect(r.devices[0]?.starting).toBe(true);
      expect(c.ensured.length).toBe(ensured);
      // only a look at whether it runs yet, which starts nothing
      expect(c.requestOpts.map((o) => [o.op, o.ifRunning])).toEqual([["detect", true]]);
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

    it("keeps waiting when the start is cut after the action answered", async () => {
      await add("claude");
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
      await add("claude");
      c.failEnsure(cutByActionEnd());
      release();
      await vi.waitFor(() =>
        expect(c.logs.some((l) => l.msg.includes("outlived the action"))).toBe(true),
      );
      expect((await devices()).devices[0]?.starting).toBe(true);
      // the owner allows later: the kernel's start finished, the service answers
      c.setRunning(true);
      const r = await devices();
      expect(r.devices[0]?.starting).toBeUndefined();
      expect(r.devices[0]?.agents.find((x) => x.kind === "claude")?.status).toBe("ready");
      expect(await store.claimedWithin(OWNER, [MAC], "starting", 120_000)).toEqual([]);
    });

    it("shows a cut start not running after the dialog's limit as not started", async () => {
      await add("claude");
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
      expect(claude?.step?.text.en).toBe("Not started: approve on this computer and try again.");
      expect(claude?.step?.text.zh).toBe("未启动：请在这台电脑上批准后重试。");
      // a later read asks nothing of the owner: only the person asks again
      await devices();
      expect(c.ensured.length).toBe(ensured);
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual(NOT_STARTED);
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
      await add("claude");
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
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked).toEqual(START_DENIED);
      // observed in the kernel's record by the read
      expect(c.logs.find((l) => l.msg.includes("denied on the device"))?.fields).toMatchObject({
        code: "start_denied",
        inferred: false,
      });
    });

    it("ignores a denial recorded before this start's claim", async () => {
      kernelSaw("denied", now - 1_000);
      await add("claude");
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
      await add("claude");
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
      await add("claude");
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
      await act("refreshUsage", { deviceId: MAC });
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
      release();
    });

    it("a new start by the person clears not started", async () => {
      await store.saveBlocked(OWNER, MAC, NOT_STARTED);
      await act("refreshUsage", { deviceId: MAC });
      expect((await store.deviceStates(OWNER, [MAC]))[0]?.blocked ?? null).toBeNull();
      release();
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
    await store.addAgent(OWNER, MAC, "codex");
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
      restartingHostServices: [],
      lastSeenAt: null,
      hostServiceStarts: [],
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
    if (phase === "ensure") c.failEnsure(e);
    else
      c.answer(() => {
        throw e;
      });
    const result = await act("add", { deviceId: MAC, kind: "claude" });
    expect(result).toEqual({
      toast: { zh: "正在重启本地智能体服务…", en: "Restarting the local agent service…" },
      invalidate: ["devices", "usage"],
    });
    expect(c.ensured).toHaveLength(1);
    expect(c.requests).toHaveLength(phase === "ensure" ? 0 : 1);
  },
);
it("projects device status and SDK policy for all six tools without translating IDs", async () => {
  for (const s of localAgentSpecs()) await store.addAgent(OWNER, MAC, s.kind);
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
  await saveDetect(
    parseDetections([
      { ...detection("claude"), ...metadata },
      {
        ...detection("codex"),
        checkedAt: "invalid",
        executablePath: "bad",
        installSource: "shell",
      },
    ]) ?? [],
  );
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
  await store.addAgent({ ...OWNER, accountId: OTHER }, MAC, "claude");
  expect(toastText(await set(false))).toBeDefined();
  await store.addAgent(OWNER, MAC, "claude");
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

it("keeps an unlisted saved model while changing an offered setting, but never retains invalid effort or mode", async () => {
  await store.addAgent(OWNER, MAC, "claude");
  await store.setDefaults(OWNER, MAC, "claude", { model: "old", effort: "max", mode: "yolo" });
  await saveDetect([detection("claude", { models: [] })]);
  const payload = { deviceId: MAC, kind: "claude", model: "old" };
  for (const bad of [{ effort: "max" }, { mode: "yolo" }])
    expect(toastText(await act("setDefaults", { ...payload, ...bad }))).toBeDefined();
  expect(await act("setDefaults", { ...payload, effort: "high" })).toHaveProperty("invalidate");
  expect((await devices()).devices[0]?.agents[0]).toMatchObject({
    defaultModelUnavailable: true,
    defaults: { model: "old", effort: "high" },
  });
});
it("rejects a different unlisted model and allows clearing the saved one", async () => {
  await store.addAgent(OWNER, MAC, "claude");
  await store.setDefaults(OWNER, MAC, "claude", { model: "old" });
  await saveDetect([detection("claude")]);
  const row = { deviceId: MAC, kind: "claude" };
  expect(toastText(await act("setDefaults", { ...row, model: "new" }))).toBeDefined();
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults.model).toBe("old");
  expect(await act("setDefaults", { ...row, model: "" })).toHaveProperty("invalidate");
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults).toEqual({});
});

it("accepts clearing a saved model even before a detection is available", async () => {
  await store.addAgent(OWNER, MAC, "claude");
  await store.setDefaults(OWNER, MAC, "claude", { model: "old" });
  expect(await act("setDefaults", { deviceId: MAC, kind: "claude", model: "" })).toHaveProperty(
    "invalidate",
  );
  expect((await store.addedAgent(OWNER, MAC, "claude"))?.defaults).toEqual({});
});

it("keeps the last check and model warning offline without claiming the tool is ready", async () => {
  await store.addAgent(OWNER, MAC, "claude");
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
