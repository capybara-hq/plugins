import { readFileSync } from "node:fs";
import {
  type ConversationTargetCall,
  DeviceAccessError,
  type ExternalEvent,
  localAgentSpecs,
  type PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_KINDS, type AgentKind, type UsageReport } from "../daemon/protocol.js";
import { CALL_BUDGET_MS } from "../src/device-link.js";
import { createMirror, parseDetections, usageHint } from "../src/mirror.js";
import { ANSWER_NOT_DELIVERED_TITLE, createTarget, OFFLINE_TEXT } from "../src/target.js";
import {
  BOX,
  enc,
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

const call = (p = person()): ConversationTargetCall => ({
  orgId: ORG,
  accountId: ME,
  person: p,
  config: {},
  signal: new AbortController().signal,
});

let store: MemStore;
let c: ReturnType<typeof fakeCtx>;
let now: number;

beforeEach(() => {
  store = new MemStore();
  now = Date.parse("2026-12-04T10:00:00Z");
  store.clock = () => now;
  c = fakeCtx();
  mac().hostServiceStarts = [
    { service: "agents", state: "running", version: null, at: new Date(now).toISOString() },
  ];
});

const detection = (kind: AgentKind, over: Parameters<typeof fixtureDetection>[1] = {}) =>
  fixtureDetection(kind, { checkedAt: new Date(now).toISOString(), ...over });
const mac = () => c.devices[0] as PersonalDeviceView;
const me = { orgId: ORG, accountId: ME };
const cache = (...kinds: AgentKind[]) =>
  store.saveDetect(
    me,
    MAC,
    kinds.map((k) => detection(k)),
    60000,
  );

const target = (spec = async () => SPEC) =>
  createTarget({
    store,
    deviceAccess: c.deviceAccess,
    conversations: c.conversations,
    spec,
    log: c.log,
    now: () => new Date(now),
  });

const mirror = () => createMirror({ store, conversations: c.conversations, log: c.log });

const event = (
  body: unknown,
  over: Partial<{ orgId: string; deviceId: string; accountId: string }> = {},
) => ({
  orgId: ORG,
  deviceId: MAC,
  accountId: ME,
  seq: 1,
  body: enc.encode(JSON.stringify(body)),
  ...over,
});

const add = (kind: AgentKind, deviceId = MAC, defaults = {}) =>
  store.added.push({ orgId: ORG, accountId: ME, deviceId, kind, showInPicker: true, defaults });

describe("targets", () => {
  it("uses the tool kind as the named icon key for each registered target", async () => {
    const { icons } = JSON.parse(
      readFileSync(new URL("../.capybara-plugin/plugin.json", import.meta.url), "utf8"),
    );
    await cache(...AGENT_KINDS);
    const targets = await target().targets(call());
    expect(targets).toHaveLength(AGENT_KINDS.length);
    expect(icons).toMatchObject({
      codex: "./assets/logos/codex-color.svg",
      agy: "./assets/logos/antigravity-color-tile.svg",
      copilot: "./assets/logos/githubcopilot-tile.svg",
      qwen: "./assets/logos/qwen-color-tile.svg",
    });
    for (const kind of AGENT_KINDS) {
      expect(icons).toHaveProperty(kind);
      expect(targets).toContainEqual(expect.objectContaining({ key: kind, icon: kind }));
    }
  });

  it.each([
    ["claude", "bypassPermissions", "manual"],
    ["codex", "full-access", "read-only"],
    ["agy", "yolo", "default"],
  ] as const)(
    "offers a typed %s launch and includes the person's default even when detection omits it",
    async (kind, id, mode) => {
      add(kind);
      await store.saveDetect(
        { orgId: ORG, accountId: ME },
        MAC,
        [detection(kind, { modes: [{ id, label: id }] })],
        60000,
      );
      const [agent] = await target().targets(call());
      const device = agent?.devices[0];
      expect(device?.modes[0]?.launch).toEqual({ agent: kind, mode: id });
      expect(device?.defaults.mode).toBe(mode);
      expect(device?.modes).toContainEqual(
        expect.objectContaining({ id: mode, launch: { agent: kind, mode } }),
      );
    },
  );

  it("preserves the person's explicit mode and other settings", async () => {
    const defaults = { mode: "default", model: "codex-big", effort: "high" };
    add("codex", MAC, defaults);
    await store.saveDetect({ orgId: ORG, accountId: ME }, MAC, [detection("codex")], 60000);
    const [agent] = await target().targets(call());
    expect(agent?.devices[0]?.defaults).toEqual(defaults);
    expect(agent?.devices[0]?.modes.map((m) => m.id)).toEqual(["default"]);
  });

  it("lists installed kinds, with detect options, readiness and defaults", async () => {
    add("claude", MAC, { model: "claude-big" });
    add("agy");
    await store.saveDetect(
      { orgId: ORG, accountId: ME },
      MAC,
      [
        detection("claude"),
        detection("codex"),
        detection("agy", { loggedIn: false, reason: "Antigravity is not logged in." }),
      ],
      60_000,
    );
    const list = await target().targets(call());
    expect(list.map((t) => t.key)).toEqual(["claude", "codex", "agy"]);
    expect(list[0]).toEqual({
      key: "claude",
      icon: "claude",
      description: expect.any(Object),
      label: { zh: "Claude Code", en: "Claude Code" },
      devices: [
        {
          deviceId: MAC,
          ready: true,
          models: [{ id: "claude-big", label: { zh: "claude big", en: "claude big" } }],
          efforts: ["low", "high"],
          modes: [
            {
              id: "manual",
              label: { zh: "手动审批", en: "Manual approval" },
              launch: { agent: "claude", mode: "manual" },
            },
          ],
          defaults: { model: "claude-big", mode: "manual" },
        },
      ],
    });
    expect(list[2]?.devices[0]?.ready).toBe(false);
  });

  it("lists nothing and asks no device before service setup", async () => {
    mac().hostServiceStarts = [];
    expect(await target().targets(call())).toEqual([]);
    expect(c.requests).toEqual([]);
    expect(await target().targets(call())).toEqual([]);
    expect(c.ensured).toEqual([]);
  });

  it("reports an offline device as ready null and asks it nothing", async () => {
    add("codex", MAC, { mode: "" });
    (c.devices[0] as PersonalDeviceView).online = false;
    const list = await target().targets(call());
    expect(list[0]?.devices[0]?.ready).toBeNull();
    expect(list[0]?.devices[0]?.defaults.mode).toBe("read-only");
    expect(list[0]?.devices[0]?.modes.map((m) => m.id)).toEqual(["read-only"]);
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("keeps a valid saved mode offline and filters obsolete defaults on a new report", async () => {
    add("claude", MAC, { mode: "plan" });
    mac().online = false;
    const offline = await target().targets(call());
    expect(offline[0]?.devices[0]?.defaults.mode).toBe("plan");
    mac().online = true;
    await store.saveDetect(
      me,
      MAC,
      [detection("claude", { modes: [{ id: "obsolete", label: "obsolete" }] })],
      60000,
    );
    const current = await target().targets(call());
    expect(current[0]?.devices[0]?.defaults.mode).toBe("manual");
    expect(current[0]?.devices[0]?.modes.map((m) => m.id)).toEqual(["manual"]);
  });

  it("leaves out an agent added on a device that is no longer the person's", async () => {
    add("codex", BOX);
    expect(await target().targets(call())).toEqual([]);
  });

  it("reads the startup event without probing, even after a day or on concurrent reads", async () => {
    expect(await target().targets(call())).toEqual([]);
    await mirror()(event({ detect: [detection("claude")] }));
    now += 86400000;
    const lists = await Promise.all([target().targets(call()), target().targets(call())]);
    for (const list of lists)
      expect(list[0]?.devices[0]).toMatchObject({ ready: true, defaults: { mode: "manual" } });
    c.devices.length = 0;
    expect(await target().targets(call())).toEqual([]);
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
    expect(store.claims.size).toBe(0);
    expect(store.added).toEqual([]);
  });

  it("recovers from a future-dated first event with a valid scan", async () => {
    await mirror()(
      event({ detect: [detection("claude", { checkedAt: new Date(now + 300000).toISOString() })] }),
    );
    await cache("codex");
    expect((await target().targets(call())).map((t) => t.key)).toEqual(["codex"]);
  });

  it("recovers from a legacy future-dated cached report", async () => {
    await cache("claude");
    const [state] = await store.deviceStates(me, [MAC]);
    if (!state) throw new Error("Missing state");
    state.detect = [detection("claude", { checkedAt: new Date(now + 300000).toISOString() })];
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(false);
    now++;
    await cache("codex");
    expect((await target().targets(call())).map((t) => t.key)).toEqual(["codex"]);
  });

  it("rejects a crossing batch that would revive a newer negative and fences an empty result", async () => {
    const old = detection("claude");
    now += 500;
    await mirror()(event({ detect: [detection("claude", { installed: false })] }));
    now += 500;
    await mirror()(event({ detect: [old, detection("codex")] }));
    expect(await target().targets(call())).toEqual([]);
    const late = detection("claude");
    now += 500;
    await mirror()(event({ detect: [] }));
    await mirror()(event({ detect: [late] }));
    expect(await target().targets(call())).toEqual([]);
    now++;
    await cache("codex");
    expect((await target().targets(call())).map((t) => t.key)).toEqual(["codex"]);
  });

  it("keeps each device's options separate and applies only the owner's exact hide", async () => {
    c.devices.push({ ...mac(), deviceId: BOX });
    await cache("claude", "codex");
    await store.saveDetect(
      me,
      BOX,
      [detection("claude", { models: [] }), detection("codex")],
      60000,
    );
    add("claude", MAC, { model: "claude-big" });
    add("codex");
    await store.setShowInPicker(me, MAC, "codex", false);
    const list = await target().targets(call());
    expect(list[0]?.devices.map((d) => [d.deviceId, d.defaults.model])).toEqual([
      [MAC, "claude-big"],
      [BOX, undefined],
    ]);
    expect(list[1]?.devices.map((d) => d.deviceId)).toEqual([BOX]);
    expect(c.requests).toEqual([]);
  });

  it("lists an agent as not ready while disabled consent holds the device back", async () => {
    add("claude");
    await store.saveDetect({ orgId: ORG, accountId: ME }, MAC, [detection("claude")], 60_000);
    (c.devices[0] as PersonalDeviceView).hostServices = false;
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(false);
    (c.devices[0] as PersonalDeviceView).hostServices = true;
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(true);
  });

  it("keeps a consent block until explicit recovery", async () => {
    await cache("claude");
    await store.saveBlocked(me, MAC, { code: "host_consent_missing", message: "missing" });
    now += 61000;
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(false);
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
  });
});

describe("conversation calls", () => {
  const startArgs = (over: Record<string, unknown> = {}) => ({
    ...call(),
    conversationId: "conv-1",
    deviceId: MAC as string | null,
    targetKey: "claude",
    project: { name: "p", path: "/work/p" } as { name: string; path: string } | null,
    text: "hello",
    messageId: "m1",
    ...over,
  });

  beforeEach(async () => {
    await cache("claude");
    now++;
  });

  it.each([
    "waiting",
    "denied",
    "disabled",
    "unknown",
    "rotating",
    "starting",
    "blocked",
    "lost",
    "cold",
  ] as const)("never probes or launches a %s device", async (state) => {
    if (state === "waiting" || state === "denied")
      mac().hostServiceStarts = [
        { service: "agents", state, at: new Date(now).toISOString(), version: null },
      ];
    if (state === "cold") mac().hostServiceStarts = [];
    if (state === "disabled") mac().hostServices = false;
    if (state === "unknown") mac().hostServices = null;
    if (state === "rotating") mac().restartingHostServices = ["agents"];
    if (state === "starting") await store.claimRefresh(me, MAC, "starting", 120000);
    if (state === "blocked")
      await store.saveBlocked(me, MAC, { code: "start_denied", message: "denied" });
    if (state === "lost") c.devices.length = 0;
    add("claude");
    await target().start(startArgs());
    now += 61000;
    await target().targets(call());
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
    expect(c.mirrored[0]).toMatchObject({ events: [{ payload: { code: "target_unavailable" } }] });
  });

  it.each([{ installed: false }, { loggedIn: false }, { outdated: true }])(
    "refuses negative detection despite preferences %j",
    async (over) => {
      add("claude");
      await store.saveDetect(me, MAC, [detection("claude", over)], 60000);
      await target().start(startArgs());
      expect(c.requests).toEqual([]);
      expect(c.ensured).toEqual([]);
    },
  );

  it("checks for a denial between discovery and service admission", async () => {
    vi.spyOn(c.deviceAccess, "personalDevices")
      .mockResolvedValueOnce(c.devices)
      .mockResolvedValueOnce([
        {
          ...mac(),
          hostServiceStarts: [
            { service: "agents", state: "denied", version: null, at: new Date(now).toISOString() },
          ],
        },
      ]);
    await target().start(startArgs());
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("rechecks changed detection before dispatch after a slow ensure", async () => {
    const ensure = c.deviceAccess.ensureHostService;
    vi.spyOn(c.deviceAccess, "ensureHostService").mockImplementationOnce(async (...args) => {
      await store.saveDetect(me, MAC, [detection("claude", { loggedIn: false })], 60000);
      return ensure(...args);
    });
    await target().start(startArgs());
    expect(c.requests).toEqual([]);
  });

  it("starts an unknown-login tool, deduplicates after hiding, and allows stopping", async () => {
    await store.saveDetect(
      me,
      MAC,
      [detection("claude", { loggedIn: null, versionStatus: "unverified" })],
      60000,
    );
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBeNull();
    await target().start(startArgs());
    add("claude");
    await store.setShowInPicker(me, MAC, "claude", false);
    await target().start(startArgs());
    await target().start(startArgs({ conversationId: "hidden" }));
    await target().stop(startArgs());
    expect(c.requests.map((r) => r.body.op)).toEqual(["start", "stop"]);
    expect(c.mirrored).toHaveLength(2);
  });

  it("does not substitute new preferences for an unconfirmed launch", async () => {
    c.answer(() => {
      throw new Error("reply lost");
    });
    await expect(target().start(startArgs({ model: "claude-big" }))).rejects.toThrow("reply lost");
    add("claude", MAC, { effort: "high" });
    c.answer(() => ({ ok: true }));
    await target().start(startArgs());
    expect(c.requests[1]?.body).toEqual(c.requests[0]?.body);
  });

  it.each(["lost", "hidden", "removed", "signed out", "changed", "deleted"])(
    "rechecks a %s target before retry after a lost reply",
    async (change) => {
      c.answer(() => {
        throw Error("lost reply");
      });
      const start = () => target().start(startArgs({ model: "claude-big" }));
      await expect(start()).rejects.toThrow("lost reply");
      now += 61000;
      if (change === "lost") c.devices.length = 0;
      if (change === "hidden") await store.setShowInPicker(me, MAC, "claude", false);
      if (change === "removed")
        await store.saveDetect(me, MAC, [detection("claude", { installed: false })], 60000);
      if (change === "signed out")
        await store.saveDetect(me, MAC, [detection("claude", { loggedIn: false })], 60000);
      if (change === "changed")
        await store.saveDetect(me, MAC, [detection("claude", { models: [] })], 60000);
      if (change === "deleted") {
        await store.owePendingDelete(me, MAC, "conv-1");
        await store.removeConversation(ORG, "conv-1");
      }
      c.answer(() => ({ ok: true }));
      await start();
      expect(c.requests.map((r) => r.body.op)).toEqual(["start"]);
      expect(c.ensured).toHaveLength(1);
    },
  );

  it("starts only the selected tool with remembered defaults and never probes other devices", async () => {
    c.devices.push({ ...mac(), deviceId: BOX });
    add("claude", MAC, { model: "claude-big", effort: "high" });
    now += 61000;
    await target().start(startArgs({ model: "invalid" }));
    await target().start(startArgs({ mode: "full-access" }));
    expect(c.ensured).toEqual([]);
    await target().start(startArgs());
    now += 61000;
    await target().targets(call());
    expect(c.requests.map((r) => [r.deviceId, r.body.op])).toEqual([[MAC, "start"]]);
    expect(c.requests[0]?.body).toMatchObject({
      kind: "claude",
      model: "claude-big",
      effort: "high",
      mode: "manual",
    });
  });

  it.each(["lost", "hidden", "changed", "deleted"])(
    "rejects a %s target after service admission",
    async (change) => {
      const ensure = c.deviceAccess.ensureHostService;
      vi.spyOn(c.deviceAccess, "ensureHostService").mockImplementationOnce(async (...args) => {
        if (change === "lost") c.devices.length = 0;
        if (change === "hidden") await store.setShowInPicker(me, MAC, "claude", false);
        if (change === "changed")
          await store.saveDetect(me, MAC, [detection("claude", { models: [] })], 60000);
        if (change === "deleted") await store.removeConversation(ORG, "conv-1");
        return ensure(...args);
      });
      await target().start(startArgs({ model: "claude-big" }));
      expect(c.requests).toEqual([]);
    },
  );

  it("keeps delayed detection retryable and redelivers only the original first message", async () => {
    now += 61000;
    store.states.clear();
    const first = () => target().start(startArgs({ model: "claude-big" }));
    await expect(first()).rejects.toThrow(/detection/i);
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
    expect(c.mirrored).toEqual([]);
    expect((await store.conversation(ORG, "conv-1"))?.started).toBe(false);
    add("claude", MAC, { effort: "high" });
    await cache("claude");
    await first();
    await first();
    expect(c.requests.map((r) => r.body)).toEqual([
      {
        op: "start",
        conversationId: "conv-1",
        kind: "claude",
        text: "hello",
        messageId: "m1",
        model: "claude-big",
        cwd: "/work/p",
        mode: "manual",
      },
    ]);
  });

  it("forwards a send after a lost start marker even after hiding", async () => {
    vi.spyOn(store, "markStarted").mockRejectedValueOnce(new Error("write lost"));
    await expect(target().start(startArgs())).rejects.toThrow("write lost");
    add("claude");
    await store.setShowInPicker(me, MAC, "claude", false);
    await target().send({ ...startArgs(), text: "next", messageId: "m2", interrupt: true });
    expect(c.requests.map((r) => r.body.op)).toEqual(["start", "send"]);
    expect(c.requests[1]?.body).toEqual({
      op: "send",
      conversationId: "conv-1",
      text: "next",
      messageId: "m2",
      interrupt: true,
    });
  });

  it("rejects a delayed, replayed positive detection after a newer sign-out", async () => {
    const earlier = detection("claude");
    now += 100;
    await mirror()(event({ detect: [detection("claude", { loggedIn: false })] }));
    await mirror()(event({ detect: [earlier] }));
    await mirror()(event({ detect: [detection("claude")] }));
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(false);
    await target().start(startArgs());
    expect(c.requests).toEqual([]);
    expect(c.ensured).toEqual([]);
  });

  it.each(["delayed", "future", "undated"])("cannot launch from a %s first event", async (age) => {
    store.states.clear();
    const report = fixtureDetection("claude");
    if (age !== "undated")
      report.checkedAt = new Date(now + (age === "future" ? 300000 : -61000)).toISOString();
    await mirror()(event({ detect: [report] }));
    await expect(target().start(startArgs())).rejects.toThrow(/detection/i);
    expect(c.ensured).toEqual([]);
    now++;
    await cache("claude");
    await target().start(startArgs());
    expect(c.requests.map((r) => r.body.op)).toEqual(["start"]);
  });

  it("offers chats after a send on an existing conversation restarts a stopped service", async () => {
    await target().start(startArgs());
    const [state] = await store.deviceStates(me, [MAC]);
    await store.markStopped(me, MAC, state?.revision, new Date(now).toISOString());
    expect((await target().targets(call()))[0]?.devices[0]?.ready).not.toBe(true);
    c.setRunning(false);
    await target().send({ ...startArgs(), text: "next", messageId: "m2", interrupt: false });
    expect(c.requests.map((r) => r.body.op)).toEqual(["start", "send"]);
    now++;
    mac().hostServiceStarts = [
      { service: "agents", state: "running", at: new Date(now).toISOString(), version: null },
    ];
    await mirror()(event({ detect: [detection("claude")] }));
    expect((await target().targets(call()))[0]?.devices[0]?.ready).toBe(true);
  });
  it("never reopens a negative result when a stopped service recovers", async () => {
    const old = detection("claude");
    now++;
    await mirror()(event({ detect: [detection("claude", { loggedIn: false })] }));
    const [state] = await store.deviceStates(me, [MAC]);
    await store.markStopped(me, MAC, state?.revision, new Date(now).toISOString());
    await store.saveBlocked(me, MAC, null);
    await mirror()(event({ detect: [old] }));
    await target().start(startArgs());
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("start ensures the host service with the call's person handle and device, then starts the daemon", async () => {
    add("claude", MAC, { model: "claude-big", mode: "manual" });
    const p = person();
    await target().start({ ...startArgs(), person: p, effort: "high" });
    expect(c.ensured).toEqual([{ person: p, deviceId: MAC, spec: SPEC }]);
    expect(c.requests).toEqual([
      {
        person: p,
        deviceId: MAC,
        body: {
          op: "start",
          conversationId: "conv-1",
          kind: "claude",
          cwd: "/work/p",
          model: "claude-big",
          effort: "high",
          mode: "manual",
          text: "hello",
          messageId: "m1",
        },
      },
    ]);
    expect((await store.conversation(ORG, "conv-1"))?.started).toBe(true);
    expect(c.mirrored).toEqual([]);
  });

  it.each([{ models: [] }, { models: [{ id: "current", label: "Current" }] }])(
    "omits a missing saved model in both picker and start, keeping explicit choices (%j)",
    async ({ models }) => {
      add("claude", MAC, { model: "old" });
      await store.saveDetect(
        { orgId: ORG, accountId: ME },
        MAC,
        [detection("claude", { models })],
        60000,
      );
      const list = await target().targets(call());
      expect(list[0]?.devices[0]?.defaults).not.toHaveProperty("model");
      await target().start(startArgs());
      expect(c.requests.find((r) => r.body.op === "start")?.body).not.toHaveProperty("model");
      await target().start({ ...startArgs(), conversationId: "conv-2", model: "current" });
      expect(c.requests.find((r) => r.body.conversationId === "conv-2")?.body.model).toBe(
        models[0]?.id,
      );
    },
  );
  it("mirrors model effort options and drops unsupported saved effort before start", async () => {
    add("claude", MAC, { model: "m", effort: "high" });
    const models = [
      { id: "m", label: "M", efforts: ["low"] },
      { id: "off", label: "Off", efforts: [] },
      { id: "legacy", label: "Legacy" },
    ];
    const detected = parseDetections([detection("claude", { models })]) ?? [];
    await store.saveDetect({ orgId: ORG, accountId: ME }, MAC, detected, 60000);
    const device = (await target().targets(call()))[0]?.devices[0];
    expect(device?.models).toMatchObject([{ efforts: ["low"] }, { efforts: [] }, { id: "legacy" }]);
    expect(device?.models[2]).not.toHaveProperty("efforts");
    expect(device?.defaults).not.toHaveProperty("effort");
    await target().start(startArgs());
    expect(c.requests.find((r) => r.body.op === "start")?.body).not.toHaveProperty("effort");
    await target().start({ ...startArgs(), conversationId: "allowed", model: "m", effort: "low" });
    expect(c.requests.find((r) => r.body.conversationId === "allowed")?.body.effort).toBe("low");
    await target().start({ ...startArgs(), conversationId: "off", model: "off", effort: "high" });
    expect(c.requests.some((r) => r.body.conversationId === "off" && r.body.op === "start")).toBe(
      false,
    );
  });

  it("free mode starts the daemon with cwd null", async () => {
    await cache("codex");
    await target().start(startArgs({ targetKey: "codex", project: null }));
    expect(c.requests[0]?.body).toMatchObject({ op: "start", cwd: null, kind: "codex" });
  });

  it.each(["not_personal_device", "no_device"] as const)(
    "reports %s as unavailable",
    async (code) => {
      add("claude");
      c.failEnsure(new DeviceAccessError(code, "Device access was refused"));
      await target().start(startArgs());
      expect(c.mirrored[0]).toMatchObject({
        events: [
          { type: "external_turn", payload: { state: "failed", code: "target_unavailable" } },
        ],
      });
    },
  );

  it.each(["Owner review requested", "Device access was refused"])(
    "leaves a committed first-start review to the kernel regardless of error text (%s)",
    async (message) => {
      c.failEnsure(
        new DeviceAccessError("host_consent_missing", message, { startReviewRequested: true }),
      );
      await expect(target().start(startArgs())).resolves.toBeUndefined();
      expect(c.requests).toEqual([]);
      expect(c.mirrored).toEqual([]);
      expect((await store.conversation(ORG, "conv-1"))?.started).toBe(false);

      c.failEnsure(undefined);
      await target().start(startArgs());
      await target().start(startArgs());
      expect(c.requests.map((r) => r.body)).toEqual([
        expect.objectContaining({ op: "start", messageId: "m1", text: "hello" }),
      ]);
      expect((await store.conversation(ORG, "conv-1"))?.started).toBe(true);
    },
  );

  it("does not interpret a spec lookup error as an ensure result", async () => {
    await target(async () => {
      throw new DeviceAccessError("host_consent_missing", "blocked", {
        startReviewRequested: true,
      });
    }).start(startArgs());
    expect(c.mirrored[0]).toMatchObject({
      events: [
        { type: "external_turn", payload: { state: "failed", code: "host_consent_missing" } },
      ],
    });
  });

  it("propagates a plain error even when its message names a review", async () => {
    const error = new Error("host_consent_missing startReviewRequested");
    c.failEnsure(error);
    await expect(target().start(startArgs())).rejects.toBe(error);
    expect(c.requests).toEqual([]);
    expect(c.mirrored).toEqual([]);
  });

  it("does not wait for other refusal codes carrying a spurious review flag", async () => {
    c.failEnsure(
      Object.assign(new DeviceAccessError("not_personal_device", "blocked"), {
        startReviewRequested: true,
      }),
    );
    await target().start(startArgs());
    expect(c.mirrored[0]).toMatchObject({
      events: [{ type: "external_turn", payload: { state: "failed", code: "target_unavailable" } }],
    });
  });

  it.each([
    ["legacy", new DeviceAccessError("host_consent_missing", "Device access was refused")],
    [
      "disabled",
      new DeviceAccessError("host_consent_missing", "blocked", { details: { reason: "disabled" } }),
    ],
    [
      "conflicting details",
      Object.assign(
        new DeviceAccessError("host_consent_missing", "blocked", {
          details: { reason: "unreadable" },
        }),
        { startReviewRequested: true },
      ),
    ],
    [
      "inherited flag",
      Object.create(
        new DeviceAccessError("host_consent_missing", "blocked", { startReviewRequested: true }),
      ),
    ],
    [
      "plain object",
      { name: "DeviceAccessError", code: "host_consent_missing", startReviewRequested: true },
    ],
    [
      "non-boolean flag",
      Object.assign(new DeviceAccessError("host_consent_missing", "blocked"), {
        startReviewRequested: "true",
      }),
    ],
  ] as const)("reports a %s consent refusal without device text", async (_, error) => {
    add("claude");
    c.failEnsure(error);
    await target().start(startArgs());
    expect(c.requests).toEqual([]);
    expect(c.mirrored).toEqual([
      {
        kind: "append",
        orgId: ORG,
        conversationId: "conv-1",
        events: [
          { type: "external_turn", payload: { state: "failed", code: "host_consent_missing" } },
        ],
      },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
    expect((await store.conversation(ORG, "conv-1"))?.started).toBe(false);
  });

  it.each(["initial lookup", "admission"])(
    "retries an offline %s and a second offline delivery before reconnect",
    async (stage) => {
      if (stage !== "initial lookup")
        vi.spyOn(c.deviceAccess, "personalDevices").mockResolvedValueOnce([{ ...mac() }]);
      mac().online = false;
      const start = () => target().start(startArgs());
      await expect(start()).rejects.toThrow(OFFLINE_TEXT);
      await expect(start()).rejects.toThrow(OFFLINE_TEXT);
      expect(c.mirrored).toEqual([]);
      expect(c.ensured).toEqual([]);
      expect(c.requests).toEqual([]);
      mac().online = true;
      await start();
      await start();
      expect(c.requests.filter((r) => r.body.op === "start").map((r) => r.body.messageId)).toEqual([
        "m1",
      ]);
    },
  );

  it("a machine that does not answer throws for the kernel to retry", async () => {
    add("claude");
    c.failEnsure(new Error("The device did not answer in time."));
    await expect(target().start(startArgs())).rejects.toThrow(/did not answer/);
    expect(c.mirrored).toEqual([]);
  });

  it("a daemon refusal it reported itself is not reported twice; one it did not is a failed turn", async () => {
    add("claude");
    c.answer(() => ({ ok: false, error: "The agent could not start.", reported: true }));
    await target().start(startArgs());
    expect(c.mirrored).toEqual([]);
    await target().start(startArgs({ conversationId: "conv-2" }));
    expect(c.mirrored).toEqual([]);
    c.answer(() => ({
      ok: false,
      failureCode: "resume_failed",
      error: "This conversation has no session on this device.",
    }));
    await store.markStarted(ORG, "conv-2");
    await target().send({
      ...call(),
      conversationId: "conv-2",
      deviceId: MAC,
      text: "x",
      messageId: "m3",
      interrupt: true,
    });
    expect(c.requests.at(-1)?.body).toEqual({
      op: "send",
      conversationId: "conv-2",
      text: "x",
      messageId: "m3",
      interrupt: true,
    });
    expect(c.mirrored[0]).toMatchObject({
      kind: "append",
      events: [
        {
          type: "external_turn",
          payload: { state: "failed", code: "resume_failed" },
        },
      ],
    });
  });

  it("answer, stop and deleted reach the daemon for the conversation's own device", async () => {
    add("claude");
    await target().start(startArgs());
    await target().answer({
      ...call(),
      conversationId: "conv-1",
      deviceId: MAC,
      requestId: "r1",
      optionId: "allow",
    });
    await target().stop({ ...call(), conversationId: "conv-1", deviceId: MAC });
    await target().deleted({ ...call(), conversationId: "conv-1", deviceId: MAC });
    expect(c.requests.map((r) => r.body)).toEqual([
      expect.objectContaining({ op: "start" }),
      { op: "answer", conversationId: "conv-1", requestId: "r1", optionId: "allow" },
      { op: "stop", conversationId: "conv-1" },
      { op: "delete", conversationId: "conv-1" },
    ]);
    expect(await store.conversation(ORG, "conv-1")).toBeUndefined();
  });

  it("refuses a later call made for another person's conversation", async () => {
    add("claude");
    await target().start(startArgs());
    await target().send({
      ...call(),
      accountId: OTHER,
      conversationId: "conv-1",
      deviceId: MAC,
      text: "x",
      messageId: "m9",
      interrupt: false,
    });
    expect(c.requests.filter((r) => r.body.op === "send")).toEqual([]);
  });
});

describe("bounded calls, one writer of state, owed deletions", () => {
  const owner = { orgId: ORG, accountId: ME };
  const started = async (id = "conv-1") => {
    add("claude");
    await store.recordConversation({
      orgId: ORG,
      conversationId: id,
      accountId: ME,
      deviceId: MAC,
      kind: "claude",
      options: { cwd: null },
    });
    await store.markStarted(ORG, id);
  };
  const answerArgs = (over: Record<string, unknown> = {}) => ({
    ...call(),
    conversationId: "conv-1",
    deviceId: MAC as string | null,
    requestId: "req-1",
    optionId: "allow",
    ...over,
  });

  const sendArgs = () => ({
    ...call(),
    conversationId: "conv-1",
    deviceId: MAC,
    text: "hello",
    messageId: "m2",
    interrupt: false,
  });
  it.each([undefined, true] as const)(
    "reports missing host approval on follow-up with review flag %s",
    async (flag) => {
      await started();
      c.failEnsure(
        new DeviceAccessError(
          "host_consent_missing",
          "private refusal detail",
          flag ? { startReviewRequested: flag } : undefined,
        ),
      );
      await target().send(sendArgs());
      expect(c.requests).toEqual([]);
      expect(c.mirrored).toEqual([
        {
          kind: "append",
          orgId: ORG,
          conversationId: "conv-1",
          events: [
            { type: "external_turn", payload: { state: "failed", code: "host_consent_missing" } },
          ],
        },
        { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
      ]);
    },
  );
  it.each(["start", "send", "answer"] as const)(
    "propagates typed rotation before %s without replay or failure events",
    async (op) => {
      if (op === "start") await cache("claude");
      else await started();
      const error = new DeviceAccessError("host_service_restarting", "replacing");
      c.failEnsure(error);
      const invoke = () =>
        op === "start"
          ? target().start({ ...sendArgs(), targetKey: "claude", project: null })
          : op === "send"
            ? target().send(sendArgs())
            : target().answer(answerArgs());
      await expect(invoke()).rejects.toBe(error);
      expect(c.requests).toHaveLength(0);
      c.failEnsure(undefined);
      c.answer(() => {
        throw error;
      });
      await expect(invoke()).rejects.toBe(error);
      expect(c.requests).toHaveLength(1);
      const uncertain = new Error("host_service_restarting");
      c.answer(() => {
        throw uncertain;
      });
      await expect(invoke()).rejects.toBe(uncertain);
      expect(c.requests).toHaveLength(2);
      expect(c.mirrored).toEqual([]);
    },
  );

  it.each(["placement_sealed", "reconciliation_pending"] as const)(
    "maps a pre-acceptance %s response only on the original request",
    async (reason) => {
      await cache("claude");
      c.answer(() => ({
        ok: false,
        code: "service_restarting",
        reason,
        error: "private device message",
      }));
      const expected = {
        name: "DeviceAccessError",
        code: "host_service_restarting",
        message: "Restarting the local agent service…",
        cause: { code: "service_restarting", reason },
      };
      const launch = { ...sendArgs(), project: null, targetKey: "claude" };
      await expect(target().start(launch)).rejects.toMatchObject(expected);
      c.answer(() => ({ ok: true, code: "already_handled" }));
      expect(await target().start(launch)).toBeUndefined();
      c.answer(() => ({
        ok: false,
        code: "service_restarting",
        reason,
        error: "private device message",
      }));
      await expect(target().send({ ...sendArgs(), messageId: "m3" })).rejects.toMatchObject(
        expected,
      );
      expect(c.requests.map((r) => r.body.op)).toEqual(["start", "start", "send"]);
      expect(c.mirrored).toEqual([]);
    },
  );
  it("never infers pre-acceptance from an error string", async () => {
    await started();
    c.answer(() => ({ ok: false, error: "service_restarting" }));
    await target().send(sendArgs());
    expect(c.requests).toHaveLength(1);
    expect(c.mirrored[0]).toMatchObject({
      events: [{ type: "external_turn", payload: { state: "failed", code: "other" } }],
    });
  });
  it("forwards only the typed tree_gone result for send and answer", async () => {
    await started();
    c.answer(() => ({ ok: false, code: "tree_gone", error: "stopped" }));
    expect(await target().send(sendArgs())).toEqual({ code: "tree_gone" });
    expect(await target().answer(answerArgs())).toEqual({ code: "tree_gone" });
    expect(c.requests).toHaveLength(2);
    expect(c.mirrored).toEqual([]);
  });

  it("never starts a stopped service or repeatedly probes a miss", async () => {
    c.setRunning(false);
    await target().targets(call());
    await target().targets(call());
    expect(c.requestOpts).toEqual([]);
    expect(c.ensured).toEqual([]);
    expect(store.states.size).toBe(0);
  });

  it("asks the daemon within the call budget, below the kernel's", async () => {
    await started();
    await target().send({
      ...call(),
      conversationId: "conv-1",
      deviceId: MAC,
      text: "x",
      messageId: "m2",
      interrupt: false,
    });
    expect(c.requestOpts.at(-1)?.timeoutMs).toBeLessThanOrEqual(CALL_BUDGET_MS);
    expect(CALL_BUDGET_MS).toBeLessThan(60_000);
  });

  it("an aborted call stops without asking the daemon or writing to the conversation", async () => {
    await started();
    const ac = new AbortController();
    ac.abort(new Error("the kernel gave up"));
    await expect(
      target().send({
        ...call(),
        signal: ac.signal,
        conversationId: "conv-1",
        deviceId: MAC,
        text: "x",
        messageId: "m2",
        interrupt: false,
      }),
    ).rejects.toThrow(/gave up/);
    expect(c.requests).toEqual([]);
    expect(c.mirrored).toEqual([]);
  });

  it("an answer after its request was closed writes nothing: no failed turn, state or notice", async () => {
    await started();
    c.answer(() => ({
      ok: false,
      error: "The agent no longer waits for this answer.",
      code: "request_closed",
    }));
    await target().answer(answerArgs());
    expect(c.mirrored).toEqual([]);
  });
  it("shows a failed delivery when the daemon rejects an answer", async () => {
    await started();
    c.answer(() => ({ ok: false, error: "This answer was refused" }));
    await target().answer(answerArgs());
    expect(c.mirrored).toMatchObject([
      {
        events: [
          {
            type: "external_activity",
            payload: { status: "failed", detail: "This answer was refused" },
          },
        ],
      },
    ]);
  });

  it("an answer the device refuses to take leaves a notice, never a failed turn", async () => {
    await started();
    c.failEnsure(new DeviceAccessError("host_consent_missing", "allow it"));
    await target().answer(answerArgs());
    expect(c.mirrored).toEqual([
      {
        kind: "append",
        orgId: ORG,
        conversationId: "conv-1",
        events: [
          {
            type: "external_activity",
            payload: {
              activityId: "answer-req-1",
              title: ANSWER_NOT_DELIVERED_TITLE,
              // the plugin's copy for the code, not the kernel's message
              detail:
                "The owner of this computer has not allowed trusted plugins to run programs on it.",
              status: "failed",
            },
          },
        ],
      },
    ]);
  });

  it("an answer for an offline device throws for the kernel to deliver again", async () => {
    await started();
    (c.devices[0] as PersonalDeviceView).online = false;
    await expect(target().answer(answerArgs())).rejects.toThrow(OFFLINE_TEXT);
    expect(c.mirrored).toEqual([]);
  });

  it("a deletion while the device is offline stays owed, is redelivered, and reaches the device later", async () => {
    await started();
    (c.devices[0] as PersonalDeviceView).online = false;
    const del = () => target().deleted({ ...call(), conversationId: "conv-1", deviceId: MAC });
    await expect(del()).rejects.toThrow(/offline/);
    expect(await store.conversation(ORG, "conv-1")).toBeUndefined();
    expect(await store.pendingDeletes(owner, MAC)).toEqual(["conv-1"]);
    // the kernel delivers it again: the owed row still names the device
    await expect(del()).rejects.toThrow(/offline/);
    // Only redelivery of the matching deletion has authority, even after reconnect.
    (c.devices[0] as PersonalDeviceView).online = true;
    await target().targets(call());
    expect(c.requests.some((r) => r.body.op === "delete")).toBe(false);
    expect(await store.pendingDeletes(owner, MAC)).toEqual(["conv-1"]);
    await del();
    expect(c.requests.map((r) => r.body)).toContainEqual({
      op: "delete",
      conversationId: "conv-1",
    });
    expect(await store.pendingDeletes(owner, MAC)).toEqual([]);
  });

  it("a deletion the daemon refuses throws and stays owed; one it takes is cleared", async () => {
    await started();
    const del = () => target().deleted({ ...call(), conversationId: "conv-1", deviceId: MAC });
    c.answer(() => ({ ok: false, error: "disk full" }));
    await expect(del()).rejects.toThrow(/disk full/);
    expect(await store.pendingDeletes(owner, MAC)).toEqual(["conv-1"]);
    c.answer(() => ({ ok: true }));
    await del();
    expect(await store.pendingDeletes(owner, MAC)).toEqual([]);
    // the service is started for it (a stopped service keeps the session on disk)
    expect(c.requestOpts.filter((o) => o.op === "delete").every((o) => !o.ifRunning)).toBe(true);
  });
});

describe("the mirror of device events", () => {
  const owner = { orgId: ORG, accountId: ME };
  const startConv = async (id = "conv-1", accountId = ME, deviceId = MAC) =>
    store.recordConversation({
      orgId: ORG,
      conversationId: id,
      accountId,
      deviceId,
      kind: "claude",
      options: { cwd: null },
    });

  const message = (messageId: string, text: string): ExternalEvent => ({
    type: "external_message",
    payload: { messageId, role: "assistant", text },
  });

  it("mirrors events, state and partial text in order", async () => {
    await startConv();
    const m = mirror();
    await m(event({ conversationId: "conv-1", id: 1, state: "running" }));
    await m(event({ conversationId: "conv-1", delta: { messageId: "a1", text: "Hel" } }));
    await m(event({ conversationId: "conv-1", id: 2, events: [message("a1", "Hello")] }));
    await m(event({ conversationId: "conv-1", id: 3, state: "idle" }));
    expect(c.mirrored).toEqual([
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "running" },
      { kind: "text", orgId: ORG, conversationId: "conv-1", messageId: "a1", text: "Hel" },
      { kind: "append", orgId: ORG, conversationId: "conv-1", events: [message("a1", "Hello")] },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
  });

  it("awaits a delayed draft refusal before the next draft and keeps the durable cursor intact", async () => {
    await startConv();
    const m = mirror();
    const frame = { conversationId: "conv-1", epoch: "ep-aaaaaaaa" };
    await m(event({ ...frame, id: 1, state: "running" }));
    const stream = vi
      .spyOn(c.conversations, "streamExternalText")
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        throw new Error("private broker details");
      });
    const draft = (text: string) => event({ ...frame, id: 2, delta: { messageId: "a1", text } });
    await m(draft("private draft"));
    expect(c.logs).toEqual([
      {
        level: "warn",
        msg: "local-agents: partial text not streamed",
        fields: { orgId: ORG, deviceId: MAC, seq: 1 },
      },
    ]);
    expect(await store.conversation(ORG, frame.conversationId)).toMatchObject({
      frameEpoch: frame.epoch,
      lastFrameId: 1,
    });

    await m(draft("Hel"));
    await m(draft("lo"));
    expect(stream.mock.calls.map(([a]) => a.text)).toEqual(["private draft", "Hel", "lo"]);
    const events = [message("a1", "Hello")];
    await m(event({ ...frame, id: 2, events }));
    expect(c.mirrored.slice(1)).toMatchObject([
      { kind: "text", text: "Hel" },
      { kind: "text", text: "lo" },
      { kind: "append", events },
    ]);
    expect((await store.conversation(ORG, frame.conversationId))?.lastFrameId).toBe(2);
  });

  it("drops a body the daemon sent again after a crash (same epoch and id), from the stored pair", async () => {
    await startConv();
    const turn: ExternalEvent = { type: "external_turn", payload: { state: "ended" } };
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 7, events: [turn] }),
    );
    // another replica, no memory shared: the stored pair decides
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 7, events: [turn] }),
    );
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 5, events: [turn] }),
    );
    expect(c.mirrored).toHaveLength(1);
    const row = await store.conversation(ORG, "conv-1");
    expect([row?.frameEpoch, row?.lastFrameId]).toEqual(["ep-aaaaaaaa", 7]);
  });

  it("mirrors the bodies of a new daemon epoch whatever their ids, the resume failure included", async () => {
    await startConv();
    const m = mirror();
    await m(event({ conversationId: "conv-1", epoch: "ep-old00000", id: 40, state: "idle" }));
    // the daemon's state directory was wiped: its ids start again under a new epoch
    const failed: ExternalEvent = {
      type: "external_turn",
      payload: {
        state: "failed",
        code: "resume_failed",
      },
    };
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 1, events: [failed] }));
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 2, state: "idle" }));
    expect(c.mirrored.slice(1)).toEqual([
      {
        kind: "append",
        orgId: ORG,
        conversationId: "conv-1",
        events: [{ type: "external_turn", payload: { state: "failed", code: "resume_failed" } }],
      },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
    const row = await store.conversation(ORG, "conv-1");
    expect([row?.frameEpoch, row?.lastFrameId]).toEqual(["ep-new00000", 2]);
    // and within the new epoch a repeat is still dropped
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 2, state: "idle" }));
    expect(c.mirrored).toHaveLength(3);
  });

  it("drops an event for an unknown conversation with a log", async () => {
    await mirror()(event({ conversationId: "conv-x", id: 1, state: "running" }));
    expect(c.mirrored).toEqual([]);
    expect(c.logs.some((l) => l.level === "warn" && l.fields?.conversationId === "conv-x")).toBe(
      true,
    );
  });

  it("never mirrors into a conversation of another person, device or org", async () => {
    await startConv("conv-other", OTHER, BOX);
    await startConv("conv-mine-box", ME, BOX);
    const m = mirror();
    await m(event({ conversationId: "conv-other", id: 1, state: "running" }));
    await m(event({ conversationId: "conv-mine-box", id: 1, state: "running" }));
    await m(
      event(
        { conversationId: "conv-mine-box", id: 2, state: "running" },
        { orgId: "org-2", deviceId: BOX },
      ),
    );
    expect(c.mirrored).toEqual([]);
    expect(c.logs.filter((l) => l.level === "warn")).toHaveLength(3);
  });

  it("drops a kernel refusal and moves on, but lets other failures be redelivered", async () => {
    await startConv();
    const refusing = createMirror({
      store,
      conversations: {
        ...c.conversations,
        async appendExternal(args) {
          if (!args.events.some((e) => e.type === "external_turn" && "error" in e.payload))
            return c.conversations.appendExternal(args);
          throw Object.assign(new Error("Legacy turn refused"), {
            name: "CtxReadError",
            code: "invalid_args",
          });
        },
      },
      log: c.log,
    });
    // A pre-upgrade outbox can still replay an error-only turn in a mixed batch.
    const legacy = { type: "external_turn", payload: { state: "failed", error: "legacy failure" } };
    await refusing(event({ conversationId: "conv-1", id: 1, events: [message("a", "x"), legacy] }));
    expect((await store.conversation(ORG, "conv-1"))?.lastFrameId).toBe(1);
    const next = message("b", "y");
    await refusing(event({ conversationId: "conv-1", id: 2, events: [next] }));
    expect(c.mirrored).toEqual([
      { kind: "append", orgId: ORG, conversationId: "conv-1", events: [next] },
    ]);
    expect((await store.conversation(ORG, "conv-1"))?.lastFrameId).toBe(2);
    const failing = createMirror({
      store,
      conversations: {
        ...c.conversations,
        async appendExternal() {
          throw new Error("database is down");
        },
      },
      log: c.log,
    });
    await expect(
      failing(event({ conversationId: "conv-1", id: 3, events: [message("c", "z")] })),
    ).rejects.toThrow(/database/);
    expect((await store.conversation(ORG, "conv-1"))?.lastFrameId).toBe(2);
  });

  it("rejects missing, delayed, future, out of order and previous inventory quota", async () => {
    const stamp = () => new Date(now).toISOString();
    const send = (inventoryAt?: string, startedAt?: string, account = "bad") =>
      mirror()(
        event({
          usage: { kind: "codex", inventoryAt, startedAt, report: { windows: [], account } },
        }),
      );
    await cache("codex");
    const first = stamp();
    now++;
    await cache("codex");
    const latest = stamp();
    now += 61000;
    await send(latest, latest);
    await send(latest, new Date(now + 6000).toISOString());
    await send(first, stamp());
    await send();
    await send(latest);
    expect(await store.usage(owner, [MAC])).toEqual([]);
    const prior = stamp();
    now++;
    await send(latest, stamp(), "current");
    await send(latest, prior);
    await send(latest, stamp());
    expect(await store.usage(owner, [MAC])).toMatchObject([{ report: { account: "current" } }]);
  });

  it("stores a background detect and usage report as the device's cache, with the usage hint", async () => {
    await mirror()(event({ id: 1, detect: [detection("claude"), { kind: "evil" }] }));
    const [state] = await store.deviceStates(owner, [MAC]);
    expect(state?.detect?.map((d) => d.kind)).toEqual(["claude"]);
    expect(state?.detectExpiresAt?.getTime()).toBe(now + 60_000);
    await mirror()(
      event({
        id: 2,
        usage: {
          kind: "claude",
          inventoryAt: new Date(now).toISOString(),
          startedAt: new Date(now).toISOString(),
          report: {
            windows: [
              { id: "5h", label: "5 hours", usedPercent: 40, resetsAt: null },
              { id: "weekly", label: "Week", usedPercent: 92, resetsAt: "2026-12-07T00:00:00Z" },
            ],
            plan: "pro",
            account: "me@example.com",
          },
        },
      }),
    );
    const [u] = await store.usage(owner, [MAC]);
    expect(u?.kind).toBe("claude");
    expect(u?.hint).toEqual({ zh: "每周剩 8%", en: "8% left this week" });
    expect(c.mirrored).toEqual([]);
  });
});

describe("usageHint", () => {
  it("names the window with the least left and never the login account", () => {
    const report: UsageReport = {
      windows: [
        { id: "5h", label: "5 hours", usedPercent: 97.6, resetsAt: null },
        { id: "weekly", label: "Week", usedPercent: 10, resetsAt: null },
      ],
      account: "me@example.com",
    };
    const hint = usageHint(report);
    expect(hint).toEqual({ zh: "5 小时内剩 2%", en: "2% left for 5 hours" });
    expect(JSON.stringify(hint)).not.toContain("example.com");
    expect(usageHint({ unsupported: true, reason: "no" })).toBeNull();
    expect(
      usageHint({
        windows: [{ id: "gemini-pro", label: "Gemini Pro", usedPercent: 30, resetsAt: null }],
      }),
    ).toEqual({ zh: "Gemini Pro剩 70%", en: "70% left (Gemini Pro)" });
  });
});
it("offers six localized targets with SDK-backed launch options and capability descriptions", async () => {
  const specs = localAgentSpecs();
  for (const spec of specs) add(spec.kind);
  const rows = specs.map((s) =>
    detection(s.kind, { loggedIn: null, modes: s.modes.map((m) => ({ id: m.id, label: "raw" })) }),
  );
  await store.saveDetect({ orgId: ORG, accountId: ME }, MAC, parseDetections(rows) ?? [], 60000);
  const list = await target().targets(call());
  expect(list.map((a) => a.key)).toEqual(["claude", "codex", "agy", "copilot", "qwen", "kimi"]);
  for (const a of list) {
    const device = a.devices[0];
    expect(device?.ready).toBeNull();
    expect(a.description?.en).toContain("may need your confirmation");
    expect(a.description?.zh).toContain("确认");
    if (a.key === "copilot") expect(a.description?.en).toContain("organization");
    if (a.key === "kimi") expect(a.description?.en).toContain("without a tool update");
    for (const mode of device?.modes ?? []) {
      expect(mode.launch).toEqual({ agent: a.key, mode: mode.id });
      expect(mode.label.en).not.toBe("raw");
      expect(mode.label.zh).not.toBe(mode.label.en);
      expect(mode.label.en).not.toContain("confirmation");
    }
  }
});
it("does not offer a legacy or foreign executable and keeps outdated targets unavailable", async () => {
  for (const k of ["kimi", "qwen", "copilot"] as const) add(k);
  await store.saveDetect(
    { orgId: ORG, accountId: ME },
    MAC,
    parseDetections([
      detection("kimi", { installed: false, unavailable: "legacy" }),
      detection("qwen", { installed: false, unavailable: "identity" }),
      detection("copilot", { outdated: true }),
    ]) ?? [],
    60000,
  );
  expect((await target().targets(call())).map((t) => [t.key, t.devices[0]?.ready])).toEqual([
    ["copilot", false],
  ]);
});

it("hides just the selected device and tool without removing it", async () => {
  const owner = { orgId: ORG, accountId: ME };
  await cache("claude", "codex");
  add("claude");
  add("codex");
  await store.setShowInPicker(owner, MAC, "claude", false);
  expect((await target().targets(call())).map((t) => t.key)).toEqual(["codex"]);
  expect(await store.addedAgent(owner, MAC, "claude")).toBeDefined();
  await store.setShowInPicker(owner, MAC, "claude", true);
  expect((await target().targets(call())).map((t) => t.key)).toEqual(["claude", "codex"]);
});
