import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  isSandboxPermissionUnsupportedError,
  isSandboxScopeDeniedError,
  SANDBOX_RUNTIME_SOURCE,
  type SandboxHandle,
  type SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  type AgentRun,
  type AgentRunOpts,
  type AppliedNetwork,
  appliedWithin,
  createOperations,
  type OperationTransport,
  type OwnerlessScope,
} from "../src/operations.js";
import { RUNTIME_DIR, stagedRuntimeDigests } from "../src/runtime-source.js";

/**
 * The instance boundary (approval-only profiles design, decision 1), without Docker: the container
 * is the sandbox, so the provider reports support v2 with `boundary: "instance"` and no restricted
 * filters, runs the kernel's whole-instance scope on its ordinary exec and file paths, and refuses
 * before any effect a narrower filesystem grant (restricted filters it does not offer) and the
 * escalated pair (there is no outside of the instance).
 */

const h: SandboxHandle = { id: "cap-device-test" };
const sig = () => AbortSignal.timeout(10_000);

const frame = (kind: string, body: unknown) => {
  const data = Buffer.from(JSON.stringify(body));
  const head = Buffer.alloc(5);
  head.write(kind, 0, "ascii");
  head.writeUInt32BE(data.byteLength, 1);
  return Buffer.concat([head, data]);
};
const ok = (stdout: Buffer | string = ""): AgentRun => ({
  exitCode: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
  truncated: false,
  timedOut: false,
  aborted: false,
});

/** The staged-runtime probe's answer: owners, modes and digests as the image stages them. */
function stagedAnswer(tamper?: "digest" | "writable", override: Record<string, string> = {}) {
  const digests = { ...stagedRuntimeDigests(), ...override };
  const names = Object.keys(digests).sort();
  const lines = [
    "0 755 directory .",
    "0 755 directory /opt",
    ...names.map((n) => `0 ${tamper === "writable" ? "666" : "644"} regular file ${n}`),
    ...names.map((n) => `${tamper === "digest" ? "0".repeat(64) : digests[n]}  ${n}`),
  ];
  return `${lines.join("\n")}\n`;
}

function fakeTransport(
  staged = stagedAnswer(),
  applied: AppliedNetwork | null = { mode: "open-public", allowHosts: [] },
) {
  const calls: { method: string; cmd: string[] }[] = [];
  const t: OperationTransport = {
    async run(_h, o: AgentRunOpts) {
      calls.push({ method: "run", cmd: o.cmd });
      if (o.cmd.includes("consume")) return ok(frame("R", { state: "new", generation: "g1" }));
      return ok(frame("R", { events: [] }));
    },
    async runIfRunning(_h, o: AgentRunOpts) {
      calls.push({ method: "runIfRunning", cmd: o.cmd });
      if (o.cmd[0] === "/bin/sh" && o.cmd.includes(RUNTIME_DIR)) return ok(staged);
      return ok(frame("R", {}));
    },
    async execFull(_h, args, _ctl, prefix) {
      calls.push({ method: "execFull", cmd: [...prefix, args.command] });
      return { exitCode: 0, stdout: "ran", stderr: "", truncated: false, timedOut: false };
    },
    async appliedNetwork() {
      calls.push({ method: "appliedNetwork", cmd: [] });
      return applied;
    },
    async killOperation() {
      calls.push({ method: "killOperation", cmd: [] });
    },
  };
  return { t, calls };
}

const scope = (over: Partial<OwnerlessScope> = {}): OwnerlessScope => ({
  operationId: `op-${randomUUID()}`,
  admitBeforeMs: Date.now() + 60_000,
  deviceId: "dev-1",
  rootConversationId: "conv-1",
  profileRevision: 1,
  ceilingRevision: "c1",
  profile: "full-access",
  actor: { accountId: "acc-1", conversationId: "conv-1" },
  tag: "t-1",
  // the kernel's instance scope: the whole filesystem plus the working root, writable
  filesystem: { kind: "scoped", projectRoot: "/workspace", writeRoots: ["/", "/workspace"] },
  network: { kind: "open-public" },
  ...over,
});

describe("support v2", () => {
  it("reports the instance boundary: no restricted filters, no outside, the instance network", async () => {
    const { t, calls } = fakeTransport();
    const ops = createOperations({ transport: t, network: { openPublic: true } });
    expect(await ops.permissionSupport(h, sig())).toEqual({
      version: 2,
      boundary: "instance",
      restricted: null,
      network: { openPublic: true, allowlist: true, perOperationHosts: false },
      outsideSandbox: false,
      background: true,
    });
    // probing never starts the instance, and needs no restricted-runtime probe any more
    expect(calls.every((c) => c.method === "runIfRunning")).toBe(true);
    expect(calls.some((c) => c.cmd.includes("probe"))).toBe(false);
  });

  it("reports no open network where the deployment refuses it", async () => {
    const { t } = fakeTransport();
    const ops = createOperations({ transport: t, network: { openPublic: false } });
    expect((await ops.permissionSupport(h, sig())).network).toEqual({
      openPublic: false,
      allowlist: true,
      perOperationHosts: false,
    });
  });

  it.each(["digest", "writable"] as const)(
    "a staged runtime with a bad %s offers nothing and says why",
    async (tamper) => {
      const { t } = fakeTransport(stagedAnswer(tamper));
      const ops = createOperations({ transport: t, network: { openPublic: true } });
      const support = await ops.permissionSupport(h, sig());
      expect(support).toMatchObject({
        version: 2,
        boundary: "instance",
        restricted: null,
        network: { openPublic: false, allowlist: false, perOperationHosts: false },
        outsideSandbox: false,
        background: false,
      });
      expect(support.unavailableReason).toMatch(/staged/);
    },
  );
});

describe("staged runtime digests against the host SDK", () => {
  const support = async (override: Record<string, string>) => {
    const { t } = fakeTransport(stagedAnswer(undefined, override));
    return createOperations({ transport: t, network: { openPublic: true } }).permissionSupport(
      h,
      sig(),
    );
  };

  it("keeps an instance available with every launcher digest the host SDK accepts", async () => {
    // the launcher released images staged: the staged digest, and for one revision after a
    // promotion the previous one (core drops it at the next runtime change; an earlier launcher
    // on a stub host SDK: runtime-earlier-image.test.ts)
    const accepted = SANDBOX_RUNTIME_SOURCE.accepted["linux-sandbox.py"] ?? [];
    expect(accepted).toContain(stagedRuntimeDigests()["linux-sandbox.py"]);
    for (const digest of accepted) {
      const got = await support({ "linux-sandbox.py": digest });
      expect(got.unavailableReason, digest).toBeUndefined();
      expect(got.background, digest).toBe(true);
    }
  });

  it("offers nothing for an earlier native helper, even one the host SDK still accepts", async () => {
    // a file the agent runs must be exactly the staged one every operation expects
    const staged = stagedRuntimeDigests()["native-files.py"];
    const earlier = SANDBOX_RUNTIME_SOURCE.accepted["native-files.py"]?.filter((d) => d !== staged);
    for (const digest of [...(earlier ?? []), "b".repeat(64)]) {
      const got = await support({ "native-files.py": digest });
      expect(got.background, digest).toBe(false);
      expect(got.unavailableReason, digest).toBe(
        "The staged native-files.py does not match its digest",
      );
    }
  });

  it("offers nothing for a launcher or helper digest the host SDK does not accept", async () => {
    for (const name of ["linux-sandbox.py", "native-files.py", "capybara-operation.py"]) {
      const got = await support({ [name]: "a".repeat(64) });
      expect(got.background, name).toBe(false);
      expect(got.unavailableReason, name).toBe(`The staged ${name} does not match its digest`);
    }
  });
});

describe("operation scopes", () => {
  const ops = (applied?: AppliedNetwork) => {
    const f = fakeTransport(undefined, applied);
    return {
      ...f,
      ops: createOperations({ transport: f.t, network: { openPublic: true } }),
    };
  };

  it("refuses the escalated pair before any effect: an instance has no outside", async () => {
    const { ops: o, calls } = ops();
    const escalated = scope({ filesystem: { kind: "device" }, network: { kind: "environment" } });
    const e = await o.operation(h, escalated, sig()).catch((x: unknown) => x);
    expect(isSandboxPermissionUnsupportedError(e)).toBe(true);
    const b = await o.background
      .start(h, escalated, {
        command: "true",
        timeoutMs: 1000,
        maxOutputBytes: 100,
        signal: sig(),
        taskId: "t1",
        outputPath: "/workspace/.capybara/tasks/t1.out",
        retainUntilMs: Date.now() + 60_000,
      })
      .catch((x: unknown) => x);
    expect(isSandboxPermissionUnsupportedError(b)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses an owner-rules grant before any effect: this device has no owner", async () => {
    const { ops: o, calls } = ops();
    const { filesystem: _f, network: _n, ...base } = scope();
    const owned: SandboxOperationScope = {
      ...base,
      rules: { writeRoots: "instance", privateHosts: [], publicNetwork: "open" },
    };
    const e = await o.operation(h, owned, sig()).catch((x: unknown) => x);
    expect(isSandboxPermissionUnsupportedError(e)).toBe(true);
    const b = await o.background
      .start(h, owned, {
        command: "true",
        timeoutMs: 1000,
        maxOutputBytes: 100,
        signal: sig(),
        taskId: "t1",
        outputPath: "/workspace/.capybara/tasks/t1.out",
        retainUntilMs: Date.now() + 60_000,
      })
      .catch((x: unknown) => x);
    expect(isSandboxPermissionUnsupportedError(b)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses a narrower filesystem grant before any effect: no restricted filters here", async () => {
    const { ops: o, calls } = ops();
    for (const filesystem of [
      { kind: "scoped" as const, projectRoot: "/workspace", writeRoots: ["/workspace"] },
      { kind: "scoped" as const, projectRoot: null, writeRoots: [] },
      { kind: "scoped" as const, projectRoot: "/workspace", writeRoots: ["/workspace", "/tmp"] },
    ]) {
      const e = await o
        .operation(h, scope({ profile: "approve-for-me", filesystem }), sig())
        .catch((x: unknown) => x);
      expect(isSandboxPermissionUnsupportedError(e), JSON.stringify(filesystem)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("takes a writable / as the whole instance: writable roots are also readable", async () => {
    const { ops: o } = ops();
    const filesystem = { kind: "scoped" as const, projectRoot: null, writeRoots: ["/"] };
    await expect(
      o.operation(h, scope({ profile: "approve-for-me", filesystem }), sig()),
    ).resolves.toBeDefined();
  });

  it.each([
    { kind: "open-public" as const },
    { kind: "allowlist" as const, hosts: ["example.com"] },
    { kind: "none" as const },
  ])(
    "runs the whole-instance scope on the instance's own exec ($kind network)",
    async (network) => {
      // the instance applies exactly the operation's network (as the kernel admits it)
      const { ops: o, calls } = ops(
        network.kind === "allowlist"
          ? { mode: "allowlist", allowHosts: [...network.hosts] }
          : { mode: network.kind, allowHosts: [] },
      );
      for (const profile of ["request-approval", "approve-for-me", "full-access"] as const) {
        const op = await o.operation(h, scope({ profile, network }), sig());
        const r = await op.exec({
          command: "echo hi",
          timeoutMs: 1000,
          maxOutputBytes: 100,
          signal: sig(),
        });
        expect(r.stdout).toBe("ran");
      }
      // consumed once each, then the ordinary exec behind the admission prefix; never the launcher
      expect(calls.filter((c) => c.cmd.includes("consume"))).toHaveLength(3);
      expect(calls.filter((c) => c.method === "execFull")).toHaveLength(3);
      expect(calls.some((c) => c.cmd.includes("exec") && c.method === "run")).toBe(false);
    },
  );

  it("never runs the SDK's Linux launcher: native work uses the helper on / (the device kind)", async () => {
    const { ops: o, calls } = ops();
    const stdins: string[] = [];
    const op = await o.operation(h, scope(), sig());
    // the fake records the agent command; native work is "direct" with the device kind
    await op.writeFile("/workspace/a", new TextEncoder().encode("x"), sig()).catch(() => undefined);
    for (const c of calls) stdins.push(c.cmd.join(" "));
    expect(stdins.some((c) => / direct$/.test(c))).toBe(true);
    expect(stdins.some((c) => / (exec|native) capybara-exec /.test(c))).toBe(false);
    // and no code path hands a scope to the launcher (its files lock, filesLockFd, is therefore
    // never needed: the container is the sandbox, no restricted command runs here)
    const source = readFileSync(new URL("../src/operations.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/OPERATION_AGENT, "(exec|native)"/);
    expect(source).not.toMatch(/linux-sandbox|filesLockFd/);
  });
});

describe("the instance's applied network bounds every operation (never widened)", () => {
  const none: AppliedNetwork = { mode: "none", allowHosts: [] };
  const allow = (...hosts: string[]): AppliedNetwork => ({ mode: "allowlist", allowHosts: hosts });
  const open: AppliedNetwork = { mode: "open-public", allowHosts: [] };

  it("admits a scope only when the instance allows nothing beyond it", () => {
    expect(appliedWithin({ kind: "open-public" }, open)).toBe(true);
    expect(appliedWithin({ kind: "open-public" }, allow("a.example.com"))).toBe(true);
    expect(appliedWithin({ kind: "open-public" }, none)).toBe(true);
    expect(
      appliedWithin({ kind: "allowlist", hosts: ["a.example.com"] }, allow("a.example.com")),
    ).toBe(true);
    expect(
      appliedWithin(
        { kind: "allowlist", hosts: ["A.example.com", "b.example.com"] },
        allow("a.example.com"),
      ),
    ).toBe(true);
    expect(appliedWithin({ kind: "allowlist", hosts: ["a.example.com"] }, none)).toBe(true);
    expect(appliedWithin({ kind: "none" }, none)).toBe(true);
    // narrower than the instance: refused
    expect(appliedWithin({ kind: "none" }, allow("a.example.com"))).toBe(false);
    expect(appliedWithin({ kind: "none" }, open)).toBe(false);
    expect(
      appliedWithin(
        { kind: "allowlist", hosts: ["a.example.com"] },
        allow("a.example.com", "b.example.com"),
      ),
    ).toBe(false);
    expect(appliedWithin({ kind: "allowlist", hosts: ["a.example.com"] }, open)).toBe(false);
    // an instance whose network is unknown admits nothing narrower than open-public
    expect(appliedWithin({ kind: "none" }, null)).toBe(false);
    expect(appliedWithin({ kind: "open-public" }, null)).toBe(false);
  });

  it("refuses exec and a background start before consuming anything (native work opens no connection)", async () => {
    const { t, calls } = fakeTransport(undefined, allow("a.example.com"));
    const o = createOperations({ transport: t, network: { openPublic: true } });
    const narrow = scope({ network: { kind: "none" } });
    const op = await o.operation(h, narrow, sig());
    const attempts = [
      op.exec({ command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal: sig() }),
      o.background.start(h, narrow, {
        command: "true",
        timeoutMs: 1000,
        maxOutputBytes: 100,
        signal: sig(),
        taskId: "t1",
        outputPath: "/workspace/.capybara/tasks/t1.out",
        retainUntilMs: Date.now() + 60_000,
      }),
    ];
    for (const attempt of attempts) {
      expect(isSandboxScopeDeniedError(await attempt.catch((x: unknown) => x))).toBe(true);
    }
    expect(calls.some((c) => c.cmd.includes("consume"))).toBe(false);
    expect(calls.some((c) => c.method === "execFull")).toBe(false);
  });
});
