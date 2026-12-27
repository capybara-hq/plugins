import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { copilot } from "../../../daemon/agents/copilot.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import { fakeMachine, isRequest, Recorder, testLaunch } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
});
function open(cfg: Record<string, unknown> = {}) {
  const m = fakeMachine(["copilot"], { COPILOT_ALLOW_ALL: "1", FAKE_ACP: JSON.stringify(cfg) });
  const registry = new RealRegistry({ env: m.env, home: m.dir });
  const rec = new Recorder();
  const driver = registry.create("copilot", rec.sink);
  cleanup.push(async () => {
    await driver.stop();
    m.remove();
  });
  const start = (mode: string, text = "hello") =>
    driver.start({
      mode,
      initiator: "person",
      cwd: m.dir,
      conversationId: "c",
      messageId: "m",
      text,
      launch: { ...testLaunch, async persist() {} },
    });
  return { m, registry, driver, rec, start };
}

it("detects GitHub Copilot CLI at its floor without inferring a login", async () => {
  const { registry } = open();
  const detected = (await registry.detect()).find((a) => a.kind === "copilot");
  expect(detected).toMatchObject({
    installed: true,
    minVersion: "1.0.60",
    version: "1.0.60",
    testedUpTo: "unverified",
    loggedIn: null,
    models: [],
    outdated: false,
  });
  expect(detected?.modes.map((m) => m.id)).toEqual(["default", "plan", "allow-all"]);
  expect(await registry.usage("copilot")).toMatchObject({ unsupported: true });
});

it("recognizes the punctuated Copilot version before an update notice", async () => {
  const { registry } = open({
    version: "GitHub Copilot CLI 1.0.129.\nRun 'copilot update' to check for updates.",
  });
  expect((await registry.detect()).find((a) => a.kind === "copilot")).toMatchObject({
    version: "1.0.129",
    loggedIn: null,
    outdated: false,
  });
});

it.each(["1.0.129..", "1.0.129.1", "1.0.129-beta", "1.0.129 extra"])(
  "does not truncate an unexpected Copilot version %s",
  (version) => {
    expect(copilot.version(`GitHub Copilot CLI ${version}`)).toBeUndefined();
  },
);

it.each(["1.0.59", "1.0.59."])("rejects Copilot %s without launching ACP", async (version) => {
  const { m, registry, start } = open({ version: `GitHub Copilot CLI ${version}` });
  expect((await registry.detect()).find((a) => a.kind === "copilot")).toMatchObject({
    outdated: true,
  });
  await expect(start("default")).rejects.toThrow(/1\.0\.60/);
  expect(m.starts()).toEqual([]);
});

it.each([
  ["default", "agent"],
  ["plan", "plan"],
  ["allow-all", "agent"],
] as const)(
  "removes COPILOT_ALLOW_ALL and applies only the admitted %s mode",
  async (mode, wanted) => {
    const { m, rec, start } = open();
    await start(mode);
    expect((await rec.turn(1)).state).toBe("ended");
    expect(m.starts().map((s) => s.argv)).toEqual([
      ["--acp", "--stdio", ...(mode === "allow-all" ? ["--allow-all"] : [])],
    ]);
    const calls = readFileSync(join(m.dir, "wire"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      calls.filter((c) => c.method === "session/set_mode").map((c) => c.params.modeId),
    ).toEqual([wanted]);
    expect(calls.findIndex((c) => c.method === "session/set_mode")).toBeLessThan(
      calls.findIndex((c) => c.method === "session/prompt"),
    );
  },
);

it("keeps full-access prompts for the owner and drops unverified persistent options", async () => {
  const { rec, start, driver } = open({
    options: ["allow_once", "allow_always", "reject_once"].map((kind) => ({
      kind,
      optionId: kind,
    })),
  });
  await start("allow-all", "ask");
  const req = await rec.next(isRequest);
  expect(req.purpose).toBe("approval");
  expect(req.options.map((o) => o.decision)).toEqual(["allow", "deny"]);
  await driver.answer(req.requestId, "o2");
  expect((await rec.turn(1)).state).toBe("ended");
  expect(driver.observe?.()).toBe("idle");
  expect(driver.resumeEvidence?.()?.disposition).toBe("attempt");
});

it("preserves the server refusal and never sends a prompt when a policy blocks launch", async () => {
  const message = "Simulated policy refusal";
  const { m, start } = open({ fail: "session/new", error: { code: -1, message } });
  await expect(start("allow-all")).rejects.toMatchObject({
    failureCode: "policy",
    diagnostic: message,
    message,
  });
  expect(readFileSync(join(m.dir, "wire"), "utf8")).not.toContain("session/prompt");
});

it.todo("classifies the Copilot enterprise policy refusal using the P8 hardware transcript");

const uri = "https://agentclientprotocol.com/protocol/session-modes#";
const modeOptions = [`${uri}agent`, `${uri}plan`, `${uri}autopilot`];
it.each([
  ["default", "agent"],
  ["plan", "plan"],
])("selects the exact Copilot ACP URI for %s", async (mode, name) => {
  const wanted = uri + name;
  const { m, rec, start } = open({
    config: true,
    modeOptions,
    current: `${uri}agent`,
    promptMode: wanted,
  });
  await start(mode);
  expect((await rec.turn(1)).state).toBe("ended");
  const wire = readFileSync(join(m.dir, "wire"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(
    wire.filter((r) => r.method === "session/set_config_option").map((r) => r.params.value),
  ).toEqual([wanted]);
  expect(m.starts()[0]?.argv).toEqual(["--acp", "--stdio"]);
});

it.each([
  { modeOptions: ["https://example.org/#agent", `${uri}autopilot`] },
  { modeOptions, current: `${uri}autopilot`, stuck: true },
])("refuses a lookalike mode or mismatched Copilot acknowledgement", async (cfg) => {
  const { m, start } = open({ config: true, ...cfg });
  await expect(start("default")).rejects.toMatchObject({ failureCode: "mode_rejected" });
  expect(readFileSync(join(m.dir, "wire"), "utf8")).not.toContain("session/prompt");
});

it("stops on an unsolicited switch to Copilot autopilot", async () => {
  const { rec, start } = open({ config: true, modeOptions, promptMode: `${uri}autopilot` });
  await start("default");
  expect(await rec.turn(1)).toMatchObject({ state: "failed", code: "mode_rejected" });
});
