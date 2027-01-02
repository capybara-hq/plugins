import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localAgentModePolicy, parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { descriptors } from "../../../daemon/agents/index.js";
import { probeVersion } from "../../../daemon/drivers/probe.js";
import * as processDriver from "../../../daemon/drivers/process.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import { toExternalEvents } from "../../../daemon/events.js";
import { admittedRequest, removeDir, startTestDaemon } from "../helpers.js";
import { fakeMachine, isRequest, Recorder, testLaunch, until } from "./helpers.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of clean.splice(0)) await fn();
});
function setup(cfg: Record<string, unknown> = {}, legacy = false) {
  const m = fakeMachine(legacy ? [] : ["kimi"], {
    FAKE_ACP: JSON.stringify({
      name: "Kimi Code CLI",
      version: "2.9.0",
      offered: ["default", "plan", "yolo", "auto"],
      ...cfg,
    }),
  });
  if (legacy)
    symlinkSync(
      fileURLToPath(new URL("../../fixtures/bin/kimi-legacy", import.meta.url)),
      join(m.dir, "kimi"),
    );
  const reg = new RealRegistry({ env: m.env, home: m.dir });
  const rec = new Recorder();
  const d = reg.create("kimi", rec.sink);
  clean.push(async () => {
    await d.stop();
    m.remove();
  });
  const log = (file: string) =>
    existsSync(join(m.dir, file))
      ? readFileSync(join(m.dir, file), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const opts = {
    cwd: m.dir,
    conversationId: "c",
    messageId: "m",
    initiator: "person" as const,
    text: "hello",
    launch: { ...testLaunch, async persist() {} },
  };
  return {
    m,
    reg,
    d,
    rec,
    opts,
    log,
    detect: async () => (await reg.detect()).find((a) => a.kind === "kimi"),
  };
}
it("rejects Python, uv and pipx identities before executing any command", async () => {
  const { m, reg, d, opts, detect } = setup({}, true);
  const marker = join(m.dir, "executed");
  // The fake PATH lacks Python. Make any accidental interpreter invocation observable.
  writeFileSync(
    join(m.dir, "python3"),
    `#!/usr/bin/env node
require("node:fs").writeFileSync(require("node:path").join(process.env.FAKE_STATE_DIR,"executed"),"1");
`,
    { mode: 0o755 },
  );
  expect(await detect()).toMatchObject({
    installed: false,
    reason: expect.stringMatching(/legacy/),
    unavailable: "legacy",
  });
  expect(existsSync(marker)).toBe(false);
  expect(await reg.usage("kimi")).toMatchObject({ unsupported: true });
  expect(existsSync(marker)).toBe(false);
  const daemon = await startTestDaemon({ registry: reg, home: m.dir });
  try {
    expect(await admittedRequest(daemon.socketPath, { op: "detect", background: true })).toEqual({
      ok: true,
    });
    await daemon.events.next((b) => "detect" in b);
    expect(existsSync(marker)).toBe(false);
    await expect(d.start(opts)).rejects.toThrow(/legacy/);
    expect(existsSync(marker)).toBe(false);
  } finally {
    await daemon.stop();
    removeDir(daemon.stateDir);
  }
  const identify = descriptors.kimi.preExecIdentity;
  for (const dir of [
    "/.local/share/uv/tools/kimi-cli/bin/kimi",
    "/.local/share/pipx/venvs/kimi-cli/bin/kimi",
    "/.local/pipx/venvs/kimi-cli/bin/kimi",
  ])
    expect(identify?.(m.dir + dir)).toBe("legacy");
  const file = join(m.dir, "script");
  writeFileSync(file, "#!/usr/bin/python3.12\n");
  expect(identify?.(file)).toBe("legacy");
  writeFileSync(file, `#!/bin/sh\n${" ".repeat(256)}python`);
  expect(identify?.(file)).toBe("unknown");
});
it.each(["kimi, version 1.52.0", "2.8.9"])("rejects %s before ACP", async (version) => {
  const { detect, d, opts, log } = setup({ version });
  expect(await detect()).toMatchObject(
    version.startsWith("kimi") ? { installed: false } : { outdated: true },
  );
  await expect(d.start(opts)).rejects.toMatchObject({
    failureCode: version.startsWith("kimi") ? "identity_mismatch" : "outdated",
  });
  expect(log("calls")).toEqual([
    [["--version"], "1"],
    [["--version"], "1"],
  ]);
});
it("checks the agent identity on detection and launch", async () => {
  const { detect, d, opts, log } = setup({ name: "Unexpected" });
  expect(await detect()).toMatchObject({ installed: false });
  await expect(d.start(opts)).rejects.toThrow(/identity/);
  expect(log("wire").map((x) => x.method)).toEqual(["initialize", "initialize"]);
});
it.each(["default", "plan", "yolo", "auto"])(
  "applies %s with updates off on every probe and launch",
  async (mode) => {
    const { detect, d, opts, rec, log } = setup();
    expect(await detect()).toMatchObject({
      installed: true,
      loggedIn: null,
      version: "2.9.0",
      testedUpTo: "unverified",
    });
    await d.start({ ...opts, mode });
    expect((await rec.turn(1)).state).toBe("ended");
    expect(d.observe?.()).toBe("idle");
    expect(d.resumeEvidence?.()?.disposition).toBe("attempt");
    expect(log("calls")).toEqual([
      [["--version"], "1"],
      [["acp"], "1"],
      [["--version"], "1"],
      [["acp"], "1"],
    ]);
    expect(log("wire").find((x) => x.method === "session/set_mode")?.params.modeId).toBe(mode);
  },
);
it("distinguishes Kimi yolo from full access", () => {
  expect(localAgentModePolicy("kimi", "person", "yolo").tier).toBe("auto");
  expect(localAgentModePolicy("kimi", "person", "auto").tier).toBe("full");
});
const question = { rawInput: { type: "question" } };
const options = (...ids: string[]) =>
  ids.map((optionId) => ({ optionId, kind: optionId === "reject" ? "reject_once" : "allow_once" }));
it.each([
  ...["one", "yes", "proceed_once", "accept"].map((id) => ({
    ids: [id, "reject"],
    expected: ["allow", "deny"],
  })),
  { ids: ["one", "approve_once", "reject"], expected: ["allow", "allow", "deny"] },
  { ids: ["one", "allow_always", "approve_always"], expected: ["allow"] },
  { ids: ["one", "plan_revise"], expected: ["allow"] },
])(
  "classifies the whole option set before recognizing a question $ids",
  async ({ ids, expected }) => {
    const { d, rec, opts } = setup({ toolCall: question, options: options(...ids) });
    await d.start({ ...opts, text: "ask" });
    const req = await rec.next(isRequest);
    expect(req.options.map((o) => o.decision)).toEqual(expected);
    expect(req.purpose).toBeUndefined();
  },
);
it.each([
  ["plan_revise", "plan_approve", "plan_reject_and_exit", "plan_opt_42"],
  ["approve_always", "allow_always"],
])(
  "cancels filtered %s options with a mode-change or approval_unavailable notice",
  async (...ids) => {
    const { d, opts, rec, log } = setup({
      toolCall: question,
      options: options(...ids),
    });
    await d.start({ ...opts, text: "ask" });
    await until(() => log("wire").some((x) => x.result?.outcome?.outcome === "cancelled"));
    expect(rec.events.filter(isRequest)).toEqual([]);
    const notices = rec.events
      .flatMap((e) => toExternalEvents(e))
      .filter((e) => e.type === "external_notice" && e.payload.code !== "version_unverified");
    expect(notices).toEqual([
      {
        type: "external_notice",
        payload: {
          noticeId: expect.any(String),
          code: ids[0]?.startsWith("plan_") ? "mode_change_required" : "approval_unavailable",
        },
      },
    ]);
    expect(parseExternalEvents(notices)).toEqual(notices);
    expect(rec.events.filter((e) => e.type === "activity").map((e) => e.title)).toEqual([]);
  },
);
it.each(["session/new", "session/prompt"])(
  "keeps a Kimi subscription refusal at %s separate from login evidence",
  async (fail) => {
    const message =
      "Authentication required: Your current subscription does not have access to Kimi Code right now. Upgrade your plan to keep coding with Kimi Code.";
    const { d, opts, detect, log, rec } = setup({
      fail,
      error: { code: -32000, message },
    });
    if (fail === "session/new") {
      await expect(d.start(opts)).rejects.toMatchObject({
        failureCode: "subscription_required",
        diagnostic: message,
      });
    } else {
      await d.start(opts);
      expect(await rec.turn(1)).toMatchObject({
        code: "subscription_required",
        diagnostic: message,
      });
    }
    expect(log("wire").filter((x) => x.method === fail)).toHaveLength(1);
    expect(await detect()).toMatchObject({ loggedIn: null });
  },
);
it("reports authentication failure without issuing a prompt or poisoning a rescan", async () => {
  const { d, opts, detect, log } = setup({
    fail: "session/new",
    error: { code: -32000, message: "auth" },
  });
  await expect(d.start(opts)).rejects.toThrow(/kimi login/);
  expect(log("wire").some((x) => x.method === "session/prompt")).toBe(false);
  expect(await detect()).toMatchObject({ loggedIn: null });
});

it("verifies identity again after a successful probe", async () => {
  const { m, detect, d, opts, log } = setup();
  expect(await detect()).toMatchObject({ installed: true });
  writeFileSync(join(m.dir, "identity"), "Other");
  await expect(d.start(opts)).rejects.toThrow(/identity/);
  expect(log("wire").map((x) => x.method)).toEqual(["initialize", "initialize"]);
});
it("never treats a non-question call as a choice", async () => {
  const { d, rec, opts } = setup({ options: options("one", "reject") });
  await d.start({ ...opts, text: "ask" });
  const req = await rec.next(isRequest);
  expect(req.purpose).toBe("approval");
  expect(req.options.map((o) => o.decision)).toEqual(["allow", "deny"]);
});

it("guards direct version probes before calling the command runner", async () => {
  const { m } = setup({}, true);
  const spy = vi
    .spyOn(processDriver, "runCommand")
    .mockRejectedValue(new Error("unexpected execution"));
  try {
    expect(
      await probeVersion(descriptors.kimi, join(m.dir, "kimi"), { env: m.env, home: m.dir }),
    ).toBe("legacy");
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
it("checks the resolved executable again between detection probes", async () => {
  const { detect } = setup();
  const guard = vi.spyOn(descriptors.kimi, "preExecIdentity").mockReturnValue("ok");
  const run = processDriver.runCommand;
  const spy = vi.spyOn(processDriver, "runCommand").mockImplementation(async (...args) => {
    const result = await run(...args);
    guard.mockReturnValue("legacy");
    return result;
  });
  try {
    expect(await detect()).toMatchObject({ installed: false });
  } finally {
    spy.mockRestore();
    guard.mockRestore();
  }
});
it.each(["python3", "pypy", "uv run", "pipx", "conda"])(
  "rejects a shell trampoline containing %s",
  (program) => {
    const { m } = setup();
    const file = join(m.dir, "shim");
    writeFileSync(
      file,
      `#!/bin/sh\n'''exec' "/Library/Application Support/bin/${program}" "$0" "$@"`,
    );
    expect(descriptors.kimi.preExecIdentity?.(file)).toBe("legacy");
  },
);
it("only accepts a complete Node shebang and inspects all 256 bytes", () => {
  const { m } = setup();
  const file = join(m.dir, "entry");
  function identify(data: string | Buffer) {
    writeFileSync(file, data);
    return descriptors.kimi.preExecIdentity?.(file);
  }
  expect(identify(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe("unknown");
  expect(identify("#!/usr/bin/env node\n")).toBe("ok");
  expect(identify("#!/opt/homebrew/bin/node\n")).toBe("ok");
  expect(identify("#!/usr/bin/env notnode\n")).toBe("unknown");
  expect(identify("#!/usr/bin/env node\n// python")).toBe("legacy");
  expect(identify(`#!/${"界".repeat(82)}aa/node\n`)).toBe("unknown");
});
it("offers installation steps for unknown binaries and checks identity immediately before spawn", async () => {
  const { d, opts, log } = setup();
  const guard = vi.spyOn(descriptors.kimi, "preExecIdentity");
  try {
    await expect(
      d.start({
        ...opts,
        launch: {
          ...opts.launch,
          claim() {
            guard.mockReturnValue("unknown");
          },
        },
      }),
    ).rejects.toThrow(/npm install/);
    expect(log("calls")).toEqual([[["--version"], "1"]]);
  } finally {
    guard.mockRestore();
  }
});
it.each(["approve_once", "allow_once", "yes", "proceed_once", "accept", "plan_approve", "neutral"])(
  "requires question markers and no approval id or kind across the request (%s)",
  async (optionId) => {
    const { d, opts, rec } = setup({
      toolCall: question,
      options: [
        { optionId, kind: "reject_once" },
        { optionId: "two", kind: "reject_once" },
      ],
    });
    await d.start({ ...opts, text: "ask" });
    const req = await rec.next(isRequest);
    expect(req.options.at(-1)?.decision).toBe(optionId === "neutral" ? "choice" : "deny");
    const events = toExternalEvents(req, { treeId: "tree", turnId: "turn" });
    const [parsed] = parseExternalEvents(JSON.parse(JSON.stringify(events)));
    if (parsed?.type !== "external_request") throw Error("Missing request");
    expect(parsed.payload.purpose).toBe(optionId === "neutral" ? "question" : undefined);
  },
);
it.each([null, { optionId: "forever", kind: "reject_once" }])(
  "does not label a partial question when an option was dropped (%j)",
  async (dropped) => {
    const { d, opts, rec } = setup({
      toolCall: question,
      options: [{ optionId: "one", kind: "reject_once" }, dropped],
    });
    await d.start({ ...opts, text: "ask" });
    const req = await rec.next(isRequest);
    expect(req.options[0]?.decision).toBe("choice");
    expect(req.purpose).toBeUndefined();
  },
);
it("filters persistent kinds and IDs even on one-time options", async () => {
  const { d, opts, rec } = setup({
    toolCall: question,
    options: [
      ...options("always_continue", "thisSession", "forever_ok", "grant_permanently", "reject"),
      { optionId: "other", kind: "allow_always" },
    ],
  });
  await d.start({ ...opts, text: "ask" });
  expect((await rec.next(isRequest)).options.map((o) => o.decision)).toEqual(["deny"]);
});
it("accepts ordinary comments containing secondary and non-interpreter substrings", () => {
  const { m } = setup();
  const file = join(m.dir, "entry");
  writeFileSync(file, "#!/usr/bin/env node\n// secondary, notpython and happypypy\n");
  expect(descriptors.kimi.preExecIdentity?.(file)).toBe("ok");
});

function asdfMachine() {
  const { m, opts, rec } = setup();
  const root = join(m.dir, ".asdf");
  const shims = join(root, "shims");
  const prefix = join(root, "installs/nodejs", process.versions.node);
  const bin = join(prefix, "bin");
  const dist = join(prefix, "lib/node_modules/@moonshot-ai/kimi-code/dist");
  for (const dir of [shims, bin, dist]) mkdirSync(dir, { recursive: true });
  const shim = join(shims, "kimi");
  const contents = `#!/usr/bin/env bash\n# asdf-plugin: nodejs ${process.versions.node}\nexec asdf exec "kimi" "$@"`;
  writeFileSync(shim, contents, { mode: 0o755 });
  writeFileSync(join(shims, "node"), "#!/bin/sh\nexit 73\n", { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, "node"));
  const entry = join(dist, "main.mjs");
  const fixtures = fileURLToPath(new URL("../../fixtures/bin/", import.meta.url));
  copyFileSync(join(fixtures, "kimi.mjs"), entry);
  symlinkSync(join(fixtures, "acp.mjs"), join(dist, "acp.mjs"));
  symlinkSync(entry, join(bin, "kimi"));
  const registry = new RealRegistry({ env: { ...m.env, PATH: `${shims}:${m.dir}` }, home: m.dir });
  const driver = registry.create("kimi", rec.sink);
  clean.unshift(() => driver.stop());
  const detect = async () => (await registry.detect()).find((a) => a.kind === "kimi");
  return { bin, shim, contents, entry, detect, driver, opts };
}

it("detects and launches the active asdf npm Kimi entry without executing the shim", async () => {
  const { entry, detect, driver, opts } = asdfMachine();
  expect(await detect()).toMatchObject({
    installed: true,
    executablePath: entry,
    version: "2.9.0",
  });
  await driver.start({ ...opts, mode: "default" });
});

it("keeps a modified asdf shim unavailable even with a valid npm installation", async () => {
  const { shim, contents, detect, driver, opts } = asdfMachine();
  writeFileSync(shim, `${contents}\nexit 1`);
  expect(await detect()).toMatchObject({ installed: false, unavailable: "identity" });
  await expect(driver.start(opts)).rejects.toThrow(/identity/);
});

it("checks the asdf npm target again at launch", async () => {
  const { entry, detect, driver, opts } = asdfMachine();
  expect(await detect()).toMatchObject({ installed: true });
  writeFileSync(entry, "#!/usr/bin/env python3\n");
  await expect(driver.start(opts)).rejects.toThrow(/legacy/);
  expect(await detect()).toMatchObject({ installed: false, unavailable: "legacy" });
});

it.each(["node", "kimi"])("rejects a mismatched asdf %s target", async (binary) => {
  const { bin, detect, driver, opts } = asdfMachine();
  const path = join(bin, binary);
  unlinkSync(path);
  symlinkSync(fileURLToPath(new URL("../../fixtures/bin/kimi.mjs", import.meta.url)), path);
  expect(await detect()).toMatchObject({ installed: false, unavailable: "identity" });
  await expect(driver.start(opts)).rejects.toThrow(/identity/);
});
