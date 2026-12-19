import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLOCK_SKEW_MS,
  deviceExecTag,
  isDeviceReplacementRequired,
  isDeviceRequestNotSent,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxScopeDeniedError,
  type Logger,
  OPEN_PUBLIC_DENIED_CIDRS,
} from "@capybara-hq/plugin-sdk";
import { type FakeE2BCall, type FakeE2BServer, startFakeE2B } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { envdStart } from "../src/e2b-api.js";
import {
  createE2BSandbox,
  type E2BSandboxConfig,
  execArgs,
  IN_SANDBOX_GRACE_SECONDS,
  METADATA_NAME,
  publishedImage,
  templateAlias,
} from "../src/index.js";
import {
  ACTOR,
  instanceRules,
  limits,
  newExecTag,
  type ShortProvider,
  shortShapes,
} from "./call-shapes.js";
import { historyDatabase } from "./database.js";
import { networkUpdateAt, networkUpdates, proxyOf } from "./fake-e2b-proxy.js";
import { fakeHardening, fakeSystemPath, STOCK_PAM_SU, STOCK_PASSWD } from "./system-path.js";

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };

/** The system PATH of the fake E2B (shims and this machine's tools). */
const systemPath = fakeSystemPath();

/**
 * The records directory of the commands (the real one is under /var/lib, not writable here). A path
 * under /tmp: the fake E2B maps absolute paths it is given as arguments into the sandbox's root,
 * while the supervisor script, which carries its directory inside its text, uses it as it is.
 */
const backgroundDir = `/tmp/.capybara-bg-test-${randomUUID()}`;

/**
 * device-provider@2 on E2B, against the fake E2B (startFakeE2B of @capybara-hq/testing: control plane API +
 * envd, commands run on this machine): one E2B sandbox per device, kept by pausing it without
 * memory; template auto-build; gone / plain errors; exec output / timeout / abort kills; file reads
 * and writes, /skills written as root; the network policy mapping (open-public = internet access
 * with the private, loopback, CGNAT and link-local ranges denied).
 */

/**
 * The `denyOut` of open-public: every IPv4 range the SDK closes in open-public mode
 * (`OPEN_PUBLIC_DENIED_CIDRS`), except `0.0.0.0/8`, which E2B rejects as invalid, plus the IPv6
 * loopback, link-local and unique-local ranges (E2B rejects `::/0`; the microVM has no IPv6 route).
 */
const OPEN_DENIED = [
  ...OPEN_PUBLIC_DENIED_CIDRS.filter((c) => !c.includes(":") && c !== "0.0.0.0/8"),
  "fc00::/7",
  "fe80::/10",
  "::1/128",
];

const enc = new TextEncoder();
const dec = new TextDecoder();
const sig = () => AbortSignal.timeout(20_000);
const barrier = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const sbxName = () => `cap-device-${randomUUID()}`;
/** The image the template is built from in these tests, and its alias. */
const IMAGE = publishedImage("0.0.0-test.1");
const ALIAS = templateAlias(IMAGE);
/** The holder tag and actor every exec carries. */
const who = () => ({ tag: newExecTag(), actor: ACTOR });
/** Whether a host process still exists. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A file system plus an instance attached to it (what the kernel does before first use). */
const provision = async (s: ShortProvider, l = limits(), name: string = sbxName()) => {
  const fileSystem = await s.createFileSystem({ name, limits: l, signal: sig() });
  return s.create({ fence: FENCE, name, limits: l, fileSystem, signal: sig() });
};

/** Start 请求里的 process 字段。 */
const procOf = (c: FakeE2BCall | undefined) =>
  (c?.body as { process?: { cwd?: string; args?: string[] } } | undefined)?.process;

const argsOf = (c: FakeE2BCall) => (procOf(c)?.args ?? []).join(" ");

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe("device-e2b (fake E2B)", { timeout: 20_000 }, () => {
  const db = historyDatabase();
  let fake: FakeE2BServer;
  let netProxy: Awaited<ReturnType<typeof proxyOf>>;
  let warns: string[];
  const warnFields: (Record<string, unknown> | undefined)[] = [];
  let sbx: ShortProvider;
  let cfg: E2BSandboxConfig;

  const make = (
    over: Partial<E2BSandboxConfig> = {},
    server: FakeE2BServer = fake,
    database: () => ReturnType<typeof db> = db,
    path = systemPath,
    hardening = fakeHardening(),
    // the fence tests below expect an outstanding PUT to refuse at once
    networkBusyWaitMs = 0,
  ) => {
    const log: Logger = {
      info: () => undefined,
      warn: (m, f) => {
        warns.push(m);
        warnFields.push(f);
      },
      error: () => undefined,
    };
    return shortShapes(
      createE2BSandbox(
        { ...cfg, apiUrl: server === fake ? netProxy.url : server.url, ...over },
        { db: database, fetch, log },
        { envdUrl: server.url, hardening, systemPath: path, backgroundDir, networkBusyWaitMs },
      ),
    );
  };

  beforeAll(async () => {
    fake = await startFakeE2B();
    netProxy = await proxyOf(fake, () => undefined);
    cfg = {
      apiKey: fake.apiKey,
      apiUrl: fake.url,
      domain: "e2b.app",
      template: "capybara-sandbox",
      defaultImage: IMAGE,
      timeoutSeconds: 3600,
      domainAllowlist: true,
    };
  });
  afterAll(async () => {
    rmSync(backgroundDir, { recursive: true, force: true });
    await netProxy?.close();
    await fake?.close();
  });
  afterEach(() => {
    warns = [];
  });
  warns = [];

  /** The processes running in a fake VM, without the hardening that precedes every command. */
  const workOf = (id: string) =>
    fake.running(id).filter((p) => !p.args.includes("capybara-harden"));

  const createdBody = (server: FakeE2BServer = fake) => {
    const c = server.calls.filter((x) => x.method === "POST" && x.path === "/v2/sandboxes").at(-1);
    return c?.body as Record<string, unknown>;
  };
  const pauseBodies = (id: string, server: FakeE2BServer = fake) =>
    server.calls.filter((x) => x.path === `/sandboxes/${id}/pause`).map((x) => x.body);

  describe("VM hardening (E2B's sudo user)", () => {
    const pausesSince = (from: number, id: string) =>
      fake.calls.slice(from).filter((c) => c.path === `/sandboxes/${id}/pause`).length;
    const starts = (from: number, id: string) =>
      fake.calls
        .slice(from)
        .filter((c) => c.path === "/process.Process/Start" && c.sandboxId === id);
    const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

    it("locks the accounts, sudoers and PAM as root before the first sandbox-user command", async () => {
      const hard = fakeHardening();
      const s = make({}, fake, db, systemPath, hard);
      const name = sbxName();
      const fileSystem = await s.createFileSystem({ name, limits: limits(), signal: sig() });
      const from = fake.calls.length;
      const h = await s.create({ fence: FENCE, name, limits: limits(), fileSystem, signal: sig() });
      await s.exec(h, {
        ...who(),
        command: "true",
        timeoutMs: 5000,
        maxOutputBytes: 100,
        signal: sig(),
      });
      const all = starts(from, h.id);
      const first = all.findIndex((c) => c.user !== "root");
      const harden = all.findIndex((c) => argsOf(c).includes("capybara-harden"));
      expect(harden).toBeGreaterThanOrEqual(0);
      expect(all[harden]?.user).toBe("root");
      expect(first).toBeGreaterThan(harden);
      expect(read(hard.root, "etc/shadow")).toMatch(/^root:!:/m);
      expect(read(hard.root, "etc/shadow")).toMatch(/^user:!:/m);
      expect(read(hard.root, "etc/passwd")).toMatch(
        /^user:x:1101:1101::\/home\/user:\/usr\/sbin\/nologin$/m,
      );
      expect(read(hard.root, "etc/passwd")).toMatch(
        /^sandbox:x:1000:1000::\/workspace:\/bin\/bash$/m,
      );
      expect(read(hard.root, "etc/group")).toMatch(/^sudo:x:27:$/m);
      expect(read(hard.root, "etc/gshadow")).toMatch(/^sudo:\*::$/m);
      expect(read(hard.root, "etc/sudoers")).not.toMatch(/NOPASSWD/);
      expect(read(hard.root, "etc/sudoers")).toMatch(/^@includedir \/etc\/sudoers.d$/m);
      expect(read(hard.root, "etc/pam.d/common-auth")).not.toMatch(/nullok/);
      expect(read(hard.root, "etc/pam.d/common-auth")).toMatch(/pam_unix\.so/);
    });

    it("hardens again on every connect: a rule added back is removed before the next command", async () => {
      const hard = fakeHardening();
      const s = make({}, fake, db, systemPath, hard);
      const h = await provision(s);
      writeFileSync(join(hard.root, "etc/sudoers.d/e2b"), "user ALL=(ALL) NOPASSWD: ALL\n");
      writeFileSync(
        join(hard.root, "etc/shadow"),
        read(hard.root, "etc/shadow").replace(/^root:!:/m, "root::"),
      );
      const r = await s.exec(h, {
        ...who(),
        command: "echo ok",
        timeoutMs: 5000,
        maxOutputBytes: 100,
        signal: sig(),
      });
      expect(r.stdout).toBe("ok\n");
      expect(read(hard.root, "etc/sudoers.d/e2b")).toBe("");
      expect(read(hard.root, "etc/shadow")).toMatch(/^root:!:/m);
    });

    it("a login account's process after this boot's hardening is the sandbox's own work", async () => {
      const hard = fakeHardening();
      const s = make({}, fake, db, systemPath, hard);
      const h = await provision(s);
      mkdirSync(join(hard.root, "proc/4242"), { recursive: true });
      writeFileSync(
        join(hard.root, "proc/4242/status"),
        "Name:\tsh\nUid:\t1000\t1000\t1000\t1000\n",
      );
      const exec = (command: string) =>
        s.exec(h, { ...who(), command, timeoutMs: 5000, maxOutputBytes: 100, signal: sig() });
      expect((await exec("echo ok")).stdout).toBe("ok\n");
      // a new boot (another id) checks again
      writeFileSync(
        join(hard.root, "proc/sys/kernel/random/boot_id"),
        "00000000-0000-4000-8000-000000000000\n",
      );
      const from = fake.calls.length;
      const e = await exec("true").catch((x: unknown) => x);
      expect(String((e as Error).message)).toMatch(
        /also after a cold restart: .*a process of uid 1000 ran before the hardening.*Suspend and resume the device/,
      );
      // exactly one cold restart was tried
      expect(pausesSince(from, h.id)).toBe(1);
    });

    it("a login account's process before the boot's hardening: one cold restart, then the VM is used", async () => {
      const hard = fakeHardening();
      const status = join(hard.root, "proc/4242/status");
      let sandboxId = "";
      // The cold restart ends every process: the fixture's goes when its pause reaches E2B, before
      // the restarted VM is checked again (never on a timer racing that check).
      const proxy = await proxyOf(fake, (method, path) => {
        if (method === "POST" && sandboxId && path === `/sandboxes/${sandboxId}/pause`)
          rmSync(status, { force: true });
        return undefined;
      });
      const s = make({ apiUrl: proxy.url }, fake, db, systemPath, hard);
      const name = sbxName();
      try {
        const fileSystem = await s.createFileSystem({ name, limits: limits(), signal: sig() });
        sandboxId = fileSystem.id;
        mkdirSync(dirname(status), { recursive: true });
        writeFileSync(status, "Name:\tsh\nUid:\t1000\t1000\t1000\t1000\n");
        const from = fake.calls.length;
        const h = await s.create({
          fence: FENCE,
          name,
          limits: limits(),
          fileSystem,
          signal: sig(),
        });
        const r = await s.exec(h, {
          ...who(),
          command: "echo ok",
          timeoutMs: 5000,
          maxOutputBytes: 100,
          signal: sig(),
        });
        expect(r.stdout).toBe("ok\n");
        expect(pausesSince(from, h.id)).toBe(1);
        expect(warns).toContain(
          "device-e2b: a process ran before the VM hardening; cold-restarting",
        );
      } finally {
        await proxy.close();
      }
    });

    it("Yama: a writable ptrace_scope of 0 is raised to 1; one that cannot be raised refuses the VM", async () => {
      const hard = fakeHardening();
      const scope = join(hard.root, "proc/sys/kernel/yama/ptrace_scope");
      mkdirSync(dirname(scope), { recursive: true });
      writeFileSync(scope, "0\n");
      const s = make({}, fake, db, systemPath, hard);
      const h = await provision(s);
      expect(read(hard.root, "proc/sys/kernel/yama/ptrace_scope").trim()).toBe("1");

      writeFileSync(scope, "0\n");
      chmodSync(scope, 0o444);
      const e = await s
        .exec(h, { ...who(), command: "true", timeoutMs: 5000, maxOutputBytes: 100, signal: sig() })
        .catch((x: unknown) => x);
      expect(String((e as Error).message)).toMatch(/ptrace_scope is 0 and cannot be raised/);
    });

    it.each([
      [
        "an unexpected setuid file",
        (root: string) => {
          writeFileSync(join(root, "usr/bin/evil"), "");
          chmodSync(join(root, "usr/bin/evil"), 0o4755);
        },
        /unexpected setuid or setgid file \/usr\/bin\/evil/,
      ],
      [
        "a second uid 0",
        (root: string) => {
          writeFileSync(join(root, "etc/passwd"), `${STOCK_PASSWD}toor:x:0:0::/root:/bin/sh\n`);
        },
        /other than root has uid 0/,
      ],
      [
        "a sudoers include outside sudoers.d",
        (root: string) => {
          writeFileSync(join(root, "etc/sudoers"), "@include /tmp/rules\n");
        },
        /includes another file/,
      ],
      [
        "a file with a capability",
        (root: string) => {
          writeFileSync(join(root, "usr/bin/capped"), "");
          writeFileSync(join(root, "usr/bin/capped.cap"), "");
        },
        /a file has capabilities: .*\/usr\/bin\/capped cap_setuid=ep/,
      ],
      [
        "no mountinfo",
        (root: string) => {
          rmSync(join(root, "proc/self/mountinfo"));
        },
        /no mountinfo/,
      ],
      [
        "the sandbox user in group disk",
        (root: string) => {
          writeFileSync(join(root, "etc/group"), `${read(root, "etc/group")}disk:x:6:sandbox\n`);
        },
        /sandbox or service user is in a supplementary group/,
      ],
      [
        "the service user in a group through gshadow",
        (root: string) => {
          writeFileSync(
            join(root, "etc/gshadow"),
            `${read(root, "etc/gshadow")}root2:*::capybara-svc\n`,
          );
        },
        /sandbox or service user is in a supplementary group/,
      ],
      [
        "a NOPASSWD rule continued over lines",
        (root: string) => {
          writeFileSync(join(root, "etc/sudoers.d/cont"), "user ALL=(ALL) \\\n  NOPASSWD: ALL\n");
        },
        /passwordless rule continued over lines/,
      ],
      [
        "sudoers that visudo rejects",
        (root: string) => {
          writeFileSync(join(root, "etc/.visudo-fail"), "");
        },
        /visudo rejects/,
      ],
      [
        "pam_permit sufficient for su",
        (root: string) => {
          writeFileSync(
            join(root, "etc/pam.d/su"),
            `auth sufficient pam_permit.so\n${STOCK_PAM_SU}`,
          );
        },
        /pam.d\/su lets an account in without its password/,
      ],
      [
        "pam_wheel trust for sudo",
        (root: string) => {
          writeFileSync(
            join(root, "etc/pam.d/sudo"),
            "auth\tsufficient\tpam_wheel.so trust\n@include common-auth\n",
          );
        },
        /pam.d\/sudo lets an account in without its password/,
      ],
      [
        "pam_rootok without the normal stack",
        (root: string) => {
          writeFileSync(
            join(root, "etc/pam.d/su"),
            "auth sufficient pam_rootok.so\nauth required pam_permit.so\n",
          );
        },
        /pam.d\/su lets an account in without its password/,
      ],
      [
        "a login account's process before the boot's first hardening",
        (root: string) => {
          mkdirSync(join(root, "proc/4242"), { recursive: true });
          writeFileSync(
            join(root, "proc/4242/status"),
            "Name:\tsh\nUid:\t1000\t1000\t1000\t1000\n",
          );
        },
        /a process of uid 1000 ran before the hardening/,
      ],
      [
        "no account files",
        (root: string) => {
          rmSync(join(root, "etc/shadow"));
        },
        /missing .*etc\/shadow/,
      ],
    ])("refuses the VM with %s: no sandbox-user command runs", async (_, plant, why) => {
      const hard = fakeHardening();
      const s = make({}, fake, db, systemPath, hard);
      const name = sbxName();
      const fileSystem = await s.createFileSystem({ name, limits: limits(), signal: sig() });
      plant(hard.root);
      const from = fake.calls.length;
      const e = await s
        .create({ fence: FENCE, name, limits: limits(), fileSystem, signal: sig() })
        .catch((x: unknown) => x);
      expect(String((e as Error).message)).toMatch(/failed its security hardening/);
      expect(String((e as Error).message)).toMatch(why);
      expect(starts(from, fileSystem.id).every((c) => c.user === "root")).toBe(true);
      const ex = await s
        .exec(
          { id: fileSystem.id },
          { ...who(), command: "true", timeoutMs: 5000, maxOutputBytes: 100, signal: sig() },
        )
        .catch((x: unknown) => x);
      expect(String((ex as Error).message)).toMatch(/failed its security hardening/);
      expect(starts(from, fileSystem.id).every((c) => c.user === "root")).toBe(true);
    });
  });

  describe("file systems and instances", () => {
    beforeAll(() => {
      sbx = make();
    });

    it("createFileSystem creates from the template, tagged with the name, then pauses it without memory", async () => {
      const name = sbxName();
      const fs = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      const s = fake.sandboxes.get(fs.id);
      expect(s?.templateID).toBe("capybara-sandbox");
      expect(s?.metadata[METADATA_NAME]).toBe(name);
      expect(s?.autoPause).toBe(true);
      expect(s?.timeout).toBe(3600);
      expect(s?.allowInternetAccess).toBe(false);
      expect(createdBody()).toMatchObject({ secure: true, autoPauseMemory: false });
      expect(s?.state).toBe("paused");
      expect(s?.pausedWithMemory).toBe(false);
      expect(pauseBodies(fs.id)).toEqual([{ memory: false }]);
    });

    it("createFileSystem returns the existing file system of the same name", async () => {
      const name = sbxName();
      const a = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      const before = fake.calls.filter((c) => c.path === "/v2/sandboxes" && c.method === "POST");
      const b = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      expect(b).toEqual(a);
      expect(fake.calls.filter((c) => c.path === "/v2/sandboxes" && c.method === "POST")).toEqual(
        before,
      );
    });

    it("create connects the file system's sandbox; the instance id is the file system id", async () => {
      const name = sbxName();
      const fileSystem = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      const h = await sbx.create({
        fence: FENCE,
        name,
        image: "ignored:latest",
        limits: limits(),
        fileSystem,
        signal: sig(),
      });
      expect(h).toEqual({ id: fileSystem.id });
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
      const connect = fake.calls.filter((c) => c.path === `/v2/sandboxes/${h.id}/connect`).at(-1);
      expect(connect?.body).toEqual({ timeout: 3600 });
    });

    it("files survive destroy and recreate", async () => {
      const name = sbxName();
      const fileSystem = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      const h = await sbx.create({
        fence: FENCE,
        name,
        limits: limits(),
        fileSystem,
        signal: sig(),
      });
      await sbx.writeFile(h, "/workspace/keep.txt", enc.encode("kept"), sig());
      await sbx.destroy(h, sig(), null);
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      expect(pauseBodies(h.id).at(-1)).toEqual({ memory: false });
      await sbx.destroy(h, sig(), null); // already paused (409) also succeeds
      const h2 = await sbx.create({
        fence: FENCE,
        name,
        limits: limits(),
        fileSystem,
        signal: sig(),
      });
      const r = await sbx.readFile(h2, "/workspace/keep.txt", { maxBytes: 100, signal: sig() });
      expect(r && dec.decode(r.data)).toBe("kept");
      // destroyByName pauses the instance found by name and keeps the files
      await sbx.destroyByName(name, sig(), null);
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      await sbx.destroyByName(name, sig(), null); // nothing running: success
      const h3 = await sbx.create({
        fence: FENCE,
        name,
        limits: limits(),
        fileSystem,
        signal: sig(),
      });
      expect((await sbx.stat(h3, "/workspace/keep.txt", sig()))?.size).toBe(4);
      // the file system goes with destroyFileSystem
      await sbx.destroyFileSystem(fileSystem, sig());
      expect(fake.sandboxes.has(fileSystem.id)).toBe(false);
      await sbx.destroyFileSystem(fileSystem, sig()); // missing: success
    });

    it("connect 404 throws FileSystemGoneError", async () => {
      const name = sbxName();
      const fileSystem = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
      await fake.removeSandbox(fileSystem.id);
      const e = await sbx
        .create({ fence: FENCE, name, limits: limits(), fileSystem, signal: sig() })
        .catch((x: unknown) => x);
      expect(isFileSystemGoneError(e)).toBe(true);
      expect(String((e as Error).message)).toContain(fileSystem.id);
      // a plain failure (5xx, a bare 404 from a proxy) is never "files lost"
      const name2 = sbxName();
      const fs2 = await sbx.createFileSystem({ name: name2, limits: limits(), signal: sig() });
      for (const fail of [
        () => fake.failNext({ path: /\/connect$/ }, 503, "busy"),
        () => fake.failNext({ path: /\/connect$/ }, 404, "Not Found", { raw: true }),
      ]) {
        fail();
        const e2 = await sbx
          .create({ fence: FENCE, name: name2, limits: limits(), fileSystem: fs2, signal: sig() })
          .catch((x: unknown) => x);
        expect(e2).toBeInstanceOf(Error);
        expect(isFileSystemGoneError(e2)).toBe(false);
      }
    });

    it("pause drops memory: suspend ends the processes and keeps the files", async () => {
      const h = await provision(sbx);
      await sbx.writeFile(h, "/workspace/f", enc.encode("x"), sig());
      const ac = new AbortController();
      const p = sbx.exec(h, {
        ...who(),
        command: "sleep 30",
        timeoutMs: 60_000,
        maxOutputBytes: 100,
        signal: ac.signal,
      });
      await waitFor(() => workOf(h.id).length === 1);
      const pid = workOf(h.id)[0]?.pid as number;
      await sbx.suspend(h, sig());
      expect(fake.sandboxes.get(h.id)).toMatchObject({ state: "paused", pausedWithMemory: false });
      await waitFor(() => !fake.alive(pid));
      ac.abort();
      await p.catch(() => undefined);
      await sbx.suspend(h, sig()); // already paused (409) also succeeds
      expect(await sbx.resume(h, sig())).toBe("resumed");
      expect(workOf(h.id)).toEqual([]);
      expect((await sbx.stat(h, "/workspace/f", sig()))?.size).toBe(1);
    });

    it("uses the trusted org and device binding for cancellation across replicas", async () => {
      const org = randomUUID();
      const name = sbxName();
      const first = make({}, fake, db.org(org));
      const h = await provision(first, limits(), name);
      const other = make({}, fake, db.org(randomUUID()));
      const tag = newExecTag();
      await expect(other.kill(h, { tags: [tag] }, sig())).rejects.toThrow();
      const replacement = make({}, fake, db.org(org));
      await expect(
        replacement.create({
          fence: FENCE,
          name: sbxName(),
          limits: limits(),
          fileSystem: h,
          signal: sig(),
        }),
      ).rejects.toThrow();
      const command = {
        tag,
        command: "echo authorized",
        actor: ACTOR,
        rules: instanceRules(),
        timeoutMs: 5000,
        maxOutputBytes: 200,
      };
      expect((await replacement.real.exec(h, command, sig())).stdout).toBe("authorized\n");
      expect(await first.kill(h, { tags: [tag] }, sig())).toMatchObject({ stopped: [tag] });
      await expect(other.kill(h, { tags: [tag] }, sig())).rejects.toThrow();
      await expect(other.real.exec(h, { ...command, tag: newExecTag() }, sig())).rejects.toThrow();
      await expect(replacement.real.exec(h, command, sig())).rejects.toThrow(/stopped/);
    });

    it("distinguishes a tagged foreground kill from an ordinary exit 137", async () => {
      const h = await provision(sbx);
      const req = {
        actor: ACTOR,
        rules: instanceRules(),
        tag: newExecTag(),
        command: "printf out; printf err >&2; touch /tmp/fg-ready; exec sleep 60",
        timeoutMs: 61000,
        maxOutputBytes: 100,
      };
      const running = sbx.real.exec(h, req, sig());
      await waitFor(() => existsSync(fake.hostPath(h.id, "/tmp/fg-ready")));
      expect((await sbx.kill(h, { tags: [req.tag] }, sig())).stopped).toEqual([req.tag]);
      expect(await running).toMatchObject({
        exitCode: null,
        timedOut: false,
        stdout: "out",
        stderr: "err",
      });
      await expect(sbx.real.exec(h, req, sig())).rejects.toThrow(/stopped/);
      expect(
        await sbx.real.exec(h, { ...req, tag: newExecTag(), command: "exit 137" }, sig()),
      ).toMatchObject({ exitCode: 137, timedOut: false });
    });

    it("keeps the shell's job report out of a command's output when only the command is killed", async () => {
      const h = await provision(sbx);
      const req = {
        actor: ACTOR,
        rules: instanceRules(),
        tag: newExecTag(),
        command: "printf err >&2; touch /tmp/job-ready; exec sleep 60",
        timeoutMs: 61000,
        maxOutputBytes: 200,
      };
      const running = sbx.real.exec(h, req, sig());
      await waitFor(() => existsSync(fake.hostPath(h.id, "/tmp/job-ready")));
      // The losing side of a kill race: the command's process group (led by `timeout`) dies while
      // its wrapper lives. The fake rewrites /tmp in argv, so match the command's start.
      const pids = spawnSync("ps", ["-eo", "pid,args"], { encoding: "utf8" })
        .stdout.split("\n")
        .filter(
          (l) => /timeout -s KILL \d+ \/bin\/bash -c printf err/.test(l) && l.includes("job-ready"),
        )
        .map((l) => l.trim().split(/\s+/)[0]);
      expect(pids).toHaveLength(1);
      process.kill(-Number(pids[0]), "SIGKILL");
      expect(await running).toMatchObject({ exitCode: 137, stderr: "err" });
    });

    it("a paused cancellation survives replica loss and drains before the next work call", async () => {
      const h = await provision(sbx);
      const live = newExecTag();
      const unseen = newExecTag();
      const req = {
        command: "sleep 60",
        tag: live,
        actor: ACTOR,
        rules: instanceRules(),
        timeoutMs: 61000,
        maxOutputBytes: 100,
      };
      await sbx.startBackground(h, req, sig());
      await sbx.suspend(h, sig());
      const tags = [live, unseen];
      expect(await sbx.kill(h, { tags }, sig())).toEqual({ killed: [], stopped: [unseen] });
      const next = make();
      expect(await next.kill(h, { tags }, sig())).toEqual({ killed: [], stopped: [unseen] });
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      const from = fake.calls.length;
      await expect(next.startBackground(h, { ...req, tag: unseen }, sig())).rejects.toThrow(
        /stopped/,
      );
      await expect(next.real.exec(h, req, sig())).rejects.toThrow(/stopped/);
      expect(fake.calls).toHaveLength(from);
      const run = await next.exec(h, {
        command: "echo after",
        timeoutMs: 5000,
        maxOutputBytes: 100,
        signal: sig(),
      });
      expect(run.stdout).toBe("after\n");
      const calls = fake.calls.slice(from).map(argsOf);
      const stopped = calls.findIndex((args) => args.includes("capybara-kill "));
      expect(stopped).toBeGreaterThanOrEqual(0);
      expect(calls.findIndex((args) => args.includes("capybara-launch "))).toBeGreaterThan(stopped);
      expect(await next.kill(h, { tags }, sig())).toEqual({ killed: [], stopped: tags });
      for (const tag of tags) {
        const late = { ...req, tag, command: "echo late" };
        await expect(next.real.exec(h, late, sig())).rejects.toThrow(/stopped/);
        await expect(next.startBackground(h, late, sig())).rejects.toThrow(/stopped/);
      }
      const sibling = await provision(next);
      expect(
        (await next.real.exec(sibling, { ...req, tag: unseen, command: "echo other" }, sig()))
          .stdout,
      ).toBe("other\n");
    });

    it("reports a destroyed file system as gone on starts and acknowledges stop after confirmed deletion", async () => {
      const h = await provision(sbx);
      const tag = newExecTag();
      const req = {
        actor: ACTOR,
        rules: instanceRules(),
        command: "true",
        tag,
        timeoutMs: 5000,
        maxOutputBytes: 100,
      };
      await sbx.destroyFileSystem(h, sig());
      expect(await sbx.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      for (const call of [
        () => sbx.real.exec(h, req, sig()),
        () => sbx.startBackground(h, req, sig()),
      ]) {
        await expect(call()).rejects.toSatisfy(isSandboxGoneError);
      }
    });

    it("confirms a pending cancellation once E2B reports deletion of the bound VM", async () => {
      const h = await provision(sbx);
      const tag = newExecTag();
      await sbx.real.exec(
        h,
        {
          actor: ACTOR,
          rules: instanceRules(),
          command: "true",
          tag,
          timeoutMs: 5000,
          maxOutputBytes: 100,
        },
        sig(),
      );
      await fake.expire(h.id);
      expect(await sbx.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      expect(await make().kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
    });

    const request = (tag = newExecTag()) => ({
      command: "printf ready; exit 7",
      tag,
      actor: ACTOR,
      rules: instanceRules(),
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });

    it("preserves ordinary exits when the post-exit sweep crosses the deadline", async () => {
      const path = fakeSystemPath();
      const dir = path.slice(0, path.indexOf(":"));
      // Hold the session sweep after the wrapper has collected the command result.
      await writeFile(
        `${dir}/pgrep`,
        '#!/bin/sh\necho arrived >> "$(dirname "$0")/sweeps"\nexec sleep 30\n',
        {
          mode: 0o755,
        },
      );
      const provider = make({}, fake, db, path);
      const h = await provision(provider);
      for (const exitCode of [124, 137]) {
        const req = request();
        await provider.startBackground(
          h,
          {
            ...req,
            command: `printf done; exit ${exitCode}`,
            timeoutMs: 1000,
          },
          sig(),
        );
        const next = make();
        await expect
          .poll(
            async () => {
              const s = await next.backgroundStatus(h, { tag: req.tag }, sig());
              return s.state === "exited" && (s.exitCode !== null || s.timedOut === true);
            },
            { timeout: 10000 },
          )
          .toBe(true);
        expect(readFileSync(`${dir}/sweeps`, "utf8")).toBe(
          "arrived\n".repeat(exitCode === 124 ? 1 : 2),
        );
        expect(await next.backgroundStatus(h, { tag: req.tag }, sig())).toEqual({
          state: "exited",
          exitCode,
        });
        expect(
          (await next.backgroundTail(h, { tag: req.tag, fromByte: 0, maxBytes: 1024 }, sig()))
            .stdout,
        ).toBe("done");
      }
    });

    it("distinguishes background timeout from ordinary exit 124 or 137 after reconnect", async () => {
      const h = await provision(sbx);
      const next = make();
      for (const exitCode of [124, 137, null]) {
        const req = request();
        await sbx.startBackground(
          h,
          {
            ...req,
            command: exitCode === null ? "exec sleep 30" : `exit ${exitCode}`,
            timeoutMs: exitCode === null ? 250 : 5000,
          },
          sig(),
        );
        await expect
          .poll(() => next.backgroundStatus(h, { tag: req.tag }, sig()), { timeout: 10000 })
          .toEqual({ state: "exited", exitCode, ...(exitCode === null && { timedOut: true }) });
        if (exitCode === null) {
          // Lose the launch reply in the DB while the VM retains the timeout receipt.
          await db()
            .updateTable("commands")
            .set({ launched_at: null, finished: false })
            .where("tag", "=", req.tag)
            .execute();
          expect(await make().backgroundStatus(h, { tag: req.tag }, sig())).toEqual({
            state: "exited",
            exitCode: null,
            timedOut: true,
          });
        }
      }
    });

    it("retries admission after a failed connect without announcing a launch that never happened", async () => {
      const h = await provision(sbx);
      const req = request();
      const from = fake.calls.length;
      fake.failNext({ path: /\/connect$/ }, 503, "busy");
      await expect(sbx.startBackground(h, req, sig())).rejects.toThrow(/503/);
      const next = make();
      expect(await next.backgroundStatus(h, { tag: req.tag }, sig())).toEqual({ state: "running" });
      const first = await next.startBackground(h, req, sig());
      await expect
        .poll(() => next.backgroundStatus(h, { tag: req.tag }, sig()), { timeout: 10000 })
        .toEqual({ state: "exited", exitCode: 7 });
      expect(await sbx.startBackground(h, req, sig())).toEqual(first);
      expect(
        fake.calls.slice(from).filter((c) => procOf(c)?.args?.includes("launch")),
      ).toHaveLength(1);
      // Simulate the replica dying after envd's response but before recording it.
      await db()
        .updateTable("commands")
        .set({ launched_at: null, finished: false })
        .where("tag", "=", req.tag)
        .execute();
      expect(await make().startBackground(h, req, sig())).toEqual(first);
      expect(
        (await sbx.backgroundTail(h, { tag: req.tag, fromByte: 0, maxBytes: 100 }, sig())).stdout,
      ).toBe("ready");
    });

    it("does not settle status while a launch is held between admission and the supervisor", async () => {
      const gate = barrier();
      const reached = barrier();
      let block = false;
      const proxy = await proxyOf(fake, async (method, path) => {
        if (block && method === "POST" && path.endsWith("/connect")) {
          block = false;
          reached.resolve();
          await gate.promise;
        }
        return undefined;
      });
      try {
        const a = make({ apiUrl: proxy.url });
        const b = make({ apiUrl: proxy.url });
        const h = await provision(a);
        const req = request();
        block = true;
        const started = a.startBackground(h, req, sig());
        try {
          await reached.promise;
          expect(await b.backgroundStatus(h, { tag: req.tag }, sig())).toEqual({
            state: "running",
          });
        } finally {
          gate.resolve();
        }
        await started;
        await expect
          .poll(() => b.backgroundStatus(h, { tag: req.tag }, sig()), { timeout: 10000 })
          .toEqual({ state: "exited", exitCode: 7 });
      } finally {
        gate.resolve();
        await proxy.close();
      }
    });

    it("retains managed artifact bytes on the VM across suspend and rejects expired launches", async () => {
      const h = await provision(sbx);
      const path = "/workspace/artifacts/output.log";
      const background = {
        taskId: "bt_ab234c",
        outputPath: path,
        retainUntilMs: Date.now() + 60000,
      };
      const req = { ...request(), background, maxOutputBytes: 3 };
      await expect(
        sbx.startBackground(
          h,
          { ...req, background: { ...background, retainUntilMs: Date.now() - 1 } },
          sig(),
        ),
      ).rejects.toThrow(/expired/);
      await sbx.startBackground(h, req, sig());
      await expect
        .poll(() => sbx.backgroundStatus(h, { tag: req.tag }, sig()), { timeout: 10000 })
        .toEqual({ state: "exited", exitCode: 7 });
      await sbx.suspend(h, sig());
      const next = make();
      const output = await next.readFile(h, path, { signal: sig(), maxBytes: 100 });
      expect(dec.decode(output?.data)).toBe("ready");
      expect(
        await next.backgroundTail(h, { tag: req.tag, fromByte: 0, maxBytes: 100 }, sig()),
      ).toMatchObject({ stdout: "rea", truncated: true });
    });

    it("rejects a write through a linked directory when only its lexical root is writable", async () => {
      const h = await provision(sbx);
      await sbx.real.exec(
        h,
        { ...request(), command: "mkdir allowed other && ln -s ../other allowed/link" },
        sig(),
      );
      await expect(
        sbx.real.writeFile(
          h,
          {
            path: "/workspace/allowed/link/out",
            bytes: enc.encode("no"),
            rules: instanceRules({ writeRoots: ["/workspace/allowed"] }),
          },
          sig(),
        ),
      ).rejects.toSatisfy(isSandboxScopeDeniedError);
      expect(await sbx.stat(h, "/workspace/other/out", sig())).toBeNull();
    });

    it.each([true, false])(
      "rejects protocol-8 IDs before cancellation or cold retirement (bound %s)",
      async (bound) => {
        const h = await provision(sbx);
        if (!bound) await db().deleteFrom("instances").where("sandbox_id", "=", h.id).execute();
        const calls = fake.calls.length;
        const valid = newExecTag();
        const legacy = createHash("sha256").update(randomUUID()).digest("hex");
        await expect(sbx.kill(h, { tags: [valid, legacy] }, sig())).rejects.toThrow(
          /invalid.*tag/i,
        );
        expect(fake.calls).toHaveLength(calls);
        expect(fake.sandboxes.get(h.id)?.state).toBe("running");
        for (const table of ["commands", "stop_receipts"] as const) {
          expect(
            await db()
              .selectFrom(table)
              .select("tag")
              .where("tag", "in", [valid, legacy])
              .execute(),
          ).toEqual([]);
        }
        if (!bound)
          expect(
            await db().selectFrom("instances").selectAll().where("sandbox_id", "=", h.id).execute(),
          ).toEqual([]);
      },
    );

    it("retires an unbound VM without deleting files and fences delayed tags across the cold rebuild", async () => {
      const name = sbxName();
      const h = await provision(sbx, limits(), name);
      await sbx.writeFile(h, "/workspace/legacy", enc.encode("kept"), sig());
      const old = newExecTag();
      const skew = deviceExecTag(Date.now() + CLOCK_SKEW_MS, randomUUID());
      await db().deleteFrom("instances").where("sandbox_id", "=", h.id).execute();
      const before = fake.calls.length;
      await expect(sbx.destroyFileSystem(h, sig())).rejects.toThrow(/binding/);
      expect(await sbx.resume(h, sig())).toBe("gone");
      expect(fake.sandboxes.get(h.id)).toMatchObject({ state: "paused", pausedWithMemory: false });
      const next = make();
      expect(await next.kill(h, { tags: [old, skew] }, sig())).toEqual({
        killed: [],
        stopped: [old, skew],
      });
      const create = () =>
        next.create({ name, fence: FENCE, limits: limits(), fileSystem: h, signal: sig() });
      await expect(create()).rejects.toSatisfy(isDeviceRequestNotSent);
      const b = await db()
        .selectFrom("instances")
        .selectAll()
        .where("sandbox_id", "=", h.id)
        .executeTakeFirstOrThrow();
      const boundary = Number(b.cold_through_ms);
      const now = vi.spyOn(Date, "now").mockReturnValue(boundary + 1);
      try {
        const rebuilt = await create();
        for (const tag of [old, skew, deviceExecTag(boundary, randomUUID())]) {
          await expect(sbx.real.exec(h, request(tag), sig())).rejects.toThrow(/too old|stopped/);
          await expect(next.startBackground(rebuilt, request(tag), sig())).rejects.toThrow(
            /too old|stopped/,
          );
          expect((await make().kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
        }
        expect(
          dec.decode(
            (await next.readFile(rebuilt, "/workspace/legacy", { maxBytes: 100, signal: sig() }))
              ?.data,
          ),
        ).toBe("kept");
        expect((await next.real.exec(rebuilt, request(), sig())).stdout).toBe("ready");
      } finally {
        now.mockRestore();
      }
      expect(fake.calls.slice(before).some((c) => c.method === "DELETE")).toBe(false);
    });

    it("leaves an unverified cold pause unavailable, with no deletion or stop proof", async () => {
      const h = await provision(sbx);
      await db().deleteFrom("instances").where("sandbox_id", "=", h.id).execute();
      fake.failNext({ path: /\/pause$/ }, 500, "unavailable");
      await expect(sbx.kill(h, { tags: [newExecTag()] }, sig())).rejects.toThrow(/cold-stopped/);
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
      await expect(make().resume(h, sig())).rejects.toSatisfy(isDeviceRequestNotSent);
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
    });

    it("a hidden binding cannot authorize a pause, recreation or deletion", async () => {
      const a = make({}, fake, db.org(randomUUID()));
      const b = make({}, fake, db.org(randomUUID()));
      const name = sbxName();
      const h = await provision(a, limits(), name);
      const from = fake.calls.length;
      await expect(b.resume(h, sig())).rejects.toThrow();
      await expect(
        b.create({ name, fileSystem: h, limits: limits(), fence: FENCE, signal: sig() }),
      ).rejects.toThrow();
      await expect(b.destroyFileSystem(h, sig())).rejects.toThrow();
      await expect(b.kill(h, { tags: [newExecTag()] }, sig())).rejects.toThrow();
      expect(fake.calls.slice(from).filter((c) => c.method !== "GET")).toEqual([]);
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
      // The enforced schema also refuses an empty org at initial reservation.
      await expect(
        db
          .org("")()
          .insertInto("instances")
          .values({ endpoint: "test", sandbox_id: randomUUID(), device_name: name })
          .execute(),
      ).rejects.toThrow(/row-level security/);
    });

    it("a second replica cannot rebuild while a previous cold pause is still in flight", async () => {
      const gate = barrier();
      const reached = barrier();
      let block = false;
      const proxy = await proxyOf(fake, async (method, path) => {
        if (block && method === "POST" && path.endsWith("/pause")) {
          block = false;
          reached.resolve();
          await gate.promise;
        }
        return undefined;
      });
      try {
        const first = make({ apiUrl: proxy.url });
        const second = make({ apiUrl: proxy.url });
        const name = sbxName();
        const h = await provision(first, limits(), name);
        await db().deleteFrom("instances").where("sandbox_id", "=", h.id).execute();
        block = true;
        const retired = first.resume(h, sig());
        try {
          await reached.promise;
          await expect(
            second.create({ name, fence: FENCE, limits: limits(), fileSystem: h, signal: sig() }),
          ).rejects.toSatisfy(isDeviceRequestNotSent);
          expect(fake.sandboxes.get(h.id)?.state).toBe("running");
        } finally {
          gate.resolve();
        }
        expect(await retired).toBe("gone");
        expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      } finally {
        gate.resolve();
        await proxy.close();
      }
    });

    it.skipIf(!existsSync("/proc/self/environ"))(
      "sweeps a detached worker by the original tag and repeats the stop on a fresh provider",
      async () => {
        const h = await provision(sbx);
        const tag = newExecTag();
        const pidPath = fake.hostPath(h.id, "/tmp/detached.pid");
        const command = `perl -MPOSIX -e 'POSIX::setsid(); open(STDOUT, ">", "/dev/null"); open(STDERR, ">", "/dev/null"); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "sleep", "20"' /tmp/detached.pid & sleep 20`;
        await sbx.startBackground(h, { ...request(tag), command, timeoutMs: 25000 }, sig());
        await waitFor(() => existsSync(pidPath) && Number(readFileSync(pidPath, "utf8")) > 0);
        const pid = Number(readFileSync(pidPath, "utf8"));
        try {
          expect(alive(pid)).toBe(true);
          expect((await sbx.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
          await waitFor(
            () => !alive(pid) || /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")),
          );
          expect(await make().kill(h, { tags: [tag] }, sig())).toEqual({
            killed: [],
            stopped: [tag],
          });
        } finally {
          if (alive(pid)) process.kill(pid, "SIGKILL");
        }
      },
    );

    it("requires authorized cold replacement before acknowledging destruction of a legacy snapshot", async () => {
      const name = sbxName();
      const h = await provision(sbx, limits(), name);
      const tag = newExecTag();
      await sbx.writeFile(h, "/workspace/kept", enc.encode("kept"), sig());
      const vm = fake.sandboxes.get(h.id);
      if (!vm) throw new Error("Missing fixture");
      vm.state = "paused";
      vm.pausedWithMemory = true;
      await db().deleteFrom("instances").where("sandbox_id", "=", h.id).execute();
      const recordDestruction = vi.fn();
      const destroy = () => make().destroy(h, sig(), FENCE).then(recordDestruction);
      expect(await sbx.resume(h, sig())).toBe("gone");
      await expect(destroy()).rejects.toSatisfy(isDeviceReplacementRequired);
      expect(recordDestruction).not.toHaveBeenCalled();
      expect(await sbx.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [] });
      expect(vm.state).toBe("paused");
      expect(fake.reboots.has(h.id)).toBe(false);

      const create = () =>
        make().create({ name, fence: FENCE, limits: limits(), fileSystem: h, signal: sig() });
      await expect(create()).rejects.toSatisfy(isDeviceRequestNotSent);
      expect(fake.reboots.get(h.id)).toBe(1);
      expect((await make().kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CLOCK_SKEW_MS + 1);
      try {
        expect(await create()).toEqual(h);
        expect(
          dec.decode(
            (await make().readFile(h, "/workspace/kept", { signal: sig(), maxBytes: 100 }))?.data,
          ),
        ).toBe("kept");
        await destroy();
        expect(recordDestruction).toHaveBeenCalledOnce();
        expect((await make().kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
      } finally {
        now.mockRestore();
      }
    });

    it("repeats an old unseen stop after pruning and restart without waking a suspended VM", async () => {
      const org = db.org(randomUUID());
      const before = make({}, fake, org);
      const h = await provision(before);
      const stamp = Date.now() - 10 * 86400000;
      const tag = deviceExecTag(stamp, randomUUID());
      const other = deviceExecTag(stamp - 1, randomUUID());
      expect((await before.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
      await before.real.exec(h, request(), sig());
      expect(
        await org().selectFrom("commands").select("tag").where("tag", "=", tag).execute(),
      ).toEqual([]);
      const receipts = (scope: typeof org) =>
        scope().selectFrom("stop_receipts").select("tag").where("tag", "=", tag).execute();
      expect(await receipts(org)).toEqual([{ tag }]);
      expect(await receipts(db.org(randomUUID()))).toEqual([]);
      await before.suspend(h, sig());
      const calls = fake.calls.length;
      const after = make({}, fake, org);
      expect(await after.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      expect(fake.calls).toHaveLength(calls);
      // A generic watermark does not prove a stop for another tag issued before it.
      expect((await after.kill(h, { tags: [other, tag] }, sig())).stopped).toEqual([tag]);
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      await after.destroyFileSystem(h, sig());
      expect(await receipts(org)).toEqual([]);
    });

    it("a confirmed cancellation dominates a stranded launch marker", async () => {
      const h = await provision(sbx);
      const req = request();
      fake.failNext({ path: /\/connect$/ }, 503, "busy");
      await expect(sbx.startBackground(h, req, sig())).rejects.toThrow(/503/);
      const records = fake.hostPath(h.id, backgroundDir);
      await mkdir(records, { recursive: true });
      await writeFile(`${records}/${req.tag}.start`, "1");
      expect(await make().backgroundStatus(h, { tag: req.tag }, sig())).toEqual({
        state: "running",
      });
      expect((await sbx.kill(h, { tags: [req.tag] }, sig())).stopped).toEqual([req.tag]);
      expect(await make().backgroundStatus(h, { tag: req.tag }, sig())).toEqual({
        state: "exited",
        exitCode: null,
      });
    });

    it("prunes old terminal records behind a durable watermark and keeps pending admissions", async () => {
      const h = await provision(sbx);
      const stamp = Date.now() - 10 * 86400000;
      const tag = deviceExecTag(stamp, randomUUID());
      const live = deviceExecTag(stamp - 1, randomUUID());
      fake.failNext({ path: /\/connect$/ }, 503, "busy");
      await expect(sbx.startBackground(h, request(live), sig())).rejects.toThrow(/503/);
      await sbx.real.exec(h, request(tag), sig());
      await sbx.real.exec(h, request(), sig());
      const b = make();
      expect(await b.backgroundStatus(h, { tag }, sig())).toEqual({ state: "too_old" });
      expect(await b.backgroundStatus(h, { tag: live }, sig())).toEqual({ state: "running" });
      await expect(b.startBackground(h, request(tag), sig())).rejects.toThrow(/too old/);
      expect((await b.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
    });

    it("reboots a running VM once for a verified survivor without recursive drainage", async () => {
      const h = await provision(sbx);
      const tag = newExecTag();
      await sbx.real.exec(h, request(tag), sig());
      const path = fakeSystemPath();
      // The first and last process scans report a match without passing a real host PID.
      await writeFile(`${path.split(":")[0]}/pgrep`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const recovering = make({}, fake, db, path);
      expect((await recovering.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
      expect(fake.reboots.get(h.id)).toBe(1);
      expect(await make().kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      expect((await sbx.real.exec(h, request(), sig())).stdout).toBe("ready");
    });

    it("concurrent background admission is unique across providers and cannot follow an acknowledged stop", async () => {
      const h = await provision(sbx);
      const tag = newExecTag();
      const req = {
        command: "echo once",
        tag,
        actor: ACTOR,
        rules: instanceRules(),
        timeoutMs: 5000,
        maxOutputBytes: 100,
      };
      const start = fake.calls.length;
      const [a, b] = await Promise.all([
        sbx.startBackground(h, req, sig()),
        make().startBackground(h, req, sig()),
      ]);
      expect(a).toEqual(b);
      expect(
        fake.calls.slice(start).filter((c) => procOf(c)?.args?.includes("launch")),
      ).toHaveLength(1);
      const first = await sbx.kill(h, { tags: [tag] }, sig());
      expect(first.stopped).toEqual([tag]);
      expect(await make().kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      await expect(make().startBackground(h, req, sig())).rejects.toThrow(/stopped/);
    });

    it("suspend / resume; a missing instance is gone, suspend and destroy are no-ops", async () => {
      const h = await provision(sbx);
      await sbx.suspend(h, sig());
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      expect(await sbx.resume(h, sig())).toBe("resumed");
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
      expect(await sbx.resume(h, sig())).toBe("resumed");
      await fake.expire(h.id);
      expect(await sbx.resume(h, sig())).toBe("gone");
      await sbx.suspend(h, sig());
      await sbx.destroy(h, sig(), null);
    });

    it("destroyFileSystemByName kills every sandbox of the name across pages, legacy names too", async () => {
      const p = await startFakeE2B({ apiKey: fake.apiKey, pageSize: 1 });
      const viaP = await proxyOf(p, () => undefined);
      try {
        const s2 = make({ apiUrl: viaP.url }, p);
        const name = sbxName();
        const other = await s2.createFileSystem({
          name: sbxName(),
          limits: limits(),
          signal: sig(),
        });
        const a = await s2.createFileSystem({ name, limits: limits(), signal: sig() });
        // a running instance on it, plus a sandbox@1 sandbox under a cap-<conversationId> name
        await s2.create({ fence: FENCE, name, limits: limits(), fileSystem: a, signal: sig() });
        const legacyName = `cap-${randomUUID()}`;
        const legacy = await s2.createFileSystem({
          name: legacyName,
          limits: limits(),
          signal: sig(),
        });
        await s2.destroyFileSystemByName(name, sig());
        expect(p.sandboxes.has(a.id)).toBe(false);
        expect(p.sandboxes.has(other.id)).toBe(true);
        await s2.destroyFileSystemByName(name, sig()); // none left: success
        await s2.destroyFileSystemByName(legacyName, sig());
        expect(p.sandboxes.has(legacy.id)).toBe(false);
        expect(p.sandboxes.has(other.id)).toBe(true);
      } finally {
        await viaP.close();
        await p.close();
      }
    });

    it("auth and server errors are plain errors (never gone) and never echo the API key", async () => {
      const h = await provision(sbx);
      fake.failNext({ path: /\/connect$/ }, 401, "Invalid API key");
      const e1 = await sbx.resume(h, sig()).catch((e: unknown) => e);
      expect(e1).toBeInstanceOf(Error);
      expect(isSandboxGoneError(e1)).toBe(false);
      expect(String((e1 as Error).message)).toMatch(/401/);
      fake.failNext({ path: /\/connect$/ }, 503, "busy");
      const e2 = await sbx
        .exec(h, {
          ...who(),
          command: "true",
          timeoutMs: 5000,
          maxOutputBytes: 100,
          signal: sig(),
        })
        .catch((e: unknown) => e);
      expect(isSandboxGoneError(e2)).toBe(false);
      expect(String((e2 as Error).message)).toMatch(/503/);
      fake.failNext({ path: /\/pause$/ }, 500);
      await expect(sbx.suspend(h, sig())).rejects.toThrow(/500/);
      fake.failNext({ method: "POST", path: /^\/v2\/sandboxes$/ }, 500);
      const e3 = await sbx
        .createFileSystem({ name: sbxName(), limits: limits(), signal: sig() })
        .catch((e: unknown) => e);
      expect(String((e3 as Error).message)).toMatch(/500/);
      for (const e of [e1, e2, e3]) expect(String((e as Error).message)).not.toContain(fake.apiKey);
      const bad = make({ apiKey: "e2b_wrong" });
      await expect(
        bad.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
      ).rejects.toThrow(/401/);
    });

    it("a bare 404 (not E2B's error shape) is a plain error, never gone", async () => {
      const h = await provision(sbx);
      fake.failNext({ path: /\/connect$/ }, 404, "404 page not found", { raw: true });
      await expect(sbx.resume(h, sig())).rejects.toThrow(/404/);
      fake.failNext({ path: /\/connect$/ }, 404, "Not Found", { raw: true });
      const e = await sbx.stat(h, "/workspace", sig()).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(isSandboxGoneError(e)).toBe(false);
      fake.failNext({ method: "DELETE", path: /^\/sandboxes\// }, 404, "nope", { raw: true });
      await expect(sbx.destroyFileSystem(h, sig())).rejects.toThrow(/404/);
      fake.failNext({ path: /\/pause$/ }, 404, "nope", { raw: true });
      await expect(sbx.suspend(h, sig())).rejects.toThrow(/404/);
      // only E2B's 404 shape means gone
      fake.failNext({ path: /\/connect$/ }, 404, "sandbox not found");
      expect(await sbx.resume(h, sig())).toBe("gone");
    });

    it("rejects an invalid sandbox domain returned by the API", async () => {
      const p = await startFakeE2B({ apiKey: fake.apiKey, domain: "evil.com/x?" });
      try {
        const s2 = make({}, p);
        const name = sbxName();
        const fileSystem = await s2.createFileSystem({
          name,
          limits: limits(),
          signal: sig(),
        });
        await expect(
          s2.create({ fence: FENCE, name, limits: limits(), fileSystem, signal: sig() }),
        ).rejects.toThrow(/invalid sandbox domain/);
      } finally {
        await p.close();
      }
    });

    it("every method rejects immediately when already aborted", async () => {
      const h = await provision(sbx);
      const ac = new AbortController();
      ac.abort(new Error("stop"));
      const s = ac.signal;
      const before = fake.calls.length;
      await expect(
        sbx.createFileSystem({ name: sbxName(), limits: limits(), signal: s }),
      ).rejects.toThrow("stop");
      await expect(
        sbx.create({ fence: FENCE, name: sbxName(), limits: limits(), fileSystem: h, signal: s }),
      ).rejects.toThrow("stop");
      await expect(sbx.destroyFileSystem(h, s)).rejects.toThrow("stop");
      await expect(sbx.destroyFileSystemByName("cap-x", s)).rejects.toThrow("stop");
      await expect(sbx.resume(h, s)).rejects.toThrow("stop");
      await expect(sbx.suspend(h, s)).rejects.toThrow("stop");
      await expect(sbx.destroy(h, s, null)).rejects.toThrow("stop");
      await expect(sbx.destroyByName("cap-x", s, null)).rejects.toThrow("stop");
      await expect(
        sbx.exec(h, { ...who(), command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal: s }),
      ).rejects.toThrow("stop");
      await expect(sbx.readFile(h, "/workspace/a", { maxBytes: 10, signal: s })).rejects.toThrow(
        "stop",
      );
      await expect(sbx.writeFile(h, "/workspace/a", enc.encode("x"), s)).rejects.toThrow("stop");
      await expect(sbx.stat(h, "/workspace/a", s)).rejects.toThrow("stop");
      expect(fake.calls.length).toBe(before);
    });

    it("a hanging API request stops promptly on abort", async () => {
      const h = await provision(sbx);
      for (const run of [
        (s: AbortSignal) => sbx.resume(h, s),
        (s: AbortSignal) => sbx.suspend(h, s),
        (s: AbortSignal) => sbx.stat(h, "/workspace", s),
      ]) {
        fake.hangNext({ path: /\/(connect|pause)$/ });
        const ac = new AbortController();
        const started = Date.now();
        const p = run(ac.signal);
        setTimeout(() => ac.abort(new Error("lost lock")), 100);
        await expect(p).rejects.toThrow("lost lock");
        expect(Date.now() - started).toBeLessThan(2000);
      }
    });

    it("rejects bad names and invalid limits", async () => {
      await expect(
        sbx.createFileSystem({ name: "../x", limits: limits(), signal: sig() }),
      ).rejects.toThrow(/invalid sandbox name/);
      await expect(
        sbx.create({
          fence: FENCE,
          name: "../x",
          limits: limits(),
          fileSystem: { id: "i1" },
          signal: sig(),
        }),
      ).rejects.toThrow(/invalid sandbox name/);
      await expect(
        sbx.create({
          fence: FENCE,
          name: sbxName(),
          limits: limits(),
          fileSystem: { id: "bad/id?x" },
          signal: sig(),
        }),
      ).rejects.toThrow(/invalid E2B sandbox id/);
      await expect(
        sbx.createFileSystem({ name: sbxName(), limits: { ...limits(), cpu: 0 }, signal: sig() }),
      ).rejects.toThrow(/positive/);
    });
  });

  describe("rules (the network of a call)", () => {
    const updates = networkUpdates;
    let s: ShortProvider;
    beforeAll(() => {
      s = make();
    });

    const allowOnly = (...hosts: string[]) =>
      instanceRules({ publicNetwork: { allowlist: hosts } });
    const open = instanceRules({ publicNetwork: "open" });
    const ALLOW_DENY = ["0.0.0.0/0", ...OPEN_DENIED];

    it("a file system is made closed: no network until the first instance's rules arrive", async () => {
      const name = sbxName();
      const fs = await s.createFileSystem({ name, limits: limits(), signal: sig() });
      expect(fake.sandboxes.get(fs.id)?.allowInternetAccess).toBe(false);
      expect(createdBody(fake).network).toBeUndefined();
      expect(updates.get(fs.id)).toBeUndefined();
    });

    it("create applies the instance's baseline: an allowlist is exactly its hosts, private ranges denied", async () => {
      const name = sbxName();
      const fs = await s.createFileSystem({ name, limits: limits(), signal: sig() });
      const rules = allowOnly("registry.npmjs.org", "*.githubusercontent.com");
      await s.create({
        fence: FENCE,
        name,
        limits: limits(),
        rules,
        fileSystem: fs,
        signal: sig(),
      });
      expect(updates.get(fs.id)).toEqual([
        {
          allowOut: ["registry.npmjs.org", "*.githubusercontent.com"],
          denyOut: ALLOW_DENY,
        },
      ]);
    });

    it("two calls that need the same network change: the second waits for the first's update, then runs", async () => {
      let hold = false;
      const reached = barrier();
      const gate = barrier();
      const proxy = await proxyOf(fake, async (method, path) => {
        if (hold && method === "PUT" && path.endsWith("/network")) {
          hold = false;
          reached.resolve();
          await gate.promise;
        }
        return undefined;
      });
      // every history access, to see the waiting call look again
      let hits = 0;
      try {
        const a = make(
          { apiUrl: proxy.url },
          fake,
          () => {
            hits++;
            return db();
          },
          systemPath,
          fakeHardening(),
          20_000,
        );
        const h = await provision(a);
        a.rules = open;
        const exec = () =>
          a.exec(h, { command: "echo ok", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
        hold = true;
        const first = exec();
        await reached.promise;
        const second = exec();
        let settled = false;
        void second.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        const at = hits;
        await expect.poll(() => settled || hits > at + 5, { timeout: 10_000 }).toBe(true);
        gate.resolve();
        expect((await first).stdout).toBe("ok\n");
        expect((await second).stdout).toBe("ok\n");
        expect(updates.get(h.id)).toHaveLength(1);
      } finally {
        gate.resolve();
        await proxy.close();
      }
    });

    it("open is internet access with the SDK's closed ranges (private, CGNAT, link-local, metadata) denied", async () => {
      const h = await provision(s);
      s.rules = open;
      await s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      s.rules = instanceRules();
      expect(updates.get(h.id)).toEqual([{ allow_internet_access: true, denyOut: OPEN_DENIED }]);
      for (const cidr of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]) {
        expect(OPEN_DENIED, cidr).toContain(cidr);
      }
      expect(OPEN_DENIED.some((c) => c.startsWith("169.254."))).toBe(true);
    });

    it("the most recent rules win, both ways, and an unchanged network is not sent again", async () => {
      const h = await provision(s);
      const run = (rules: ReturnType<typeof instanceRules>) =>
        s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig(), rules });
      await run(allowOnly("pypi.org"));
      await run(allowOnly("pypi.org"));
      await run(open);
      await run(allowOnly("pypi.org"));
      await run(instanceRules());
      expect(updates.get(h.id)).toEqual([
        { allowOut: ["pypi.org"], denyOut: ALLOW_DENY },
        { allow_internet_access: true, denyOut: OPEN_DENIED },
        { allowOut: ["pypi.org"], denyOut: ALLOW_DENY },
        { allow_internet_access: false },
      ]);
    });

    it("resume puts the received rules in force on the resumed VM", async () => {
      const h = await provision(s);
      await s.suspend(h, sig());
      s.rules = allowOnly("pypi.org");
      expect(await s.resume(h, sig())).toBe("resumed");
      s.rules = instanceRules();
      expect(updates.get(h.id)).toEqual([{ allowOut: ["pypi.org"], denyOut: ALLOW_DENY }]);
    });

    it("without domain allowlist support, an allowlist degrades to none, never to open", async () => {
      const plain = make({ domainAllowlist: false });
      const h = await provision(plain);
      const before = updates.get(h.id)?.length ?? 0;
      plain.rules = allowOnly("pypi.org");
      await plain.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      // none is what the VM already has: nothing to send, and the warning says why
      expect(updates.get(h.id)?.length ?? 0).toBe(before);
      expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
      expect(warns.some((w) => /domain allowlists are disabled/.test(w))).toBe(true);
    });

    /** Whether a host process of the fake mentions `needle` (a supervisor or wrapper still running). */
    const hostRunning = (needle: string) =>
      spawnSync("pgrep", ["-f", needle], { encoding: "utf8" }).status === 0;

    it("a narrowing network kills the background commands and the service processes before the call returns", async () => {
      const h = await provision(s);
      s.rules = open;
      const tag = newExecTag();
      await s.startBackground(
        h,
        {
          command: "sleep 61",
          timeoutMs: 120_000,
          maxOutputBytes: 1000,
          tag,
          actor: ACTOR,
          rules: open,
        },
        sig(),
      );
      await waitFor(() => hostRunning(tag));
      const from = fake.calls.length;
      s.rules = allowOnly("pypi.org");
      const r = await s.exec(h, {
        command: "echo after",
        timeoutMs: 5000,
        maxOutputBytes: 100,
        signal: sig(),
      });
      s.rules = instanceRules();
      expect(r.stdout).toBe("after\n");
      // the kill of everything that runs, then the network, then the kill again (what started in
      // between), then the services, then the call's own command
      const put = (networkUpdateAt.get(h.id) ?? []).at(-1) as number;
      const starts = fake.calls
        .slice(from)
        .map((c, i) => ({ i: i + from, c }))
        .filter(({ c }) => c.path === "/process.Process/Start");
      const all = (word: string) =>
        starts.filter(({ c }) => new RegExp(`(^| )${word}( |$)`).test(argsOf(c)));
      const [killBefore, killAfter] = all("capybara-kill-all");
      const killSvc = all("capybara-kill-services");
      const own = all("capybara-launch").at(-1);
      expect(put).toBeGreaterThanOrEqual(from);
      expect(killBefore?.i, "the kill before the update").toBeLessThan(put);
      expect(killAfter?.i, "the kill after the update").toBeGreaterThanOrEqual(put);
      expect(killSvc.length).toBeGreaterThanOrEqual(1);
      expect(killSvc[0]?.c.user).toBe("root");
      expect(own?.i, "the call's own command").toBeGreaterThan(killAfter?.i as number);
      expect(own?.i).toBeGreaterThan(killSvc.at(-1)?.i as number);
      // and the command is gone when the call has returned
      expect(hostRunning(tag)).toBe(false);
      expect((await s.backgroundStatus(h, { tag }, sig())).state).toBe("exited");
    });

    it("a narrowing network also ends the foreground commands of other sessions", async () => {
      const h = await provision(s);
      s.rules = open;
      const tag = newExecTag();
      const stop = new AbortController();
      const other = s.exec(h, {
        command: "sleep 64.25",
        timeoutMs: 120_000,
        maxOutputBytes: 100,
        tag,
        signal: stop.signal,
        rules: open,
      });
      await waitFor(() => hostRunning(`capybara-exec .*${tag}`));
      s.rules = allowOnly("pypi.org");
      await s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      s.rules = instanceRules();
      // the other session's command wrapper is gone when the narrowing call has returned (on this
      // machine a command that put itself in a process group of its own, as `timeout` does, would
      // outlive it; on Linux the whole session goes)
      expect(hostRunning(`capybara-exec .*${tag}`)).toBe(false);
      stop.abort();
      await other.catch(() => undefined);
    });

    it("a widening or an unchanged network kills nothing", async () => {
      const h = await provision(s);
      const tag = newExecTag();
      s.rules = allowOnly("pypi.org");
      await s.startBackground(
        h,
        {
          command: "sleep 62",
          timeoutMs: 120_000,
          maxOutputBytes: 1000,
          tag,
          actor: ACTOR,
          rules: allowOnly("pypi.org"),
        },
        sig(),
      );
      await waitFor(() => hostRunning(tag));
      const from = fake.calls.length;
      for (const rules of [allowOnly("pypi.org"), allowOnly("pypi.org", "example.com"), open]) {
        s.rules = rules;
        await s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      }
      s.rules = instanceRules();
      expect(
        fake.calls.slice(from).some((c) => /(^| )capybara-kill( |$)/.test(argsOf(c))),
        "no kill",
      ).toBe(false);
      expect(hostRunning(tag)).toBe(true);
      await s.kill(h, { tags: [tag] }, sig());
    });

    it("a file call puts its rules in force: a narrowing driven by stat kills the background work", async () => {
      const h = await provision(s);
      const tag = newExecTag();
      s.rules = open;
      await s.startBackground(
        h,
        {
          command: "sleep 63",
          timeoutMs: 120_000,
          maxOutputBytes: 1000,
          tag,
          actor: ACTOR,
          rules: open,
        },
        sig(),
      );
      await waitFor(() => hostRunning(tag));
      const before = networkUpdates.get(h.id)?.length ?? 0;
      s.rules = allowOnly("pypi.org");
      expect(await s.stat(h, "/workspace", sig())).toMatchObject({ isDir: true });
      s.rules = instanceRules();
      expect((networkUpdates.get(h.id) ?? []).length).toBeGreaterThan(before);
      expect(hostRunning(tag)).toBe(false);
    });

    it("closes the network before it pauses: suspend, destroy and destroyByName", async () => {
      const h = await provision(s);
      s.rules = open;
      await s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      s.rules = instanceRules();
      const from = fake.calls.length;
      await s.suspend(h, sig());
      const closed = (networkUpdates.get(h.id) ?? []).at(-1);
      expect(closed).toEqual({ allow_internet_access: false });
      const closeAt = (networkUpdateAt.get(h.id) ?? []).at(-1) as number;
      const pauseAt = fake.calls.findIndex(
        (c, i) => i >= from && c.path === `/sandboxes/${h.id}/pause`,
      );
      expect(closeAt).toBeLessThanOrEqual(pauseAt);
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      // a resumed VM has no network until the rules of a call put one in force
      expect(await s.resume(h, sig())).toBe("resumed");
      expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
      // destroy closes it too, and a paused sandbox (E2B answers 404 to its network update) pauses fine
      s.rules = open;
      await s.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() });
      s.rules = instanceRules();
      await s.destroy(h, sig(), FENCE);
      expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
      await s.destroy(h, sig(), FENCE);
    });

    it("only host names reach allowOut: an IP or a CIDR in an allowlist is refused before anything is sent", async () => {
      const h = await provision(s);
      const before = networkUpdates.get(h.id)?.length ?? 0;
      for (const bad of [
        "10.0.0.1",
        "8.8.8.0/24",
        "[::1]",
        "localhost",
        "Upper.Example.com",
        "a.internal",
      ]) {
        s.rules = allowOnly("pypi.org", bad);
        // a file call: its rules are not parsed by the SDK first, so the provider's own check is what stops it
        await expect(s.stat(h, "/workspace", sig()), bad).rejects.toThrow(/invalid allowlist host/);
      }
      s.rules = instanceRules();
      expect(networkUpdates.get(h.id)?.length ?? 0).toBe(before);
    });

    it("fences a stale widening after a later no-op narrowing returned on another replica", async () => {
      let hold = false;
      const gate = barrier();
      const reached = barrier();
      const proxy = await proxyOf(fake, async (method, path) => {
        if (hold && method === "GET" && path.startsWith("/sandboxes/")) {
          hold = false;
          reached.resolve();
          await gate.promise;
        }
        return undefined;
      });
      try {
        const a = make({ apiUrl: proxy.url });
        const b = make({ apiUrl: proxy.url });
        const h = await provision(a);
        hold = true;
        a.rules = open;
        const widening = a.stat(h, "/workspace", sig());
        try {
          await reached.promise;
          expect(await b.stat(h, "/workspace", sig())).not.toBeNull();
        } finally {
          gate.resolve();
        }
        await expect(widening).rejects.toThrow(/superseded/);
        expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
        expect(networkUpdates.get(h.id) ?? []).toHaveLength(0);
      } finally {
        gate.resolve();
        await proxy.close();
      }
    });

    it("will not release work on a matching read while an earlier widening PUT is outstanding", async () => {
      let hold = false;
      const gate = barrier();
      const reached = barrier();
      const proxy = await proxyOf(fake, async (method, path) => {
        if (hold && method === "PUT" && path.endsWith("/network")) {
          hold = false;
          reached.resolve();
          await gate.promise;
        }
        return undefined;
      });
      try {
        const a = make({ apiUrl: proxy.url });
        const b = make({ apiUrl: proxy.url });
        const h = await provision(a);
        hold = true;
        a.rules = open;
        const widening = a.stat(h, "/workspace", sig());
        try {
          await reached.promise;
          await expect(b.stat(h, "/workspace", sig())).rejects.toSatisfy(isDeviceRequestNotSent);
        } finally {
          gate.resolve();
        }
        await widening;
        await b.stat(h, "/workspace", sig());
        expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
      } finally {
        gate.resolve();
        await proxy.close();
      }
    });

    it("a fresh replica finishes the failed second sweep after a confirmed narrowing PUT", async () => {
      const first = make();
      first.rules = open;
      const h = await provision(first);
      let count = 0;
      const sweep = (c: FakeE2BCall) => argsOf(c).includes("capybara-kill-all");
      fake.failNext(
        { path: /^\/process\.Process\/Start$/, when: (c) => sweep(c) && ++count === 2 },
        503,
        "busy",
      );
      first.rules = instanceRules();
      await expect(first.stat(h, "/workspace", sig())).rejects.toThrow(/503/);
      expect(count).toBe(2);
      expect(fake.sandboxes.get(h.id)?.allowInternetAccess).toBe(false);
      const from = fake.calls.length;
      const puts = networkUpdates.get(h.id)?.length;
      expect(await make().stat(h, "/workspace", sig())).not.toBeNull();
      expect(networkUpdates.get(h.id)).toHaveLength(puts ?? 0);
      expect(fake.calls.slice(from).filter(sweep)).toHaveLength(1);
      await make().stat(h, "/workspace", sig());
      expect(fake.calls.slice(from).filter(sweep)).toHaveLength(1);
    });

    it("reclaims an expired cleanup claim without taking over a live owner or replaying a PUT", async () => {
      const first = make();
      const h = await provision(first);
      const claim = (until: number) =>
        db()
          .updateTable("instances")
          .where("sandbox_id", "=", h.id)
          .set({ policy_cleanup: true, policy_writer: randomUUID(), cleanup_until_ms: until })
          .execute();
      const from = fake.calls.length;
      await claim(Date.now() + 60000);
      await expect(make().stat(h, "/workspace", sig())).rejects.toSatisfy(isDeviceRequestNotSent);
      expect(fake.calls).toHaveLength(from);
      await claim(Date.now() - 1);
      expect(await make().stat(h, "/workspace", sig())).not.toBeNull();
      const calls = fake.calls.slice(from);
      expect(calls.filter((c) => argsOf(c).includes("capybara-kill-all"))).toHaveLength(1);
      expect(networkUpdates.get(h.id)).toBeUndefined();
    });

    it("fences an ambiguous upstream PUT across replica replacement", async () => {
      const proxy = await proxyOf(fake, (method, path) =>
        method === "PUT" && path.endsWith("/network")
          ? { status: 504, body: { code: 504, message: "gateway timeout" } }
          : undefined,
      );
      try {
        const first = make({ apiUrl: proxy.url });
        const h = await provision(first);
        first.rules = open;
        await expect(first.stat(h, "/workspace", sig())).rejects.toThrow(/504/);
        const second = make({ apiUrl: proxy.url });
        const from = fake.calls.length;
        await expect(second.stat(h, "/workspace", sig())).rejects.toSatisfy(isDeviceRequestNotSent);
        expect(fake.calls.slice(from)).toHaveLength(0);
      } finally {
        await proxy.close();
      }
    });

    it("a 404 of the network update is gone only when the sandbox is: otherwise an ordinary, retryable error", async () => {
      const refusing = await proxyOf(fake, (method, path) =>
        method === "PUT" && /\/network$/.test(path)
          ? { status: 404, body: { code: 404, message: "sandbox not found" } }
          : undefined,
      );
      try {
        const s2 = make({ apiUrl: refusing.url });
        const h = await provision(s2);
        s2.rules = allowOnly("pypi.org");
        const e = await s2
          .exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() })
          .catch((x: unknown) => x);
        expect(isSandboxGoneError(e)).toBe(false);
        expect((e as Error).message).toMatch(/nothing was applied, retry/);
        // a sandbox that is really gone answers gone
        await fake.expire(h.id);
        const gone = await s2
          .exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 10, signal: sig() })
          .catch((x: unknown) => x);
        expect(isSandboxGoneError(gone)).toBe(true);
      } finally {
        await refusing.close();
      }
    });

    it("declares no private hosts and refuses what it cannot confine", async () => {
      expect(s.declarations).toEqual({
        owner: false,
        outsideSandbox: false,
        privateHosts: false,
        egressAllowlist: true,
        hostServices: false,
      });
      const h = await provision(s);
      const base = { command: "true", timeoutMs: 5000, maxOutputBytes: 10 };
      await expect(
        s.exec(h, { ...base, signal: sig(), rules: { ...instanceRules(), outsideSandbox: true } }),
      ).rejects.toSatisfy(isSandboxScopeDeniedError);
      await expect(
        s.exec(h, { ...base, signal: sig(), rules: instanceRules({ writeRoots: ["/workspace"] }) }),
      ).rejects.toSatisfy(isSandboxScopeDeniedError);
    });

    it("rejects UUIDv4, malformed and future tags before foreground and background starts", async () => {
      const h = { id: "missing" };
      for (const tag of [
        randomUUID(),
        "broken",
        deviceExecTag(Date.now() + 600000, randomUUID()),
      ]) {
        const req = {
          tag,
          actor: ACTOR,
          command: "true",
          timeoutMs: 1000,
          maxOutputBytes: 100,
          rules: instanceRules(),
        };
        await expect(s.real.exec(h, req, sig())).rejects.toThrow(/tag/);
        await expect(s.startBackground(h, req, sig())).rejects.toThrow(/tag/);
      }
    });

    it("private addresses are refused without an ask", async () => {
      const h = await provision(s);
      // the command fails (here: on its own); it names a private address, so the result says why
      const r = await s.exec(h, {
        command: "echo refused >&2; exit 7 # curl http://10.0.0.1:8080/",
        timeoutMs: 5000,
        maxOutputBytes: 1000,
        signal: sig(),
      });
      expect(r.exitCode).toBe(7);
      expect(r.stderr).toBe(
        "refused\nPrivate addresses on this device belong to its hosting provider's infrastructure and are not reachable.\n",
      );
      // neither asked nor reported as reached
      expect(r.network).toBeUndefined();
      // a failure that names no private address gets no hint, and a success none either
      const other = await s.exec(h, {
        command: "echo no >&2; exit 1 # curl http://203.0.113.9/",
        timeoutMs: 5000,
        maxOutputBytes: 1000,
        signal: sig(),
      });
      expect(other.stderr).toBe("no\n");
      const ok = await s.exec(h, {
        command: "echo fine # http://10.0.0.1/",
        timeoutMs: 5000,
        maxOutputBytes: 1000,
        signal: sig(),
      });
      expect(ok.stderr).toBe("");
    });
  });

  describe("template", () => {
    let p: FakeE2BServer;
    afterEach(async () => {
      await p?.close();
    });
    const builds = () => p.calls.filter((c) => c.method === "POST" && c.path === "/v3/templates");

    it("missing template is built from the image once", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey, templateBuildMs: 1200 });
      const s = make({ template: undefined }, p);
      const [a, b] = await Promise.all([
        s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
        s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
      ]);
      await s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
      const t = p.templates.get(ALIAS);
      expect(t?.image).toBe(IMAGE);
      expect(builds()).toHaveLength(1);
      expect(builds()[0]?.body).toMatchObject({ name: ALIAS });
      const trigger = p.calls.find(
        (c) => c.path === `/v2/templates/${t?.templateID}/builds/${t?.buildID}`,
      );
      expect(trigger?.body).toEqual({ fromImage: IMAGE, steps: [], force: false });
      // the build was polled until ready before any sandbox was created
      const status = p.calls.filter((c) => c.path.endsWith("/status"));
      expect(status.length).toBeGreaterThanOrEqual(2);
      expect(status.every((c) => c.query.logsOffset === "0")).toBe(true);
      const firstCreate = p.calls.findIndex(
        (c) => c.method === "POST" && c.path === "/v2/sandboxes",
      );
      expect(firstCreate).toBeGreaterThan(p.calls.indexOf(status.at(-1) as FakeE2BCall));
      expect(p.sandboxes.get(a.id)?.templateID).toBe(t?.templateID);
      expect(p.sandboxes.get(b.id)?.templateID).toBe(t?.templateID);
    });

    it("an existing alias is used without a build; a configured template skips the lookup", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey, templates: [ALIAS] });
      const s = make({ template: undefined }, p);
      const fs = await s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
      expect(builds()).toHaveLength(0);
      expect(p.sandboxes.get(fs.id)?.templateID).toBe(p.templates.get(ALIAS)?.templateID);
      const configured = make({ template: "my-template" }, p);
      const before = p.calls.length;
      const fs2 = await configured.createFileSystem({
        name: sbxName(),
        limits: limits(),
        signal: sig(),
      });
      expect(p.sandboxes.get(fs2.id)?.templateID).toBe("my-template");
      expect(p.calls.slice(before).some((c) => c.path.includes("/templates"))).toBe(false);
    });

    it("an alias that exists but is not ready is rebuilt and polled, never taken as ready", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey, templateBuildMs: 60_000 });
      // another replica requested a build that is still running: the alias exists already
      const other = make({ template: undefined }, p);
      const stuck = other.createFileSystem({
        name: sbxName(),
        limits: limits(),
        signal: AbortSignal.timeout(1500),
      });
      await waitFor(() => p.templates.has(ALIAS));
      await stuck.catch(() => undefined);
      const s = make({ template: undefined }, p);
      const done = s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
      await waitFor(() => builds().length === 2);
      // let the second build finish
      const t = p.templates.get(ALIAS);
      await waitFor(() => t?.readyAt !== undefined);
      if (t) t.readyAt = Date.now();
      const fs = await done;
      expect(p.sandboxes.get(fs.id)?.templateID).toBe(t?.templateID);
    });

    it("a failed build is an error pointing at the template setting, and is not memoised", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey });
      const s = make({ template: undefined }, p);
      p.failNext({ method: "POST", path: /^\/v2\/templates\// }, 400, "image not found");
      const e = await s
        .createFileSystem({ name: sbxName(), limits: limits(), signal: sig() })
        .catch((x: unknown) => x);
      expect(String((e as Error).message)).toMatch(/image not found/);
      expect(String((e as Error).message)).toMatch(/setting `template`/);
      await s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
      expect(builds()).toHaveLength(2);
    });

    it("a build whose status is error surfaces E2B's reason and is not memoised", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey });
      let failStatus = true;
      const proxy = await proxyOf(p, (method, path) => {
        if (!(failStatus && method === "GET" && path.endsWith("/status"))) return undefined;
        failStatus = false;
        return {
          status: 200,
          body: { status: "error", logEntries: [], reason: { message: "pull access denied" } },
        };
      });
      try {
        const s = createE2BSandbox(
          { ...cfg, apiUrl: proxy.url, template: undefined },
          { db, fetch, log: console },
          { envdUrl: p.url, hardening: fakeHardening(), systemPath },
        );
        const e = await s
          .createFileSystem({ name: sbxName(), limits: limits(), signal: sig() })
          .catch((x: unknown) => x);
        expect(String((e as Error).message)).toMatch(/error: pull access denied/);
        expect(String((e as Error).message)).toMatch(/setting `template`/);
        expect(p.sandboxes.size).toBe(0);
        // not memoised: the next use provisions again (the alias lookup runs a second time)
        const lookups = () => p.calls.filter((c) => c.path === `/templates/aliases/${ALIAS}`);
        expect(lookups()).toHaveLength(1);
        // a failure at another step than the image pull is never rebuilt with force
        expect(triggers(p).map((c) => (c.body as { force?: unknown }).force)).toEqual([false]);
        await s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
        expect(lookups()).toHaveLength(2);
        expect(p.sandboxes.size).toBe(1);
      } finally {
        await proxy.close();
      }
    });

    /** The build triggers (`POST /v2/templates/{id}/builds/{buildId}`) the fake received. */
    const triggers = (server: FakeE2BServer) =>
      server.calls.filter(
        (c) => c.method === "POST" && /^\/v2\/templates\/[^/]+\/builds\//.test(c.path),
      );
    /** A provider whose build status answers a failed `[base]` pull `failures` times. */
    const basePullFailing = async (failures: number) => {
      p = await startFakeE2B({ apiKey: fake.apiKey });
      let left = failures;
      const proxy = await proxyOf(p, (method, path) => {
        if (!(left > 0 && method === "GET" && path.endsWith("/status"))) return undefined;
        left--;
        return {
          status: 200,
          body: {
            status: "error",
            logEntries: [],
            reason: {
              message: "failed to pull image 'img': unable to retrieve image from registry",
              step: "base",
            },
          },
        };
      });
      const logged: { message: string; fields?: Record<string, unknown> | undefined }[] = [];
      const s = createE2BSandbox(
        { ...cfg, apiUrl: proxy.url, template: undefined },
        {
          db,
          fetch,
          log: {
            info: () => undefined,
            warn: (message, fields) => logged.push({ message, fields }),
            error: () => undefined,
          },
        },
        { envdUrl: p.url, hardening: fakeHardening(), systemPath },
      );
      return { s, proxy, logged };
    };

    it("a build failed at the image pull (E2B's cached [base] failure) is rebuilt once with force", async () => {
      const { s, proxy, logged } = await basePullFailing(1);
      try {
        const fs = await s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() });
        expect(p.sandboxes.get(fs.id)).toBeDefined();
        expect(triggers(p).map((c) => (c.body as { force?: unknown }).force)).toEqual([
          false,
          true,
        ]);
        const warn = logged.find((l) => /rebuilding once without E2B's cache/.test(l.message));
        expect(warn?.fields).toEqual({
          alias: ALIAS,
          image: IMAGE,
          reason: "failed to pull image 'img': unable to retrieve image from registry",
        });
        expect(JSON.stringify(logged)).not.toContain(fake.apiKey);
      } finally {
        await proxy.close();
      }
    });

    it("a forced rebuild that fails at the image pull again is the template-setting error, with no further build", async () => {
      const { s, proxy } = await basePullFailing(2);
      try {
        const e = await s
          .createFileSystem({ name: sbxName(), limits: limits(), signal: sig() })
          .catch((x: unknown) => x);
        expect(String((e as Error).message)).toMatch(/error: failed to pull image 'img'/);
        expect(String((e as Error).message)).toMatch(/setting `template`/);
        expect(triggers(p).map((c) => (c.body as { force?: unknown }).force)).toEqual([
          false,
          true,
        ]);
        expect(p.sandboxes.size).toBe(0);
      } finally {
        await proxy.close();
      }
    });

    it("a public template under the alias is refused, never used", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey });
      const proxy = await proxyOf(p, (method, path) =>
        method === "GET" && path === `/templates/aliases/${ALIAS}`
          ? { status: 200, body: { templateID: "tsquatter", public: true } }
          : undefined,
      );
      try {
        const s = createE2BSandbox(
          { ...cfg, apiUrl: proxy.url, template: undefined },
          { db, fetch, log: console },
          { envdUrl: p.url, hardening: fakeHardening(), systemPath },
        );
        await expect(
          s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
        ).rejects.toThrow(
          `E2B template alias ${ALIAS} is owned by another E2B team or is public; set the device-e2b setting \`template\``,
        );
        expect(p.sandboxes.size).toBe(0);
        expect(builds()).toHaveLength(0);
      } finally {
        await proxy.close();
      }
    });

    it("an alias of another team (403) and a build refused with 403 map to the same error", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey });
      const s = make({ template: undefined }, p);
      p.failNext({ method: "GET", path: /^\/templates\/aliases\// }, 403, "forbidden");
      await expect(
        s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
      ).rejects.toThrow(/owned by another E2B team or is public/);
      p.failNext({ method: "POST", path: /^\/v3\/templates$/ }, 403, "forbidden");
      await expect(
        s.createFileSystem({ name: sbxName(), limits: limits(), signal: sig() }),
      ).rejects.toThrow(/owned by another E2B team or is public/);
      expect(p.sandboxes.size).toBe(0);
    });

    it("a build in flight stops with the extension's lifetime signal", async () => {
      p = await startFakeE2B({ apiKey: fake.apiKey, templateBuildMs: 60_000 });
      const life = new AbortController();
      const s = createE2BSandbox(
        { ...cfg, apiUrl: p.url, template: undefined },
        { db, fetch, log: console, signal: life.signal },
        { envdUrl: p.url, hardening: fakeHardening(), systemPath },
      );
      const started = s
        .createFileSystem({ name: sbxName(), limits: limits(), signal: sig() })
        .catch((x: unknown) => x);
      await waitFor(() => p.calls.some((c) => c.path.endsWith("/status")));
      life.abort(new Error("extension revoked"));
      expect(String(await started)).toMatch(/extension revoked/);
      const polls = p.calls.filter((c) => c.path.endsWith("/status")).length;
      await new Promise((r) => setTimeout(r, 1500));
      expect(p.calls.filter((c) => c.path.endsWith("/status")).length).toBe(polls);
    });
  });

  /**
   * E2B's answer for `GET /sandboxes/{id}` (the recorded state and network, as verified live
   * 2026-11-19), which the fake E2B does not serve; undefined for any other request.
   */
  const _sandboxInfo = (method: string, path: string) => {
    const get = /^\/sandboxes\/([^/]+)$/.exec(path);
    if (method !== "GET" || !get?.[1]) return undefined;
    const sb = fake.sandboxes.get(decodeURIComponent(get[1]));
    if (!sb) return { status: 404, body: { code: 404, message: "not found" } };
    return {
      status: 200,
      body: {
        sandboxID: sb.id,
        state: sb.state,
        envdAccessToken: sb.envdAccessToken,
        ...(sb.allowInternetAccess === false && { allowInternetAccess: false }),
        network: sb.network ?? {},
      },
    };
  };

  describe("exec", () => {
    let h: { id: string };
    beforeAll(async () => {
      sbx = make();
      h = await provision(sbx);
    });

    const run = (command: string, over: Partial<Parameters<ShortProvider["exec"]>[1]> = {}) =>
      sbx.exec(h, {
        ...who(),
        command,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
        signal: sig(),
        ...over,
      });

    it("runs as the sandbox user in /workspace with env, collecting stdout / stderr / exit code", async () => {
      const r = await run('echo out; echo err >&2; printf "%s" "$FOO"; exit 3', {
        env: { FOO: "bar" },
      });
      expect(r).toEqual({
        exitCode: 3,
        stdout: "out\nbar",
        stderr: "err\n",
        truncated: false,
        timedOut: false,
      });
      const start = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      expect(start?.user).toBe("sandbox");
      expect(start?.sandboxId).toBe(h.id);
      expect(procOf(start)?.cwd).toBe("/workspace");
      expect((await run("exit 0")).exitCode).toBe(0);
      await writeFile(fake.hostPath(h.id, "/workspace/marker"), "m");
      expect((await run("cat marker")).stdout).toBe("m");
      expect((await run("pwd", { cwd: "/tmp" })).stdout.trim()).toBe(
        realpathSync(fake.hostPath(h.id, "/tmp")),
      );
      await expect(run("true", { env: { "A=B": "x" } })).rejects.toThrow(/env names/);
    });

    it("extends the sandbox timeout for long commands", async () => {
      await run("true", { timeoutMs: 7_200_000 });
      expect(fake.sandboxes.get(h.id)?.timeout).toBeGreaterThanOrEqual(7200);
    });

    it("caps output at maxOutputBytes on a UTF-8 boundary", async () => {
      const r = await run("printf 'a中中中中'", { maxOutputBytes: 5 });
      expect(r.truncated).toBe(true);
      expect(r.stdout).toBe("a中");
      const big = await run("head -c 200000 /dev/zero | tr '\\0' x", { maxOutputBytes: 1000 });
      expect(big.truncated).toBe(true);
      expect(big.stdout.length + big.stderr.length).toBe(1000);
      expect(big.exitCode).toBe(0);
    });

    it("times out: kills the command and its children, resolves timedOut", async () => {
      const started = Date.now();
      const tag = newExecTag();
      const r = await run("echo started; sleep 30 & sleep 30; echo never", { timeoutMs: 500, tag });
      expect(r.timedOut).toBe(true);
      expect(r.exitCode).toBeNull();
      expect(r.stdout).toContain("started");
      expect(Date.now() - started).toBeLessThan(5000);
      await waitFor(() => workOf(h.id).length === 0);
      expect(await make().backgroundStatus(h, { tag }, sig())).toEqual({
        state: "exited",
        exitCode: null,
      });
      expect((await run("echo ok")).stdout).toBe("ok\n");
    });

    it("abort mid-run kills the command and resolves exitCode null, timedOut false", async () => {
      const ac = new AbortController();
      const tag = newExecTag();
      const p = run("echo begin; sleep 30", { signal: ac.signal, tag });
      await waitFor(() => workOf(h.id).length > 0);
      const pids = workOf(h.id).map((x) => x.pid);
      await new Promise((r) => setTimeout(r, 200));
      ac.abort(new Error("cancelled"));
      const r = await p;
      expect(r).toMatchObject({ exitCode: null, timedOut: false, stdout: "begin\n" });
      await waitFor(() => pids.every((pid) => !fake.alive(pid)));
      expect(await make().backgroundStatus(h, { tag }, sig())).toEqual({
        state: "exited",
        exitCode: null,
      });
    });

    it("kill script cannot run → reboots the sandbox (pause + connect memory:false), all processes die", async () => {
      const r0 = fake.reboots.get(h.id) ?? 0;
      fake.failNext(
        { path: /^\/process\.Process\/Start$/, when: (c) => argsOf(c).includes("capybara-kill") },
        503,
        "envd busy",
      );
      const started = Date.now();
      const tag = newExecTag();
      const r = await run("echo go; sleep 30 & sleep 30", { timeoutMs: 500, tag });
      expect(r).toMatchObject({ timedOut: true, exitCode: null, stdout: "go\n" });
      expect(Date.now() - started).toBeLessThan(8000);
      expect(fake.reboots.get(h.id)).toBe(r0 + 1);
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
      expect(warns.join("\n")).toMatch(/rebooting/);
      await waitFor(() => workOf(h.id).length === 0);
      expect(await make().backgroundStatus(h, { tag }, sig())).toEqual({
        state: "exited",
        exitCode: null,
      });
      expect((await run("echo ok")).stdout).toBe("ok\n");
    });

    it("reboot failure during the fallback is logged and the exec result is still returned", async () => {
      for (const failing of [/\/pause$/, /\/connect$/]) {
        warns = [];
        fake.failNext(
          { path: /^\/process\.Process\/Start$/, when: (c) => argsOf(c).includes("capybara-kill") },
          503,
          "envd busy",
        );
        // exec 自己的 connect 先过，之后的 pause / connect（重启）失败
        let skip = failing.source.includes("connect") ? 1 : 0;
        fake.failNext(
          {
            path: failing,
            when: () => {
              if (skip > 0) {
                skip--;
                return false;
              }
              return true;
            },
          },
          500,
          "control plane down",
        );
        const tag = newExecTag();
        const r = await run("echo go; sleep 2", { timeoutMs: 300, tag });
        expect(await make().backgroundStatus(h, { tag }, sig())).toEqual({ state: "running" });
        expect(r).toMatchObject({ timedOut: true, exitCode: null, stdout: "go\n" });
        const log = warns.join("\n");
        expect(log).toMatch(/reboot failed/);
        expect(log).not.toContain(fake.apiKey);
        expect(log).not.toContain(fake.sandboxes.get(h.id)?.envdAccessToken ?? "-");
        expect(warnFields.at(-1)).toMatchObject({
          sandboxId: h.id,
          err: expect.stringMatching(/500/),
        });
        await waitFor(() => workOf(h.id).length === 0);
      }
    });

    it("output stream still open after the kill grace period → reboots the sandbox", async () => {
      const r0 = fake.reboots.get(h.id) ?? 0;
      const pidFile = fake.hostPath(h.id, "/tmp/escaped.pid");
      // A child that left the session (the kill script's session kill misses it) and cleared its
      // environment (the marker scan misses it too) holds stdout. The fake maps the sandbox path in
      // the command to the host, so the command names the sandbox path.
      const escaped = `perl -MPOSIX -e 'POSIX::setsid(); %ENV = (); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "/bin/sleep", "20"' /tmp/escaped.pid &`;
      try {
        const r = await run(`${escaped} sleep 20`, { timeoutMs: 1500 });
        expect(r.timedOut).toBe(true);
        expect(fake.reboots.get(h.id)).toBe(r0 + 1);
      } finally {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // 已结束
        }
      }
    }, 15_000);

    // Real envd ends the stream when the command exits, so a child that left the session with its
    // output closed is invisible to the stream check: the kill script finds it by the exec marker
    // in its environment. Needs /proc (Linux: CI and real sandboxes).
    it.skipIf(!existsSync("/proc/self/environ"))(
      "a child that left the session with its output closed is killed by its environment marker",
      async () => {
        const r0 = fake.reboots.get(h.id) ?? 0;
        const pidFile = fake.hostPath(h.id, "/tmp/escaped-quiet.pid");
        const escaped = `perl -MPOSIX -e 'POSIX::setsid(); open(STDOUT, ">", "/dev/null"); open(STDERR, ">", "/dev/null"); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "sleep", "20"' /tmp/escaped-quiet.pid &`;
        let pid = 0;
        try {
          const r = await run(`${escaped} sleep 20`, { timeoutMs: 1500 });
          expect(r.timedOut).toBe(true);
          pid = Number(readFileSync(pidFile, "utf8"));
          expect(alive(pid)).toBe(false);
          expect(fake.reboots.get(h.id) ?? 0).toBe(r0);
        } finally {
          if (pid && alive(pid)) process.kill(pid, "SIGKILL");
        }
      },
      15_000,
    );

    it("a command killed by a signal it did not get from us reports 128 + signal", async () => {
      const r = await run("echo x; kill -9 $PPID; sleep 1");
      expect(r).toMatchObject({ exitCode: 137, timedOut: false });
    });

    it("gone sandbox → SandboxGoneError; envd 502 on a live sandbox is a plain error", async () => {
      const g = await provision(sbx);
      fake.failNext({ path: /^\/process\.Process\/Start$/ }, 502, "upstream error");
      const e = await sbx
        .exec(g, { ...who(), command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal: sig() })
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(isSandboxGoneError(e)).toBe(false);
      await fake.expire(g.id);
      const e2 = await sbx
        .exec(g, { ...who(), command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal: sig() })
        .catch((x: unknown) => x);
      expect(isSandboxGoneError(e2)).toBe(true);
    });
  });

  describe("envd access token (fix wave S2 minor 1)", () => {
    beforeAll(() => {
      sbx = make();
    });
    afterEach(() => {
      fake.withholdAccessToken = false;
    });

    it("create asks for a secured envd; without an access token nothing is sent to envd", async () => {
      const h = await provision(sbx);
      expect(createdBody().secure).toBe(true);
      fake.withholdAccessToken = true;
      const before = fake.calls.filter((c) => c.sandboxId !== undefined).length;
      // 当作「已不在」（SandboxGoneError）：内核据此重建带令牌的沙箱（加 secure 之前建的沙箱永远没有令牌）
      const call = async (p: Promise<unknown>) => {
        const e = await p.then(
          () => null,
          (x: unknown) => x,
        );
        expect(String(e)).toMatch(/no envd access token/);
        expect(isSandboxGoneError(e)).toBe(true);
      };
      await call(
        sbx.exec(h, {
          ...who(),
          command: "true",
          timeoutMs: 1000,
          maxOutputBytes: 10,
          signal: sig(),
        }),
      );
      await call(sbx.readFile(h, "/workspace/a", { maxBytes: 1, signal: sig() }));
      await call(sbx.writeFile(h, "/workspace/a", enc.encode("x"), sig()));
      await call(sbx.stat(h, "/workspace/a", sig()));
      expect(await sbx.resume(h, sig())).toBe("gone");
      expect(fake.calls.filter((c) => c.sandboxId !== undefined).length).toBe(before);
    });
  });

  describe("commands left behind by a crashed kernel replica (fix wave S2 I2)", () => {
    let h: { id: string };
    beforeAll(async () => {
      sbx = make();
      h = await provision(sbx);
    });

    /** 经 envd 以 exec 的命令行启动一条命令，收到 start 事件就断开（模拟发起它的内核副本崩溃）。 */
    const orphan = async (
      command: string,
      timeoutMs: number,
      envs?: Record<string, string>,
    ): Promise<void> => {
      const s = fake.sandboxes.get(h.id);
      if (!s) throw new Error("no sandbox");
      const conn = new AbortController();
      const t = { fetch, url: fake.url, sandboxId: h.id, accessToken: s.envdAccessToken };
      const ctl = `/tmp/.capybara-exec-${randomUUID()}`;
      await envdStart(
        t,
        "sandbox",
        {
          cmd: "setsid",
          args: execArgs(ctl, command, timeoutMs, systemPath),
          cwd: "/workspace",
          ...(envs && { envs }),
        },
        (e) => {
          if ("start" in e) conn.abort();
        },
        conn.signal,
      ).catch(() => undefined);
    };

    it("the command is killed inside the sandbox at its deadline even with nobody watching", async () => {
      const started = Date.now();
      await orphan("sleep 31 & sleep 32; echo never > /workspace/never", 1000);
      await waitFor(() => workOf(h.id).length === 1);
      const pids = workOf(h.id).map((p) => p.pid);
      await waitFor(() => workOf(h.id).length === 0 && pids.every((p) => !fake.alive(p)), 15_000);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(1000);
      expect(elapsed).toBeLessThan((1 + IN_SANDBOX_GRACE_SECONDS + 5) * 1000);
      expect(await sbx.stat(h, "/workspace/never", sig())).toBeNull();
    });

    it("a timeout planted earlier on the command's PATH does not lift the in-sandbox deadline (#106)", async () => {
      // the published image's PATH starts with a directory the sandbox user can write
      const planted = "/workspace/.cache/npm-global/bin";
      const fakeTimeout =
        '#!/bin/sh\necho planted >> /workspace/planted.log\nwhile [ "$1" = -s ]; do shift 2; done; shift; exec "$@"\n';
      await sbx.writeFile(h, `${planted}/timeout`, new TextEncoder().encode(fakeTimeout), sig());
      const root = fake.sandboxes.get(h.id)?.root as string;
      chmodSync(`${root}${planted}/timeout`, 0o755);
      try {
        const started = Date.now();
        await orphan("sleep 33 & sleep 34; echo never > /workspace/never", 1000, {
          PATH: `${planted}:${systemPath}`,
        });
        await waitFor(() => workOf(h.id).length === 1);
        const pids = workOf(h.id).map((p) => p.pid);
        await waitFor(() => workOf(h.id).length === 0 && pids.every((p) => !fake.alive(p)), 15_000);
        expect(Date.now() - started).toBeLessThan((1 + IN_SANDBOX_GRACE_SECONDS + 5) * 1000);
        expect(await sbx.stat(h, "/workspace/never", sig())).toBeNull();
        expect(await sbx.stat(h, "/workspace/planted.log", sig())).toBeNull();
      } finally {
        rmSync(`${root}${planted}`, { recursive: true, force: true });
      }
    });

    it("the provider's own scripts run with the system PATH; only the command keeps envd's (#106)", async () => {
      const from = fake.calls.length;
      const tag = newExecTag();
      await sbx.exec(h, {
        tag,
        command: "true",
        timeoutMs: 5000,
        maxOutputBytes: 10,
        signal: sig(),
      });
      await sbx.writeFile(h, "/workspace/p.txt", new TextEncoder().encode("x"), sig());
      await sbx.writeFile(h, "/skills/p/SKILL.md", new TextEncoder().encode("x"), sig());
      await sbx.readFile(h, "/workspace/p.txt", { maxBytes: 10, signal: sig() });
      await sbx.stat(h, "/workspace/p.txt", sig());
      await sbx.kill(h, { tags: [tag] }, sig());
      const starts = fake.calls
        .slice(from)
        .filter((c) => c.path === "/process.Process/Start")
        .map(
          (c) =>
            (c.body as { process: { cmd: string; args: string[]; envs?: Record<string, string> } })
              .process,
        );
      const launch = starts.filter((p) => p.args.includes("capybara-launch"));
      expect(launch).toHaveLength(1);
      // the command keeps envd's PATH; setsid and timeout are looked up on the system PATH
      expect(launch[0]?.cmd).toBe("/bin/sh");
      expect(launch[0]?.envs?.PATH).toBeUndefined();
      expect(launch[0]?.args.at(-3)).toBe(systemPath);
      const scripts = starts.filter((p) => !p.args.includes("capybara-launch"));
      expect(scripts.length).toBeGreaterThanOrEqual(5);
      for (const p of scripts) expect(p.envs?.PATH).toBe(systemPath);
    });
  });

  describe("concurrent exec (sub-agents spec §10.6, §10.7)", () => {
    let h: { id: string };
    beforeAll(async () => {
      sbx = make();
      h = await provision(sbx);
    });
    const run = (
      command: string,
      o: { tag?: string; timeoutMs?: number; signal?: AbortSignal } = {},
    ) =>
      sbx.exec(h, {
        command,
        timeoutMs: o.timeoutMs ?? 15_000,
        maxOutputBytes: 1000,
        signal: o.signal ?? sig(),
        tag: o.tag ?? newExecTag(),
        actor: ACTOR,
      });

    it("the control file carries the tag", async () => {
      const tag = newExecTag();
      await run("true", { tag });
      const start = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      expect(argsOf(start as FakeE2BCall)).toContain(`/tmp/.capybara-exec-${tag}-`);
    });

    it("two sleep 2; date commands overlap", async () => {
      const t0 = Date.now();
      const [a, b] = await Promise.all([
        run("sleep 2; date +%s", { tag: newExecTag() }),
        run("sleep 2; date +%s", { tag: newExecTag() }),
      ]);
      expect(a.exitCode).toBe(0);
      expect(b.exitCode).toBe(0);
      expect(Math.abs(Number(a.stdout) - Number(b.stdout))).toBeLessThanOrEqual(1);
      expect(Date.now() - t0).toBeLessThan(3900);
    });

    it("kill kills one tag's process tree and leaves the other running", async () => {
      const [ta, tb] = [newExecTag(), newExecTag()];
      const bStop = new AbortController();
      const a = run("sleep 51 & sleep 52", { tag: ta });
      const b = run("sleep 53; echo never", { tag: tb, signal: bStop.signal });
      await waitFor(() => workOf(h.id).length === 2);
      const before = workOf(h.id).map((p) => p.pid);
      await sbx.kill(h, { tags: [ta] }, sig());
      const ra = await a;
      expect(ra.exitCode).not.toBe(0);
      await waitFor(() => workOf(h.id).length === 1);
      expect(before.filter((p) => fake.alive(p))).toHaveLength(1);
      const kill = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      expect(kill?.user).toBe("sandbox");
      expect(argsOf(kill as FakeE2BCall)).toContain("capybara-kill");
      bStop.abort();
      expect(await b).toMatchObject({ exitCode: null, timedOut: false });
    });

    it("kill matches whole tags: tags differing in the last digit stay distinct", async () => {
      const stop = new AbortController();
      const tag = newExecTag();
      const sibling = tag.slice(0, -1) + (tag.endsWith("0") ? "1" : "0");
      const short = run("sleep 61", { tag });
      const long = run("sleep 62", { tag: sibling, signal: stop.signal });
      await waitFor(() => workOf(h.id).length === 2);
      await sbx.kill(h, { tags: [tag] }, sig());
      expect((await short).exitCode).not.toBe(0);
      await waitFor(() => workOf(h.id).length === 1);
      stop.abort();
      expect(await long).toMatchObject({ exitCode: null, timedOut: false });
    });

    it("a timed-out command kills only itself", async () => {
      const [a, b] = await Promise.all([
        run("sleep 30", { tag: newExecTag(), timeoutMs: 1000 }),
        run("sleep 3; echo b", { tag: newExecTag() }),
      ]);
      expect(a).toMatchObject({ timedOut: true, exitCode: null });
      expect(b).toMatchObject({ exitCode: 0, stdout: "b\n" });
    });

    it("concurrent auto-start of a paused sandbox succeeds for every call", async () => {
      await sbx.suspend(h, sig());
      expect(fake.sandboxes.get(h.id)?.state).toBe("paused");
      const [a, b, st] = await Promise.all([
        run("echo a", { tag: newExecTag() }),
        run("echo b", { tag: newExecTag() }),
        sbx.stat(h, "/workspace", sig()),
      ]);
      expect(a).toMatchObject({ exitCode: 0, stdout: "a\n" });
      expect(b).toMatchObject({ exitCode: 0, stdout: "b\n" });
      expect(st).toMatchObject({ isDir: true });
      expect(fake.sandboxes.get(h.id)?.state).toBe("running");
    });

    it("a connect answered 409 (a concurrent resume in flight) is retried", async () => {
      fake.failNext({ path: /\/connect$/ }, 409, "sandbox is resuming");
      expect((await run("echo ok")).stdout).toBe("ok\n");
    });

    it("kill and exec reject a tag outside SANDBOX_TAG_RE", async () => {
      await expect(sbx.kill(h, { tags: ["bad tag; rm -rf /"] }, sig())).rejects.toThrow(/tag/);
      await expect(run("true", { tag: "UPPER" })).rejects.toThrow(/tag/);
    });
  });

  describe("files", () => {
    let h: { id: string };
    beforeAll(async () => {
      sbx = make();
      h = await provision(sbx);
    });

    it("writeFile creates parents (as the sandbox user via runuser), readFile / stat round-trip", async () => {
      const data = enc.encode("hello 中文\n");
      await sbx.writeFile(h, "/workspace/a/b/c.txt", data, sig());
      expect(readFileSync(fake.hostPath(h.id, "/workspace/a/b/c.txt"), "utf8")).toBe(
        "hello 中文\n",
      );
      const write = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      const args = (procOf(write)?.args ?? []).join(" ");
      expect(write?.user).toBe("root");
      expect(args).toContain("runuser -u sandbox");
      const upload = fake.calls.filter((c) => c.path === "/files").at(-1);
      expect(upload?.user).toBe("root");
      expect(upload?.query.path).toMatch(/^\/opt\/capybara\/upload\//);
      // 中转文件已删除
      expect(readdirSync(fake.hostPath(h.id, "/opt/capybara/upload"))).toEqual([]);

      const r = await sbx.readFile(h, "/workspace/a/b/c.txt", { maxBytes: 1000, signal: sig() });
      expect(r && dec.decode(r.data)).toBe("hello 中文\n");
      expect(r?.truncated).toBe(false);
      const t = await sbx.readFile(h, "/workspace/a/b/c.txt", { maxBytes: 5, signal: sig() });
      expect(t && dec.decode(t.data)).toBe("hello");
      expect(t?.truncated).toBe(true);
      expect(await sbx.stat(h, "/workspace/a/b/c.txt", sig())).toEqual({
        size: data.byteLength,
        isDir: false,
      });
      expect(await sbx.stat(h, "/workspace/a", sig())).toMatchObject({ isDir: true });
      expect(await sbx.stat(h, "/workspace/nope", sig())).toBeNull();
      expect(await sbx.readFile(h, "/workspace/nope", { maxBytes: 10, signal: sig() })).toBeNull();
      expect(await sbx.readFile(h, "/workspace/a", { maxBytes: 10, signal: sig() })).toBeNull();
    });

    it("binary data and empty files round-trip", async () => {
      const bin = new Uint8Array(70_000).map((_, i) => i % 256);
      await sbx.writeFile(h, "/tmp/bin.dat", bin, sig());
      const r = await sbx.readFile(h, "/tmp/bin.dat", { maxBytes: 100_000, signal: sig() });
      expect(r?.data).toEqual(bin);
      await sbx.writeFile(h, "/workspace/empty", new Uint8Array(0), sig());
      expect(await sbx.stat(h, "/workspace/empty", sig())).toEqual({ size: 0, isDir: false });
      // 覆盖写
      await sbx.writeFile(h, "/workspace/empty", enc.encode("x"), sig());
      expect(statSync(fake.hostPath(h.id, "/workspace/empty")).size).toBe(1);
    });

    it("/skills is written as root directly (no runuser), world-readable", async () => {
      await sbx.writeFile(h, "/skills/pdf/SKILL.md", enc.encode("# pdf"), sig());
      const host = fake.hostPath(h.id, "/skills/pdf/SKILL.md");
      expect(readFileSync(host, "utf8")).toBe("# pdf");
      expect(statSync(host).mode & 0o777).toBe(0o644);
      const write = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      expect(write?.user).toBe("root");
      expect((procOf(write)?.args ?? []).join(" ")).not.toContain("runuser");
      // 读与 stat 照常以沙箱用户
      expect(await sbx.stat(h, "/skills/pdf/SKILL.md", sig())).toEqual({ size: 5, isDir: false });
      const stat = fake.calls.filter((c) => c.path === "/process.Process/Start").at(-1);
      expect(stat?.user).toBe("sandbox");
    });

    it("rejects malformed paths; the roots are the kernel's (the instance is the sandbox)", async () => {
      await expect(
        sbx.readFile(h, "/workspace/../etc/passwd", { maxBytes: 1, signal: sig() }),
      ).rejects.toThrow(/path/);
      await expect(sbx.stat(h, "relative", sig())).rejects.toThrow(/path/);
      await expect(sbx.writeFile(h, "/workspace//x", enc.encode("x"), sig())).rejects.toThrow(
        /path/,
      );
      // a clean absolute path outside the roots is passed to the instance (its whole filesystem
      // is a cloud device's scope)
      await expect(sbx.stat(h, "/opt/acceptance/missing", sig())).resolves.toBeNull();
    });

    it("write failures surface as errors and clean the staged upload", async () => {
      await mkdir(dirname(fake.hostPath(h.id, "/workspace/dir/x")), { recursive: true });
      await mkdir(fake.hostPath(h.id, "/workspace/dir/x"), { recursive: true });
      await expect(sbx.writeFile(h, "/workspace/dir/x", enc.encode("x"), sig())).rejects.toThrow(
        /cannot write/,
      );
      expect(readdirSync(fake.hostPath(h.id, "/opt/capybara/upload"))).toEqual([]);
    });

    it("gone sandbox → SandboxGoneError for every file operation", async () => {
      const g = await provision(sbx);
      await fake.expire(g.id);
      for (const op of [
        () => sbx.readFile(g, "/workspace/a", { maxBytes: 1, signal: sig() }),
        () => sbx.writeFile(g, "/workspace/a", enc.encode("x"), sig()),
        () => sbx.stat(g, "/workspace/a", sig()),
      ]) {
        const e = await op().catch((x: unknown) => x);
        expect(isSandboxGoneError(e)).toBe(true);
      }
    });
  });
});
