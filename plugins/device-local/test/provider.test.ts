import {
  DeviceOfflineError,
  DeviceRequestNotSentError,
  DialInAnswerTimeoutError,
  FileSystemGoneError,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  isProjectPathRefusedError,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  isSandboxPermissionUnsupportedError,
  isSandboxScopeDeniedError,
  isSandboxScopeValidationError,
  isSandboxWorkUnsettledError,
  isStaleFenceError,
  machineConsentSubject,
  type ProjectPathRefusedError,
  type SandboxExecutionRef,
  SandboxPermissionUnsupportedError,
  signedApprovalRefusalMessage,
  signingKeySubject,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { BindInstanceRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import { describe, expect, it } from "vitest";
import plugin, {
  capped,
  createDeviceLocalProvider,
  EXEC_DEADLINE_MARGIN_MS,
  FRAME_ENVELOPE_BYTES,
  failureOf,
  type LocalDeviceHandle,
  MACHINE_MESSAGE_MAX_CHARS,
  maxReadBytes,
  ON_MACHINE_PREFIX,
  OP_DEADLINE_MS,
  POLICY_REFUSAL_PREFIX,
  PROJECT_REFUSAL_TEXT,
} from "../src/index.js";
import {
  type Answer,
  APPROVAL,
  fakeBinder,
  fakeDialIn,
  fakeLog,
  LIMITS,
  memoryStore,
  ROOTS,
  RULES,
  rejection,
  type SentRequest,
  scopeOf,
  signal,
} from "./fakes.js";

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };

const DEVICE = "dev-1";
const EXEC_RESULT = { exitCode: 0, stdout: "ok", stderr: "", truncated: false, timedOut: false };

/**
 * A machine that answers every protocol 8 operation: `create` with its roots, `bindInstance` by the
 * binder's chain rules, everything else with `answers[op]` (default a null result).
 */
function machine(answers: Partial<Record<string, (req: SentRequest) => Answer>> = {}) {
  const binder = fakeBinder(DEVICE);
  const roots = { current: ROOTS };
  const answer = (req: SentRequest): Answer => {
    const own = answers[req.op];
    if (own) return own(req);
    if (req.op === "create") return { ok: true, result: { roots: roots.current } };
    if (req.op === "bindInstance") return binder.bind(req.args as unknown as BindInstanceRequest);
    if (req.op === "exec") return { ok: true, result: EXEC_RESULT };
    return { ok: true, result: null };
  };
  return { answer, binder, roots };
}

/** A provider over a fake channel to `m`, with an in-memory store. */
function setup(m = machine()) {
  const dial = fakeDialIn(m.answer);
  const { store, rows } = memoryStore();
  const { log, warnings } = fakeLog();
  let clock = 1_000_000;
  const provider = createDeviceLocalProvider({ dialIn: dial.channel, log }, store, {
    now: () => clock++,
  });
  return { provider, dial, store, rows, warnings, m };
}

/** A created instance's handle (the machine answered create and the binding). */
async function created(s: ReturnType<typeof setup>): Promise<LocalDeviceHandle> {
  const h = (await s.provider.create({
    fence: FENCE,
    name: `cap-device-${DEVICE}`,
    limits: LIMITS,
    fileSystem: { id: DEVICE },
    signal: signal(),
  })) as LocalDeviceHandle;
  s.dial.sent.length = 0;
  return h;
}

describe("device-local manifest", () => {
  it("provides device-provider@1 over the capybara-device/8 dial-in protocol", () => {
    expect(plugin.name).toBe("device-local");
    expect(plugin.provides).toEqual(["device-provider@1"]);
    expect(plugin.permissions).toEqual({ dialIn: { protocol: "capybara-device/8" } });
  });

  it("declares concurrent exec, the network allowlist and no session isolation", () => {
    const { provider } = setup();
    expect(provider.concurrentExec).toBe(true);
    expect(provider.networkAllowlist).toBe(true);
    expect(provider.sessionIsolation).toBe(false);
  });
});

describe("the protocol 8 codec", () => {
  const device = { deviceId: DEVICE, orgId: "org-1", handle: null };
  it("waits for the machine to acknowledge a recorded statement without an instance", async () => {
    const s = setup();
    let answer!: (reply: Answer) => void;
    s.dial.state.answer = () =>
      new Promise<Answer>((resolve) => {
        answer = resolve;
      });
    const args = { type: "record", approval: APPROVAL } as const;
    const result = s.provider.deliverSigned?.(device, args, signal());
    expect(s.dial.sent[0]?.body).toEqual({ op: "signed", args });
    const pending = new Promise<string>((resolve) => setImmediate(() => resolve("waiting")));
    await expect(Promise.race([result, pending])).resolves.toBe("waiting");
    answer({ ok: true, result: { applied: false, reason: "revoked" } });
    await expect(result).resolves.toEqual({ applied: false, reason: "revoked" });
  });

  it.each([new DialInAnswerTimeoutError(OP_DEADLINE_MS), new DeviceOfflineError(DEVICE)])(
    "leaves delivery unsettled after $name and accepts an identical redelivery",
    async (error) => {
      const s = setup();
      const args = { type: "record", approval: APPROVAL } as const;
      s.dial.state.answer = () => {
        throw error;
      };
      await expect(s.provider.deliverSigned?.(device, args, signal())).rejects.toBe(error);
      s.dial.state.answer = () => ({ ok: true, result: { applied: true } });
      await expect(s.provider.deliverSigned?.(device, args, signal())).resolves.toEqual({
        applied: true,
      });
      expect(s.dial.sent.map((r) => r.body)).toEqual([
        { op: "signed", args },
        { op: "signed", args },
      ]);
    },
  );

  const consent = machineConsentSubject({ switch: "outside-sandbox" });
  it.each([
    { kind: "machine-consent", subject: consent },
    { kind: "machine-consent-remove", subject: consent },
    {
      kind: "key-add",
      subject: signingKeySubject({
        keyId: "second",
        kind: "app",
        alg: -7,
        publicKeySpki: "AQID",
        clientName: "Phone",
      }),
    },
    { kind: "key-remove", subject: "second" },
  ] as const)("delivers $kind as a record", async ({ kind, subject }) => {
    const s = setup();
    const approval = { ...APPROVAL, statement: { ...APPROVAL.statement, kind, subject } };
    const args = { type: "record", approval } as const;
    s.dial.state.answer = () => ({ ok: true, result: { applied: true } });
    await expect(s.provider.deliverSigned?.(device, args, signal())).resolves.toEqual({
      applied: true,
    });
    expect(s.dial.sent[0]?.body).toEqual({ op: "signed", args });
  });

  it("relays revocations and rejects an invalid signed answer or request", async () => {
    const s = setup();
    const args = { type: "revocations" as const, digests: ["A".repeat(43)] };
    s.dial.state.answer = () => ({ ok: true, result: { applied: true } });
    await expect(s.provider.deliverSigned?.(device, args, signal())).resolves.toEqual({
      applied: true,
    });
    expect(s.dial.sent[0]?.body).toEqual({ op: "signed", args });
    s.dial.state.answer = () => ({ ok: true, result: { applied: true, extra: true } });
    await expect(s.provider.deliverSigned?.(device, args, signal())).rejects.toThrow(
      /invalid answer to signed/,
    );
    await expect(
      s.provider.deliverSigned?.(device, { type: "revocations", digests: [] }, signal()),
    ).rejects.toThrow();
    expect(s.dial.sent).toHaveLength(2);
  });
  it("keeps the signed refusal head on a scope denial", () => {
    const message = signedApprovalRefusalMessage(
      { reason: "rate_limited", kind: "outside-sandbox" },
      "try later",
    );
    const error = failureOf({ kind: "denied", message }, "exec");
    expect(isSandboxScopeDeniedError(error)).toBe(true);
    expect(error.message).toBe(message);
  });
  it("exec relays a protocol 8 exec body and parses the result strictly", async () => {
    const s = setup(
      machine({
        exec: () => ({ ok: true, result: { ...EXEC_RESULT, extra: "dropped" } }),
      }),
    );
    const h = await created(s);
    const scope = scopeOf({ rules: { ...RULES, approvals: [APPROVAL] } });
    const op = await s.provider.operation?.(h, scope, signal());
    const r = await op?.exec({
      command: "ls",
      cwd: ROOTS.workspace,
      timeoutMs: 1000,
      maxOutputBytes: 100,
      signal: signal(),
    });
    expect(r).toEqual(EXEC_RESULT);
    const [req] = s.dial.sent;
    expect(req).toMatchObject({ deviceId: DEVICE, op: "exec", timeoutMs: 1000 + 5000 });
    expect(req?.args).toEqual({
      scope,
      command: "ls",
      cwd: ROOTS.workspace,
      timeoutMs: 1000,
      maxOutputBytes: 100,
    });
    expect(EXEC_DEADLINE_MARGIN_MS).toBe(5000);
  });

  it("a malformed result body throws a ToolError naming the machine, never passes through", async () => {
    const bodies: Answer[] = [
      { ok: "yes", result: EXEC_RESULT },
      { ok: true, result: { ...EXEC_RESULT, exitCode: "0" } },
      { ok: true, result: { ...EXEC_RESULT, stdout: undefined } },
      { ok: false, error: { kind: "nope", message: "x" } },
      "not an object",
    ];
    let next: Answer = null;
    const s = setup(machine({ exec: () => next }));
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    for (const body of bodies) {
      next = body;
      const e = await rejection(
        op?.exec({ command: "ls", timeoutMs: 1000, maxOutputBytes: 100, signal: signal() }) ??
          Promise.resolve(),
      );
      expect(e).toBeInstanceOf(ToolError);
      expect((e as Error).message).toMatch(/^The connected machine sent an invalid answer to exec/);
    }
  });

  it("a read larger than maxReadBytes is cut to what fits one frame before the request", async () => {
    const s = setup(machine({ readFile: () => ({ ok: true, result: null }) }));
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    await op?.readFile(`${ROOTS.workspace}/big`, { maxBytes: 64 * 1024 * 1024, signal: signal() });
    await op?.readFile(`${ROOTS.workspace}/small`, { maxBytes: 10, signal: signal() });
    expect(s.dial.sent.map((r) => r.args.maxBytes)).toEqual([maxReadBytes(16 * 1024 * 1024), 10]);
    expect(maxReadBytes(FRAME_ENVELOPE_BYTES + 4000)).toBe(3000);
    expect(maxReadBytes(FRAME_ENVELOPE_BYTES)).toBe(0);
  });

  it("reads, output reads and tails are sized by the connection's negotiated capacity", async () => {
    const s = setup(
      machine({
        readFile: () => ({ ok: true, result: null }),
        backgroundReadOutput: () => ({ ok: true, result: { unavailable: "lost" } }),
        backgroundTail: () => ({ ok: true, result: { unavailable: "lost" } }),
      }),
    );
    const h = await created(s);
    s.dial.state.capacity = FRAME_ENVELOPE_BYTES + 4000;
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    await op?.readFile(`${ROOTS.workspace}/big`, { maxBytes: 1_000_000, signal: signal() });
    const ref: SandboxExecutionRef = {
      executionId: "exec-1",
      operationId: "operation-1",
      instanceId: DEVICE,
      instanceGeneration: h.generation,
    };
    await s.provider.background?.readOutput(h, ref, {
      offset: 0,
      maxBytes: 65_536,
      signal: signal(),
    });
    await s.provider.background?.tail(h, ref, { maxBytes: 65_536, signal: signal() });
    expect(s.dial.sent.slice(-3).map((r) => r.args.maxBytes)).toEqual([3000, 3000, 3000]);
  });

  it("a write that cannot fit one frame is refused before anything is sent", async () => {
    const s = setup();
    const h = await created(s);
    s.dial.state.capacity = FRAME_ENVELOPE_BYTES + 4000;
    const before = s.dial.sent.length;
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const e = await rejection(
      op?.writeFile(`${ROOTS.workspace}/big`, new Uint8Array(3001), signal()) ?? Promise.resolve(),
    );
    expect(e).toBeInstanceOf(ToolError);
    expect((e as Error).message).toMatch(/too large .* at most 3000/);
    expect(s.dial.sent.length).toBe(before);
  });

  it("no capacity (no machine now) or an unreadable one is the device being offline", async () => {
    const s = setup(machine({ readFile: () => ({ ok: true, result: null }) }));
    const h = await created(s);
    const before = s.dial.sent.length;
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    s.dial.state.capacity = null;
    const a = await rejection(
      op?.readFile(`${ROOTS.workspace}/f`, { maxBytes: 10, signal: signal() }) ?? Promise.resolve(),
    );
    expect(isDeviceOfflineError(a)).toBe(true);
    s.dial.state.capacity = () => {
      throw new Error("redis down");
    };
    const b = await rejection(
      op?.readFile(`${ROOTS.workspace}/f`, { maxBytes: 10, signal: signal() }) ?? Promise.resolve(),
    );
    expect(isDeviceOfflineError(b)).toBe(true);
    expect(((b as Error).cause as Error).message).toBe("redis down");
    expect(s.dial.sent.length).toBe(before);
  });

  it("a request body that is not valid protocol 8 is never sent", async () => {
    const s = setup();
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    await expect(
      op?.readFile("relative/path", { maxBytes: 10, signal: signal() }),
    ).rejects.toThrow();
    expect(s.dial.sent).toEqual([]);
  });

  it("DeviceOfflineError from the channel surfaces as the kernel's offline error", async () => {
    const offline = new DeviceOfflineError(DEVICE);
    const s = setup(
      machine({
        stat: () => {
          throw offline;
        },
      }),
    );
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const e = await rejection(op?.stat(ROOTS.workspace, signal()) ?? Promise.resolve());
    expect(e).toBe(offline);
    expect(isDeviceOfflineError(e)).toBe(true);
    expect((e as DeviceOfflineError).code).toBe("device.offline");
  });

  it("a request the gateway never sent rethrows DeviceRequestNotSentError unchanged", async () => {
    const notSent = new DeviceRequestNotSentError("The machine's connection changed; retry it");
    const s = setup(
      machine({
        exec: () => {
          throw notSent;
        },
        backgroundStatus: () => {
          throw notSent;
        },
      }),
    );
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const e = await rejection(
      op?.exec({ command: "ls", timeoutMs: 100, maxOutputBytes: 10, signal: signal() }) ??
        Promise.resolve(),
    );
    expect(e).toBe(notSent);
    expect(isDeviceRequestNotSent(e)).toBe(true);
    const ref: SandboxExecutionRef = {
      executionId: "e",
      operationId: "operation-1",
      instanceId: DEVICE,
      instanceGeneration: h.generation,
    };
    expect(
      await rejection(s.provider.background?.status(h, ref, signal()) as Promise<unknown>),
    ).toBe(notSent);
  });

  it("maps each typed machine failure to the SDK error the kernel knows", async () => {
    let failure: Record<string, unknown> = { kind: "error", message: "boom" };
    const s = setup(
      machine({
        stat: () => ({ ok: false, error: failure }),
        list: () => ({ ok: false, error: failure }),
        browseScan: () => ({ ok: false, error: failure }),
      }),
    );
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const statError = async (kind: string) => {
      failure = { kind, message: "boom" };
      return rejection(op?.stat(ROOTS.workspace, signal()) ?? Promise.resolve());
    };
    expect(isSandboxScopeDeniedError(await statError("denied"))).toBe(true);
    expect(isSandboxPermissionUnsupportedError(await statError("unsupported"))).toBe(true);
    expect(isSandboxWorkUnsettledError(await statError("unsettled"))).toBe(true);
    expect(isSandboxOperationOutcomeUnknownError(await statError("unknown"))).toBe(true);
    expect(isSandboxScopeValidationError(await statError("invalid"))).toBe(true);
    expect(isSandboxGoneError(await statError("gone"))).toBe(true);
    expect(await statError("fs_gone")).toBeInstanceOf(FileSystemGoneError);
    const policy = await statError("policy");
    expect(policy).toBeInstanceOf(ToolError);
    expect((policy as Error).message).toBe(
      `${POLICY_REFUSAL_PREFIX}boom (the computer never allows this; use another way)`,
    );
    const error = await statError("error");
    expect((error as Error).message).toBe(
      `${ON_MACHINE_PREFIX}boom (check the path or command and retry)`,
    );
    // a policy refusal of a project listing is no longer a refused path: only a code is
    failure = { kind: "policy", message: "another connection's directory" };
    const listPolicy = await rejection(
      op?.list?.(ROOTS.workspace, { limit: 1, signal: signal() }) ?? Promise.resolve(),
    );
    expect(isProjectPathRefusedError(listPolicy)).toBe(false);
    expect(listPolicy).toBeInstanceOf(ToolError);
    // a project_refused outcome refuses that directory with the code's fixed text
    failure = { kind: "project_refused", message: "<b>evil</b>", refusal: "other-connection" };
    const listed = await rejection(
      op?.list?.(ROOTS.workspace, { limit: 1, signal: signal() }) ?? Promise.resolve(),
    );
    expect(isProjectPathRefusedError(listed)).toBe(true);
    expect((listed as ProjectPathRefusedError).reason).toEqual(
      PROJECT_REFUSAL_TEXT["other-connection"],
    );
    // the protocol 6 reach refusal is no refusal a protocol 8 machine gives: an invalid answer
    failure = { kind: "project_refused", message: "outside", refusal: "outside-reach" };
    const reach = await rejection(
      op?.list?.(ROOTS.workspace, { limit: 1, signal: signal() }) ?? Promise.resolve(),
    );
    expect(isProjectPathRefusedError(reach)).toBe(false);
    expect((reach as Error).message).toMatch(/invalid answer to list/);
    failure = { kind: "project_refused", message: "<b>evil</b>", refusal: "other-connection" };
    const browse = await s.provider.browse?.(
      h,
      {
        operationId: "browse-1",
        admitBeforeMs: Date.now() + 30_000,
        deviceId: DEVICE,
        accountId: "owner",
        ceilingRevision: "c",
        readRoots: ["/home/me"],
        tag: "browse",
      },
      signal(),
    );
    expect(
      isProjectPathRefusedError(
        await rejection(browse?.scan("/home/me", { signal: signal() }) ?? Promise.resolve()),
      ),
    ).toBe(true);
  });
});

describe("machine messages", () => {
  it("an operation failure carries at most 2 KB of the machine's message", () => {
    const long = "y".repeat(10_000);
    for (const kind of ["denied", "unsupported", "unknown", "invalid", "gone", "policy", "error"]) {
      const e = failureOf({ kind, message: long } as never, "stat");
      expect(e.message.length, kind).toBeLessThan(MACHINE_MESSAGE_MAX_CHARS + 200);
      expect(e.message).toContain("… (cut)");
    }
  });

  it("a cut never splits a surrogate pair", () => {
    // a pair straddling the limit: its high half would be the last unit kept
    const message = `${"a".repeat(MACHINE_MESSAGE_MAX_CHARS - 1)}😀tail`;
    const cut = capped(message);
    expect(cut).toBe(`${"a".repeat(MACHINE_MESSAGE_MAX_CHARS - 1)}… (cut)`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut)).toBe(false);
    // a pair ending exactly at the limit is kept whole
    const whole = `${"a".repeat(MACHINE_MESSAGE_MAX_CHARS - 2)}😀tail`;
    expect(capped(whole)).toBe(`${"a".repeat(MACHINE_MESSAGE_MAX_CHARS - 2)}😀… (cut)`);
    expect(capped("short")).toBe("short");
  });
});

describe("operations", () => {
  it("prepare and browse relay their prefixed scopes unchanged", async () => {
    const s = setup(
      machine({
        prepareReadFile: () => ({
          ok: true,
          result: { dataB64: Buffer.from("hi").toString("base64"), truncated: false },
        }),
        browseList: () => ({
          ok: true,
          result: { entries: [{ name: "src", isDir: true }], truncated: false },
        }),
      }),
    );
    const h = await created(s);
    const prepScope = {
      operationId: "prep-1",
      deviceId: DEVICE,
      purpose: "skills" as const,
      writeRoots: [ROOTS.skills],
      tag: "prep",
    };
    const prep = await s.provider.prepare?.(h, prepScope, signal());
    const read = await prep?.readFile(`${ROOTS.skills}/a`, { maxBytes: 10, signal: signal() });
    expect(Buffer.from(read?.data ?? []).toString()).toBe("hi");
    await prep?.writeFile(`${ROOTS.skills}/a`, new TextEncoder().encode("yo"), signal());
    const browseScope = {
      operationId: "browse-1",
      admitBeforeMs: Date.now() + 30_000,
      deviceId: DEVICE,
      accountId: "owner",
      ceilingRevision: "c",
      readRoots: ["/home/me"],
      tag: "browse",
    };
    const browse = await s.provider.browse?.(h, browseScope, signal());
    expect(await browse?.list("/home/me", { limit: 5, signal: signal() })).toEqual({
      entries: [{ name: "src", isDir: true }],
      truncated: false,
    });
    expect(s.dial.sent.map((r) => [r.op, r.timeoutMs])).toEqual([
      ["prepareReadFile", OP_DEADLINE_MS],
      ["prepareWriteFile", OP_DEADLINE_MS],
      ["browseList", OP_DEADLINE_MS],
    ]);
    expect(s.dial.sent[0]?.args).toEqual({
      scope: prepScope,
      path: `${ROOTS.skills}/a`,
      maxBytes: 10,
    });
    expect(s.dial.sent[1]?.args).toEqual({
      scope: prepScope,
      path: `${ROOTS.skills}/a`,
      dataB64: Buffer.from("yo").toString("base64"),
    });
    expect(s.dial.sent[2]?.args).toEqual({ scope: browseScope, path: "/home/me", limit: 5 });
  });

  it("rules pass through to the machine unchanged", async () => {
    const s = setup();
    const h = await created(s);
    const run = async (rules: typeof RULES) => {
      const scope = scopeOf({ rules });
      const op = await s.provider.operation?.(h, scope, signal());
      await op?.exec({ command: "true", timeoutMs: 100, maxOutputBytes: 10, signal: signal() });
      await op?.stat(ROOTS.workspace, signal());
      return s.dial.sent.slice(-2).map((r) => r.args);
    };
    for (const rules of [
      RULES,
      { ...RULES, writeRoots: ["/home/me"], privateHosts: [] },
      // an approved call outside the sandbox: this call only, sent as the kernel decided it
      { ...RULES, outsideSandbox: true as const },
    ]) {
      for (const args of await run(rules)) {
        expect((args.scope as { rules: unknown }).rules).toEqual(rules);
        // no limits or network of its own beside the rules: the machine reads only the rules
        expect(args).not.toHaveProperty("limits");
        expect(args.scope).not.toHaveProperty("network");
        expect(args.scope).not.toHaveProperty("filesystem");
      }
    }
  });

  it("a scope without owner rules is the kernel's scope error, refused before anything is sent", async () => {
    const s = setup();
    const h = await created(s);
    const bad = [
      // the form of a device without an owner
      {
        ...scopeOf(),
        rules: undefined,
        filesystem: { kind: "device" },
        network: { kind: "open-public" },
      },
      scopeOf({ rules: { ...RULES, writeRoots: "instance" } }),
      scopeOf({ rules: { ...RULES, publicNetwork: { allowlist: ["example.com"] } } }),
    ];
    for (const scope of bad) {
      const op = rejection(
        s.provider.operation?.(h, scope as never, signal()) ?? Promise.resolve(),
      );
      expect(isSandboxScopeValidationError(await op), JSON.stringify(scope.rules)).toBe(true);
      const start = rejection(
        s.provider.background?.start(h, scope as never, {
          command: "true",
          timeoutMs: 100,
          maxOutputBytes: 10,
          signal: signal(),
          taskId: "t",
          outputPath: `${ROOTS.workspace}/t.out`,
          retainUntilMs: Date.now() + 60_000,
          instanceGeneration: h.generation,
        }) ?? Promise.resolve(),
      );
      expect(isSandboxScopeValidationError(await start)).toBe(true);
    }
    expect(s.dial.sent).toEqual([]);
  });

  it("exec passes the machine's private-network report on unchanged", async () => {
    const report = { asks: ["db.corp:5432"], privateAccess: ["10.0.0.4:6379"] };
    const s = setup(
      machine({ exec: () => ({ ok: true, result: { ...EXEC_RESULT, network: report } }) }),
    );
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const r = await op?.exec({
      command: "curl",
      timeoutMs: 100,
      maxOutputBytes: 100,
      signal: signal(),
    });
    expect(r?.network).toEqual(report);
  });

  it("an exec result without a network report gains none", async () => {
    const s = setup();
    const h = await created(s);
    const op = await s.provider.operation?.(h, scopeOf(), signal());
    const r = await op?.exec({
      command: "true",
      timeoutMs: 100,
      maxOutputBytes: 10,
      signal: signal(),
    });
    expect(r?.network).toBeUndefined();
  });

  it("an aborted operation sends nothing", async () => {
    const s = setup();
    const h = await created(s);
    const ac = new AbortController();
    const op = await s.provider.operation?.(h, scopeOf(), ac.signal);
    ac.abort(new Error("run aborted"));
    await expect(
      op?.exec({ command: "true", timeoutMs: 100, maxOutputBytes: 10, signal: signal() }),
    ).rejects.toThrow("run aborted");
    expect(s.dial.sent).toEqual([]);
  });

  it("background: start keeps the kernel's generation off the wire; reads and tails are bounded", async () => {
    const ref = (generation: string): SandboxExecutionRef => ({
      executionId: "exec-1",
      operationId: "operation-1",
      instanceId: DEVICE,
      instanceGeneration: generation,
    });
    let readAnswer: Answer = null;
    const s = setup(
      machine({
        backgroundStart: (req) => ({
          ok: true,
          result: ref(String((req.args.scope as { operationId: string }) && "1000000")),
        }),
        backgroundReadOutput: () => readAnswer,
        backgroundTail: () => ({
          ok: true,
          result: { dataB64: Buffer.from("tail").toString("base64"), truncated: true },
        }),
        backgroundStop: () => ({ ok: true, result: { outcome: "stopped" } }),
        backgroundStatus: () => ({ ok: true, result: { state: "running" } }),
      }),
    );
    const h = await created(s);
    const scope = scopeOf();
    const started = await s.provider.background?.start(h, scope, {
      command: "sleep 100",
      timeoutMs: 60_000,
      maxOutputBytes: 1000,
      signal: signal(),
      taskId: "task-1",
      outputPath: `${ROOTS.workspace}/task.out`,
      retainUntilMs: scope.admitBeforeMs + 1000,
      instanceGeneration: "kernel-generation",
    });
    expect(started).toEqual(ref("1000000"));
    const start = s.dial.sent[0];
    expect(start?.timeoutMs).toBe(60_000 + EXEC_DEADLINE_MARGIN_MS);
    expect(start?.args).not.toHaveProperty("instanceGeneration");
    expect(start?.args).toMatchObject({ taskId: "task-1", scope: { rules: RULES } });
    expect(start?.args).not.toHaveProperty("limits");
    const r = ref("1000000");
    readAnswer = {
      ok: true,
      result: {
        dataB64: Buffer.from("abc").toString("base64"),
        offset: 10,
        nextOffset: 13,
        totalBytes: 13,
      },
    };
    const out = await s.provider.background?.readOutput(h, r, {
      offset: 10,
      maxBytes: 1_000_000,
      signal: signal(),
    });
    expect(out).toMatchObject({ offset: 10, nextOffset: 13, totalBytes: 13 });
    expect(Buffer.from((out as { data: Uint8Array }).data).toString()).toBe("abc");
    expect(s.dial.sent.at(-1)?.args).toEqual({ ref: r, offset: 10, maxBytes: 65_536 });
    // a range the request did not ask for is refused, never passed on
    readAnswer = {
      ok: true,
      result: {
        dataB64: Buffer.from("abc").toString("base64"),
        offset: 0,
        nextOffset: 3,
        totalBytes: 13,
      },
    };
    expect(
      await rejection(
        s.provider.background?.readOutput(h, r, {
          offset: 10,
          maxBytes: 100,
          signal: signal(),
        }) as Promise<unknown>,
      ),
    ).toBeInstanceOf(ToolError);
    readAnswer = { ok: true, result: { unavailable: "expired" } };
    expect(
      await s.provider.background?.readOutput(h, r, { offset: 0, maxBytes: 10, signal: signal() }),
    ).toEqual({ unavailable: "expired" });
    const tail = await s.provider.background?.tail(h, r, { maxBytes: 4, signal: signal() });
    expect(tail).toMatchObject({ truncated: true });
    expect(await s.provider.background?.status(h, r, signal())).toEqual({ state: "running" });
    expect(await s.provider.background?.stop(h, r, { graceMs: 100, signal: signal() })).toEqual({
      outcome: "stopped",
    });
  });

  it("background: status and stop answers carry the machine's merge results through", async () => {
    const merge = {
      dropped: [`${ROOTS.workspace}/a.txt`],
      droppedCount: 3,
      conflicts: [`${ROOTS.workspace}/b.txt`],
      conflictCount: 1,
      mergeError: "merge failed",
    };
    const s = setup(
      machine({
        backgroundStatus: () => ({
          ok: true,
          result: { state: "exited", exitCode: 0, timedOut: false, ...merge },
        }),
        backgroundStop: () => ({ ok: true, result: { outcome: "stopped", ...merge } }),
      }),
    );
    const h = await created(s);
    const ref: SandboxExecutionRef = {
      executionId: "exec-1",
      operationId: "operation-1",
      instanceId: DEVICE,
      instanceGeneration: h.generation,
    };
    expect(await s.provider.background?.status(h, ref, signal())).toEqual({
      state: "exited",
      exitCode: 0,
      timedOut: false,
      ...merge,
    });
    expect(await s.provider.background?.stop(h, ref, { graceMs: 100, signal: signal() })).toEqual({
      outcome: "stopped",
      ...merge,
    });
  });

  it("with no binding, every call on a handle but a stop is gone before anything is sent", async () => {
    const s = setup(
      machine({ backgroundStop: () => ({ ok: true, result: { outcome: "stopped" } }) }),
    );
    const h = await created(s);
    s.rows.delete(DEVICE);
    const ref: SandboxExecutionRef = {
      executionId: "exec-1",
      operationId: "operation-1",
      instanceId: DEVICE,
      instanceGeneration: h.generation,
    };
    const gone = async (p: Promise<unknown> | undefined) =>
      expect(isSandboxGoneError(await rejection(p as Promise<unknown>))).toBe(true);
    await gone(s.provider.operation?.(h, scopeOf(), signal()));
    await gone(s.provider.background?.status(h, ref, signal()));
    await gone(
      s.provider.background?.readOutput(h, ref, { offset: 0, maxBytes: 10, signal: signal() }),
    );
    await gone(s.provider.background?.tail(h, ref, { maxBytes: 10, signal: signal() }));
    expect(s.dial.sent).toEqual([]);
    expect(await s.provider.background?.stop(h, ref, { graceMs: 10, signal: signal() })).toEqual({
      outcome: "stopped",
    });
    expect(s.dial.ops()).toEqual(["backgroundStop"]);
  });

  it("revokeOperation relays the exact operation reference", async () => {
    const s = setup();
    const h = await created(s);
    const ref = { operationId: "operation-1", admitBeforeMs: Date.now() + 1000 };
    await s.provider.revokeOperation?.(h, ref, signal());
    expect(s.dial.sent).toMatchObject([{ op: "revokeOperation", args: { ref } }]);
  });

  it("the raw methods refuse before anything is sent and kill nothing", async () => {
    const s = setup();
    const h = await created(s);
    const refused = [
      s.provider.exec(h, {
        command: "ls",
        timeoutMs: 1000,
        maxOutputBytes: 10,
        tag: "t",
        actor: { accountId: "a", conversationId: "c" },
        signal: signal(),
      }),
      s.provider.readFile(h, `${ROOTS.workspace}/a`, { maxBytes: 10, signal: signal() }),
      s.provider.writeFile(h, `${ROOTS.workspace}/a`, new Uint8Array([1]), signal()),
      s.provider.stat(h, ROOTS.workspace, signal()),
      s.provider.list?.(h, ROOTS.workspace, { limit: 10, signal: signal() }),
      s.provider.scan?.(h, ROOTS.workspace, { signal: signal() }),
    ];
    for (const r of await Promise.allSettled(refused)) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(SandboxPermissionUnsupportedError);
    }
    await s.provider.killAll(h, signal());
    await s.provider.killTagged(h, ["t"], signal());
    expect(s.dial.sent).toEqual([]);
  });
});

describe("lifecycle", () => {
  it("createFileSystem returns the device id without asking the machine (offline too)", async () => {
    const s = setup();
    s.dial.state.online = false;
    expect(
      await s.provider.createFileSystem({
        name: `cap-device-${DEVICE}`,
        limits: LIMITS,
        signal: signal(),
      }),
    ).toEqual({ id: DEVICE });
    await expect(
      s.provider.createFileSystem({ name: "cap-legacy", limits: LIMITS, signal: signal() }),
    ).rejects.toThrow("not a device name");
    expect(s.dial.sent).toEqual([]);
  });

  it("create binds the committed generation before returning", async () => {
    const s = setup();
    const h = (await s.provider.create({
      fence: FENCE,
      name: `cap-device-${DEVICE}`,
      limits: LIMITS,
      fileSystem: { id: DEVICE },
      signal: signal(),
    })) as LocalDeviceHandle;
    expect(s.dial.ops()).toEqual(["create", "bindInstance"]);
    expect(s.dial.sent[0]).toMatchObject({ args: { limits: LIMITS }, timeoutMs: OP_DEADLINE_MS });
    const binding = s.rows.get(DEVICE);
    expect(binding).toMatchObject({ status: "installed", generation: h.generation });
    expect(s.dial.sent[1]?.args).toEqual({
      instanceId: DEVICE,
      instanceGeneration: h.generation,
      bindingId: binding?.bindingId,
      expectedPreviousGeneration: null,
    });
    expect(h).toEqual({ id: DEVICE, roots: ROOTS, limits: LIMITS, generation: h.generation });
    // the next instance names this one as its previous
    const next = (await s.provider.create({
      fence: FENCE,
      name: `cap-device-${DEVICE}`,
      limits: LIMITS,
      fileSystem: { id: DEVICE },
      signal: signal(),
    })) as LocalDeviceHandle;
    expect(BigInt(next.generation)).toBeGreaterThan(BigInt(h.generation));
    expect(s.dial.sent.at(-1)?.args.expectedPreviousGeneration).toBe(h.generation);
  });

  it("create refuses an instance name of another file system and a machine that will not bind", async () => {
    const s = setup(
      machine({
        bindInstance: () => ({ ok: false, error: { kind: "unsupported", message: "old" } }),
      }),
    );
    await expect(
      s.provider.create({
        fence: FENCE,
        name: "cap-device-other",
        limits: LIMITS,
        fileSystem: { id: DEVICE },
        signal: signal(),
      }),
    ).rejects.toThrow("does not belong");
    const e = await rejection(
      s.provider.create({
        fence: FENCE,
        name: `cap-device-${DEVICE}`,
        limits: LIMITS,
        fileSystem: { id: DEVICE },
        signal: signal(),
      }),
    );
    expect(isSandboxPermissionUnsupportedError(e)).toBe(true);
    // committed, never installed: the generation attests nothing
    expect(s.rows.get(DEVICE)?.status).toBe("awaiting-device");
  });

  it("create and resume need the machine online", async () => {
    const offline = new DeviceOfflineError(DEVICE);
    const m = machine();
    const s = setup({
      ...m,
      answer: (req) => {
        if (!s.dial.state.online) throw offline;
        return m.answer(req);
      },
    });
    const h = await created(s);
    s.dial.state.online = false;
    expect(
      isDeviceOfflineError(
        await rejection(
          s.provider.create({
            fence: FENCE,
            name: `cap-device-${DEVICE}`,
            limits: LIMITS,
            fileSystem: { id: DEVICE },
            signal: signal(),
          }),
        ),
      ),
    ).toBe(true);
    expect(isDeviceOfflineError(await rejection(s.provider.resume(h, signal())))).toBe(true);
    s.dial.state.online = true;
    expect(await s.provider.resume(h, signal())).toBe("resumed");
  });

  it("resume ends the generation's background work, then re-verifies its identical binding", async () => {
    const s = setup();
    const h = await created(s);
    const binding = s.rows.get(DEVICE);
    expect(await s.provider.resume(h, signal())).toBe("resumed");
    expect(s.dial.ops()).toEqual(["create", "bindInstance"]);
    expect(s.dial.sent[1]?.args).toEqual({
      instanceId: DEVICE,
      instanceGeneration: h.generation,
      bindingId: binding?.bindingId,
      expectedPreviousGeneration: null,
    });
    expect(s.rows.get(DEVICE)).toEqual(binding);
  });

  it("resume answers gone when the instance can never be the machine's again", async () => {
    const s = setup();
    const h = await created(s);
    // a handle this provider did not make
    expect(await s.provider.resume({ id: DEVICE }, signal())).toBe("gone");
    // a new login into another directory or mode
    s.m.roots.current = { ...ROOTS, workspace: "/home/me/other/workspace" };
    expect(await s.provider.resume(h, signal())).toBe("gone");
    s.m.roots.current = ROOTS;
    // the program restarted with another runtime: the identical binding is refused
    s.m.binder.runtime = { ...s.m.binder.runtime, runtimeHash: "d".repeat(64) };
    expect(await s.provider.resume(h, signal())).toBe("gone");
    // the recreate binds a new generation, which then resumes
    const next = await created(s);
    expect(await s.provider.resume(next, signal())).toBe("resumed");
    // the old handle names a generation that is no longer the device's binding
    expect(await s.provider.resume(h, signal())).toBe("gone");
  });

  it("resume answers gone at once, with no machine round trip, when the machine came back without the binding", async () => {
    const s = setup();
    const h = await created(s);
    const b = s.rows.get(DEVICE);
    if (!b) throw new Error("no binding");
    // a hello that did not attest the installed generation (the program restarted unbound, e.g.
    // upgraded to another runtime) marked it unattested
    s.rows.set(DEVICE, { ...b, unattested: true });
    const before = s.dial.sent.length;
    expect(await s.provider.resume(h, signal())).toBe("gone");
    expect(s.dial.sent.length).toBe(before);
  });

  it("resume keeps transient binding failures as errors", async () => {
    let failure: unknown;
    const m = machine();
    const s = setup({
      ...m,
      answer: (req) => {
        if (req.op === "bindInstance" && failure !== undefined) {
          if (failure instanceof Error) throw failure;
          return failure;
        }
        return m.answer(req);
      },
    });
    const h = await created(s);
    failure = new DeviceRequestNotSentError("not sent");
    expect(isDeviceRequestNotSent(await rejection(s.provider.resume(h, signal())))).toBe(true);
    failure = { ok: false, error: { kind: "unsettled", message: "older work runs" } };
    expect(isSandboxWorkUnsettledError(await rejection(s.provider.resume(h, signal())))).toBe(true);
    failure = { ok: false, error: { kind: "denied", message: "chain refused" } };
    expect(await s.provider.resume(h, signal())).toBe("gone");
  });

  it("suspend and destroy end the generation's work on a connected machine", async () => {
    const s = setup();
    const h = await created(s);
    await s.provider.suspend(h, signal());
    await s.provider.destroy(h, signal(), null);
    expect(s.dial.sent.map((r) => [r.op, r.args])).toEqual([
      ["create", { limits: LIMITS }],
      ["create", { limits: LIMITS }],
    ]);
  });

  it("an older handle's suspend or destroy leaves the live generation's work running", async () => {
    const s = setup();
    const old = await created(s);
    const live = await created(s);
    expect(live.generation).not.toBe(old.generation);
    await s.provider.suspend(old, signal());
    await s.provider.destroy(old, signal(), null);
    // a handle with no stored binding at all reaches nothing either
    await s.provider.destroy({ ...live, id: "dev-other" }, signal(), null);
    expect(s.dial.sent).toEqual([]);
    await s.provider.suspend(live, signal());
    expect(s.dial.ops()).toEqual(["create"]);
  });

  it("suspend, destroy and the file system cleanup never fail while offline or on a machine error", async () => {
    let refuse = false;
    const m = machine({
      create: () =>
        refuse
          ? { ok: false, error: { kind: "error", message: "x" } }
          : { ok: true, result: { roots: ROOTS } },
    });
    const s = setup(m);
    const h = await created(s);
    refuse = true;
    await s.provider.suspend(h, signal());
    await s.provider.destroy(h, signal(), null);
    expect(s.warnings.map((w) => w.msg)).toEqual([
      "could not end the device's work on its machine at suspend",
      "could not end the device's work on its machine at destroy",
    ]);
    s.dial.sent.length = 0;
    s.dial.state.online = false;
    await s.provider.suspend(h, signal());
    await s.provider.destroy(h, signal(), null);
    await s.provider.destroyByName(`cap-device-${DEVICE}`, signal(), null);
    await s.provider.destroyFileSystem({ id: DEVICE }, signal());
    await s.provider.destroyFileSystemByName(`cap-device-${DEVICE}`, signal());
    await s.provider.destroyFileSystemByName("cap-legacy-conversation", signal());
    expect(s.dial.sent).toEqual([]);
  });

  it("the file system cleanup never reaches a connected machine; an abort still fails", async () => {
    const s = setup();
    await s.provider.destroyFileSystem({ id: DEVICE }, signal());
    await s.provider.destroyFileSystemByName(`cap-device-${DEVICE}`, signal());
    await s.provider.destroyByName(`cap-device-${DEVICE}`, signal(), null);
    expect(s.dial.sent).toEqual([]);
    const h: LocalDeviceHandle = { id: DEVICE, roots: ROOTS, limits: LIMITS, generation: "1" };
    await expect(s.provider.suspend(h, AbortSignal.abort(new Error("lease lost")))).rejects.toThrow(
      "lease lost",
    );
  });
});

describe("update (device update fencing)", () => {
  const WIDER = {
    ...LIMITS,
    network: { kind: "allowlist" as const, hosts: ["example.com", "example.org"] },
  };

  it("stores a widening with the raised token and answers updated, without a machine call", async () => {
    const s = setup();
    const h = await created(s);
    expect(s.rows.get(DEVICE)).toMatchObject({ limits: LIMITS, fenceToken: FENCE.token });
    expect(await s.provider.update?.(h, WIDER, signal(), { token: 3 })).toBe("updated");
    expect(s.rows.get(DEVICE)).toMatchObject({ limits: WIDER, fenceToken: 3 });
    expect(s.dial.sent).toEqual([]);
    // the same limits again with the same token: safe, still updated
    expect(await s.provider.update?.(h, WIDER, signal(), { token: 3 })).toBe("updated");
  });

  it("refuses a token lower than the stored one and changes nothing", async () => {
    const s = setup();
    const h = await created(s);
    await s.provider.update?.(h, WIDER, signal(), { token: 5 });
    const before = structuredClone(s.rows.get(DEVICE));
    const e = await rejection(
      s.provider.update?.(h, { ...LIMITS, network: { kind: "open-public", hosts: [] } }, signal(), {
        token: 4,
      }) as Promise<unknown>,
    );
    expect(isStaleFenceError(e)).toBe(true);
    expect((e as { current?: number }).current).toBe(5);
    expect(s.rows.get(DEVICE)).toEqual(before);
  });

  it("answers recreate for a narrowing, keeping the limits but raising the token", async () => {
    const s = setup();
    const h = await created(s);
    const narrower = { ...LIMITS, network: { kind: "allowlist" as const, hosts: [] } };
    expect(await s.provider.update?.(h, narrower, signal(), { token: 2 })).toBe("recreate");
    expect(s.rows.get(DEVICE)).toMatchObject({ limits: LIMITS, fenceToken: 2 });
    // the token a recreate answer stored still refuses an older holder
    expect(
      isStaleFenceError(
        await rejection(s.provider.update?.(h, WIDER, signal(), FENCE) as Promise<unknown>),
      ),
    ).toBe(true);
  });

  it("decides on the network alone: a widening with new resources is updated and stores them", async () => {
    const s = setup();
    const h = await created(s);
    const resized = { ...WIDER, cpu: 4, memoryMb: 4096 };
    expect(await s.provider.update?.(h, resized, signal(), { token: 2 })).toBe("updated");
    expect(s.rows.get(DEVICE)?.limits).toEqual(resized);
    // resources alone, same network: updated too
    expect(await s.provider.update?.(h, { ...resized, cpu: 1 }, signal(), { token: 2 })).toBe(
      "updated",
    );
  });

  it("allowlist to open-public is a widening; open-public to an allowlist recreates", async () => {
    const s = setup();
    const h = await created(s);
    const open = { ...LIMITS, network: { kind: "open-public" as const, hosts: [] } };
    expect(await s.provider.update?.(h, open, signal(), { token: 2 })).toBe("updated");
    expect(s.rows.get(DEVICE)?.limits).toEqual(open);
    expect(await s.provider.update?.(h, WIDER, signal(), { token: 2 })).toBe("recreate");
    expect(s.rows.get(DEVICE)?.limits).toEqual(open);
  });

  it("a create without a fence (an older kernel) compares nothing and stores 0", async () => {
    const s = setup();
    const h = await created(s);
    await s.provider.update?.(h, WIDER, signal(), { token: 9 });
    const next = (await s.provider.create({
      fence: undefined as unknown as { token: number },
      name: `cap-device-${DEVICE}`,
      limits: LIMITS,
      fileSystem: { id: DEVICE },
      signal: signal(),
    })) as LocalDeviceHandle;
    expect(s.rows.get(DEVICE)).toMatchObject({
      generation: next.generation,
      limits: LIMITS,
      fenceToken: 0,
    });
  });

  it("answers recreate without a fence (an older kernel) and gone for a replaced generation", async () => {
    const s = setup();
    const h = await created(s);
    expect(
      await s.provider.update?.(h, WIDER, signal(), undefined as unknown as { token: number }),
    ).toBe("recreate");
    expect(s.rows.get(DEVICE)?.limits).toEqual(LIMITS);
    await created(s);
    expect(
      isSandboxGoneError(
        await rejection(s.provider.update?.(h, WIDER, signal(), FENCE) as Promise<unknown>),
      ),
    ).toBe(true);
  });

  it("create and destroy refuse a stale holder, leaving the machine and the binding alone", async () => {
    const s = setup();
    const h = await created(s);
    await s.provider.update?.(h, WIDER, signal(), { token: 7 });
    const before = structuredClone(s.rows.get(DEVICE));
    const stale = { token: 6 };
    expect(
      isStaleFenceError(
        await rejection(
          s.provider.create({
            fence: stale,
            name: `cap-device-${DEVICE}`,
            limits: LIMITS,
            fileSystem: { id: DEVICE },
            signal: signal(),
          }),
        ),
      ),
    ).toBe(true);
    expect(isStaleFenceError(await rejection(s.provider.destroy(h, signal(), stale)))).toBe(true);
    expect(s.dial.sent).toEqual([]);
    expect(s.rows.get(DEVICE)).toEqual(before);
    // the current holder (equal token) passes
    await s.provider.destroy(h, signal(), { token: 7 });
    expect(s.dial.ops()).toEqual(["create"]);
  });

  it("resume uses the stored limits, not the handle's", async () => {
    const s = setup();
    const h = await created(s);
    await s.provider.update?.(h, WIDER, signal(), { token: 2 });
    expect(await s.provider.resume(h, signal())).toBe("resumed");
    expect(s.dial.sent[0]).toMatchObject({ op: "create", args: { limits: WIDER } });
  });
});
