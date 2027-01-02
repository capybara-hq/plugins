import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import { fixFor } from "../../../src/page.js";
import { allowProof, fakeMachine, isRequest, Recorder, testLaunch, until } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

function open(cfg: Record<string, unknown> = {}) {
  const m = fakeMachine(["qwen"], { FAKE_ACP: JSON.stringify(cfg) });
  const registry = new RealRegistry({ env: m.env, home: m.dir });
  const rec = new Recorder();
  const driver = registry.create("qwen", rec.sink);
  cleanups.push(async () => {
    await driver.stop();
    m.remove();
  });
  const wire = () => {
    const path = join(m.dir, "wire");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  };
  const exited = vi.fn();
  const opts = {
    conversationId: "c",
    initiator: "person" as const,
    launch: { ...testLaunch, async persist() {}, exited },
    storedCwd: m.dir,
    cwd: m.dir,
    messageId: "m",
    text: "hello",
  };
  const detect = async () => {
    const d = (await registry.detect()).find((a) => a.kind === "qwen");
    if (!d) throw Error("No Qwen detection");
    return d;
  };
  return { m, driver, wire, rec, opts, detect, exited, registry };
}

it.each(["default", "auto", "plan", "yolo", "auto-edit"])(
  "passes the exact %s flag on new and resumed Qwen sessions",
  async (mode) => {
    const { driver, m, opts, wire, rec, registry } = open();
    await driver.start({ ...opts, mode });
    expect((await rec.turn(1)).state).toBe("ended");
    expect(driver.observe?.()).toBe("idle");
    expect(driver.resumeEvidence?.()?.disposition).toBe("attempt");
    await driver.stop();
    const resumed = registry.create("qwen", rec.sink);
    try {
      expect(await resumed.resume("abc", { ...opts, mode })).toBe(true);
      await resumed.send("again", false);
      expect((await rec.turn(2)).state).toBe("ended");
    } finally {
      await resumed.stop();
    }
    const args = ["--acp", "--approval-mode", mode];
    expect(m.starts().map((s) => s.argv)).toEqual([args, args]);
    expect(wire().map((m) => m.method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "initialize",
      "session/resume",
      "session/prompt",
    ]);
  },
);
it("explicitly overrides folder trust even when the owner picked no mode", async () => {
  const { driver, m, opts, rec } = open();
  await driver.start(opts);
  await rec.turn(1);
  expect(m.starts()[0]?.argv).toEqual(["--acp", "--approval-mode", "default"]);
});
it.each(["new", "resume", "load"])(
  "refuses a conflicting mode at %s before prompting",
  async (method) => {
    const { driver, opts, wire } = open({ current: "auto", load: method === "load" });
    await expect(
      method === "new" ? driver.start(opts) : driver.resume("abc", opts),
    ).rejects.toThrow("permission mode");
    expect(
      wire()
        .map((m) => m.method)
        .filter(Boolean),
    ).toEqual(["initialize", `session/${method}`]);
  },
);
it.each(["auto", "plan", "unknown"])(
  "does not lose conflicting %s mode evidence during set_model",
  async (duringModel) => {
    const { driver, opts, wire } = open({ duringModel });
    await expect(driver.start({ ...opts, model: "m" })).rejects.toThrow("permission mode");
    expect(wire().map((m) => m.method)).toEqual(["initialize", "session/new", "session/set_model"]);
  },
);
it.each(["auto", "plan", "unknown"])(
  "stops on %s even if the new tier is lower",
  async (currentModeId) => {
    const { driver, opts, rec, exited } = open({
      change: { sessionUpdate: "current_mode_update", currentModeId },
    });
    await driver.start(opts);
    expect(await rec.turn(1)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/permission mode/),
    });
    await until(() => exited.mock.calls.length > 0);
    expect(exited).toHaveBeenCalledWith("failed");
  },
);
it.each(["allow_always", "allow_once"])(
  "drops persistent and mode-switching ids even if marked %s",
  async (kind) => {
    const { driver, opts, rec, wire } = open({
      options: [
        { optionId: "proceed_once", kind: "allow_once" },
        ...["proceed_always", "proceed_always_project", "proceed_always_user"].map((optionId) => ({
          optionId,
          kind,
        })),
        { optionId: "proceed_once_and_switch_to_default", kind: "allow_once" },
        { optionId: "cancel", kind: "reject_once" },
      ],
    });
    await driver.start({ ...opts, text: "ask" });
    const req = await rec.next(isRequest);
    expect(req.options.map((o) => [o.id, o.decision])).toEqual([
      ["o1", "allow"],
      ["o2", "deny"],
    ]);
    await driver.answer(req.requestId, "o2");
    await rec.turn(1);
    expect(wire().at(-1).result.outcome.optionId).toBe("cancel");
  },
);
it("recognizes authRequired, with actionable login and installation steps", async () => {
  const { driver, opts, detect } = open({
    fail: "session/new",
    error: { code: -1, message: "authRequired" },
  });
  await expect(driver.start(opts)).rejects.toMatchObject({
    failureCode: "not_logged_in",
    message: expect.stringContaining("/auth"),
    diagnostic: "authRequired",
  });
  const d = await detect();
  expect(d.loggedIn).toBeNull();
  expect(fixFor("qwen", { ...d, loggedIn: false })?.text.en).toContain("/auth");
  expect(fixFor("qwen", { ...d, installed: false })?.command).toBe(
    "npm install -g @qwen-code/qwen-code",
  );
});
it("accepts 0.6.1 with unknown login and no detection-time usage command", async () => {
  const { detect, m, registry } = open();
  expect(await detect()).toMatchObject({
    installed: true,
    outdated: false,
    version: "0.6.1",
    loggedIn: null,
    testedUpTo: "unverified",
  });
  expect(await registry.usage("qwen")).toMatchObject({ unsupported: true });
  expect(m.starts().map((s) => s.argv)).toEqual([["--acp"]]);
});
it("rejects versions below 0.6.1 before ACP", async () => {
  const { driver, opts, m, detect } = open({ version: "0.6.0" });
  expect(await detect()).toMatchObject({ outdated: true, minVersion: "0.6.1" });
  await expect(driver.start(opts)).rejects.toThrow("0.6.1");
  expect(m.starts()).toEqual([]);
});
it("reports why it cancelled the only mode-changing option", async () => {
  const { driver, opts, rec, wire } = open({
    options: [{ optionId: "proceed_once_and_switch_to_default", kind: "allow_once" }],
  });
  await driver.start({ ...opts, text: "ask" });
  await until(() => wire().some((x) => x.result?.outcome?.outcome === "cancelled"));
  expect(rec.events.filter(isRequest)).toEqual([]);
  expect(rec.events.some((e) => e.type === "notice" && e.code === "approval_unavailable")).toBe(
    true,
  );
});

it.each([
  ["read", "允许本次读取", "Allow read once", "拒绝读取", "Reject read"],
  ["edit", "允许本次编辑", "Allow edit once", "拒绝编辑", "Reject edit"],
] as const)(
  "identifies the %s operation even when the title and detail are just a path",
  async (kind, zh, en, denyZh, denyEn) => {
    const path = "/tmp/total.mjs";
    const { driver, opts, rec, wire } = open({
      toolCall: { title: path, kind, rawInput: { file_path: path } },
      options: [
        { optionId: "proceed_once", kind: "allow_once", name: "Allow" },
        { optionId: "proceed_always", kind: "allow_always", name: "Allow" },
        { optionId: "cancel", kind: "reject_once", name: "Reject" },
      ],
    });
    await driver.start({ ...opts, text: "ask" });
    const req = await rec.next(isRequest);
    expect(req.purpose).toBe("approval");
    expect(req.title).toBe(path);
    expect(req.review?.text).toContain(path);
    expect(req.options).toEqual([
      { id: "o1", decision: "allow", label: { zh, en } },
      { id: "o2", decision: "deny", label: { zh: denyZh, en: denyEn } },
    ]);
    await driver.answer(
      req.requestId,
      kind === "read" ? "o1" : "o2",
      kind === "read" ? allowProof(req, "o1") : undefined,
    );
    await rec.turn(1);
    expect(wire().at(-1).result.outcome.optionId).toBe(kind === "read" ? "proceed_once" : "cancel");
  },
);

it("keeps specific option wording and does not guess an operation from the path", async () => {
  const { driver, opts, rec } = open({
    toolCall: { title: "edit /tmp/total.mjs", rawInput: { file_path: "/tmp/total.mjs" } },
    options: [
      { optionId: "proceed_once", kind: "allow_once", name: "Allow" },
      { optionId: "cancel", kind: "reject_once", name: "Reject and explain" },
    ],
  });
  await driver.start({ ...opts, text: "ask" });
  expect((await rec.next(isRequest)).options.map((o) => o.label.en)).toEqual([
    "Allow",
    "Reject and explain",
  ]);
});
