import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FakeDriver, FakeRegistry } from "../../daemon/fake-driver.js";
import { type SessionMeta, SessionStore } from "../../daemon/sessions.js";
import { admittedRequest, removeDir, startTestDaemon, turnEnded } from "./helpers.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(open).mockReset();
  vi.mocked(rename).mockReset();
});

const meta: SessionMeta = {
  conversationId: "c",
  orgId: "org",
  accountId: "owner",
  deviceId: "device",
  kind: "claude",
  cwd: process.cwd(),
  mode: "manual",
  running: false,
  pendingTurns: [],
  handled: [],
};

// Fail just one metadata replacement. Later cleanup writes must still reach the disk.
function rejectIdentityWrite(id: string) {
  const write = SessionStore.prototype.write;
  let rejected = false;
  vi.spyOn(SessionStore.prototype, "write").mockImplementation(async function (
    this: SessionStore,
    next,
  ) {
    if (!rejected && next.driverSessionId === id) {
      rejected = true;
      throw Error("session storage failure");
    }
    await write.call(this, next);
  });
  return () => rejected;
}

it("does not publish a rejected session event through a later turn completion", async () => {
  const log = vi.fn();
  const d = await startTestDaemon({ registry: new FakeRegistry(), log });
  try {
    const rejected = rejectIdentityWrite("fake-c");
    expect(
      await admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "c",
        kind: "claude",
        cwd: process.cwd(),
        text: "hello",
        messageId: "m1",
      }),
    ).toMatchObject({ ok: true });
    await d.events.next(turnEnded("c"));
    expect(rejected()).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("session storage failure"));
    const stored = await new SessionStore(d.stateDir).read("c");
    expect(stored).toMatchObject({ running: false, pendingTurns: [] });
    expect(stored).not.toHaveProperty("driverSessionId");
  } finally {
    await d.stop();
    removeDir(d.stateDir);
  }
});

it("keeps the previous driver identity when failed launch persistence is followed by cleanup", async () => {
  const d = await startTestDaemon({ registry: new FakeRegistry() });
  try {
    const store = new SessionStore(d.stateDir);
    await store.write({ ...meta, driverSessionId: "previous", driverVersion: "v1" });
    const rejected = rejectIdentityWrite("replacement");
    vi.spyOn(FakeDriver.prototype, "resume").mockImplementationOnce(async (_id, opts) => {
      await opts.launch?.persist?.({ sessionId: "replacement", cwd: opts.cwd, version: "v2" });
      return true;
    });
    expect(
      await admittedRequest(d.socketPath, {
        op: "send",
        conversationId: "c",
        messageId: "m2",
        text: "hello",
        interrupt: false,
      }),
    ).toMatchObject({ ok: false });
    expect(rejected()).toBe(true);
    const stored = await store.read("c");
    expect(stored).toMatchObject({
      running: false,
      pendingTurns: [],
      driverSessionId: "previous",
      driverVersion: "v1",
    });
    expect(stored).not.toHaveProperty("driverCwd");
  } finally {
    await d.stop();
    removeDir(d.stateDir);
  }
});

it("syncs parent links, the private staging file and the replacement directory in order", async () => {
  const state = mkdtempSync(join(tmpdir(), "journal-"));
  try {
    const store = new SessionStore(state);
    const dir = store.dir("c");
    const file = join(dir, "meta.json");
    const steps: string[] = [];
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await fs.open(path, flags, mode);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        steps.push(flags === "wx" ? "file" : String(path));
        await sync();
      });
      return handle;
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      steps.push("rename");
      await fs.rename(from, to);
    });
    await store.write(meta);
    expect(steps).toEqual([state, join(state, "sessions"), "file", "rename", dir]);
    const fixed = join(dir, "meta.json.tmp");
    writeFileSync(fixed, "leave me alone");
    vi.mocked(rename).mockRejectedValueOnce(new Error("rename failed"));
    await expect(store.write({ ...meta, running: true })).rejects.toThrow("rename failed");
    expect(await store.read("c")).toEqual(meta);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readFile(fixed, "utf8")).toBe("leave me alone");
    expect(readdirSync(dir).sort()).toEqual(["meta.json", "meta.json.tmp"]);
    const temps = vi.mocked(open).mock.calls.filter(([, flags]) => flags === "wx");
    expect(temps).toHaveLength(2);
    expect(temps[0]?.[0]).not.toBe(temps[1]?.[0]);
  } finally {
    removeDir(state);
  }
});

it.each(["parent", "file", "directory"])(
  "rejects a failed %s sync and retries cleanly",
  async (stage) => {
    const state = mkdtempSync(join(tmpdir(), "journal-"));
    try {
      const store = new SessionStore(state);
      const dir = store.dir("c");
      const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let injected = false;
      let parentSyncs = 0;
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        const handle = await fs.open(path, flags, mode);
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          if (path === state) parentSyncs++;
          const matches =
            (stage === "parent" && path === state) ||
            (stage === "file" && flags === "wx") ||
            (stage === "directory" && path === dir);
          if (!injected && matches) {
            injected = true;
            throw Error("sync failed");
          }
          await sync();
        });
        return handle;
      });
      await expect(store.write(meta)).rejects.toThrow("sync failed");
      // Once rename has succeeded the new record is visible even if syncing its directory failed.
      expect(readdirSync(dir)).toEqual(stage === "directory" ? ["meta.json"] : []);
      await store.write({ ...meta, driverSessionId: "retry" });
      expect(parentSyncs).toBe(2);
      expect(await store.read("c")).toEqual({ ...meta, driverSessionId: "retry" });
    } finally {
      removeDir(state);
    }
  },
);
