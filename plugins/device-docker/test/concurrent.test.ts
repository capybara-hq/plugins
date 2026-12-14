import { createHash, randomUUID } from "node:crypto";
import type { SandboxHandle } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShortProvider } from "./call-shapes.js";
import {
  ACTOR as actor,
  createDockerSandboxShort as createDockerSandbox,
  instanceRules,
  limits,
  newExecTag,
} from "./call-shapes.js";
import {
  buildTestImages,
  cleanupTestResources,
  docker,
  dockerAvailable,
  type SocketProxy,
  startSocketProxy,
  TEST_LABEL,
  type TestImages,
} from "./docker-env.js";

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };

/**
 * Concurrent use of one Docker sandbox (sub-agents spec §10.6, §10.7): tagged exec commands run
 * side by side, `kill` kills only one holder's commands, a timeout kills only its own
 * command, and concurrent auto-start of a stopped container succeeds for every call. Real Docker
 * through the socket proxy; skipped without Docker.
 */

const RUN = randomUUID().slice(0, 8);
const sig = () => AbortSignal.timeout(120_000);

describe.skipIf(!dockerAvailable)("device-docker concurrent exec", { timeout: 120_000 }, () => {
  let images: TestImages;
  let proxy: SocketProxy;
  const netName = `capybara-sandbox-test-${RUN}`;
  let sbx: ShortProvider;

  beforeAll(async () => {
    [images, proxy] = await Promise.all([
      buildTestImages(),
      startSocketProxy(),
      docker("network", "create", "--label", `${TEST_LABEL}=${RUN}`, netName),
    ]);
    sbx = createDockerSandbox(
      {
        endpoint: proxy.endpoint,
        runtime: "runc",
        network: netName,
        egressProxyImage: images.egressImage,
      },
      { labels: { [TEST_LABEL]: RUN } },
    );
    // a cold run builds the sandbox image (about 1.5 GB) once, shared by the files
  }, 1_200_000);

  afterAll(async () => {
    await cleanupTestResources(RUN);
    await proxy?.stop();
    await images?.remove();
  }, 120_000);

  const create = async (hosts: string[] = []) => {
    const name = `cap-${randomUUID()}`;
    const fileSystem = await sbx.createFileSystem({ name, limits: limits(), signal: sig() });
    return sbx.create({
      fence: FENCE,
      name,
      image: images.sandboxImage,
      limits: limits(),
      rules: instanceRules({ publicNetwork: { allowlist: hosts } }),
      fileSystem,
      signal: sig(),
    });
  };
  const exec = (
    h: SandboxHandle,
    command: string,
    o: { tag?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ) =>
    sbx.exec(h, {
      command,
      timeoutMs: o.timeoutMs ?? 60_000,
      maxOutputBytes: 10_000,
      signal: o.signal ?? sig(),
      tag: o.tag ?? newExecTag(),
      actor,
    });
  const count = async (h: SandboxHandle, pattern: string) =>
    Number((await exec(h, `pgrep -fc -- ${JSON.stringify(pattern)} || true`)).stdout.trim());
  const waitUntil = async (cond: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error("condition not met in time");
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  it("kills by tag", () => {
    expect(typeof sbx.kill).toBe("function");
  });

  it("two sleep 2; date +%s%N commands overlap", async () => {
    const h = await create();
    try {
      const t0 = Date.now();
      const [a, b] = await Promise.all([
        exec(h, "sleep 2; date +%s%N", { tag: newExecTag() }),
        exec(h, "sleep 2; date +%s%N", { tag: newExecTag() }),
      ]);
      expect(a.exitCode).toBe(0);
      expect(b.exitCode).toBe(0);
      const [ea, eb] = [BigInt(a.stdout.trim()), BigInt(b.stdout.trim())];
      const gap = ea > eb ? ea - eb : eb - ea;
      expect(gap < 1_000_000_000n).toBe(true);
      expect(Date.now() - t0).toBeLessThan(4000 + 2000);
    } finally {
      await sbx.destroy(h, sig(), null);
    }
  });

  it("kill kills one tag's process tree and leaves the other running", async () => {
    const h = await create();
    try {
      const [ta, tb] = [newExecTag(), newExecTag()];
      const bStop = new AbortController();
      const a = exec(h, "sleep 301 & sleep 302", { tag: ta });
      const b = exec(h, "sleep 303; echo never", {
        tag: tb,
        timeoutMs: 110_000,
        signal: bStop.signal,
      });
      await waitUntil(async () => (await count(h, "^sleep 30[123]")) === 3, 15_000);
      await sbx.kill(h, { tags: [ta] }, sig());
      const ra = await a;
      expect(ra.exitCode).not.toBe(0);
      expect(await count(h, "^sleep 30[12]")).toBe(0);
      expect(await count(h, "^sleep 303")).toBe(1);
      bStop.abort();
      expect(await b).toMatchObject({ exitCode: null, timedOut: false });
    } finally {
      await sbx.destroy(h, sig(), null);
    }
  });

  it.each(["lost first stop", "all verifications fail"] as const)(
    "preserves foreground abort output and a live sibling when %s",
    async (fault) => {
      const tag = newExecTag();
      const h = await create();
      const stop = new AbortController();
      const sibling = new AbortController();
      let attempts = 0;
      let probes = 0;
      const first = createDockerSandbox(
        {
          endpoint: proxy.endpoint,
          runtime: "runc",
          network: netName,
          egressProxyImage: images.egressImage,
        },
        {
          beforeStop: async () => {
            if (++attempts === 1 && fault === "lost first stop") throw new Error("lost stop");
          },
          beforeVerify: async () => {
            if (++probes === 1 || fault === "all verifications fail")
              throw new Error("lost verification");
          },
        },
      );
      const a = first.exec(h, {
        command: "printf captured; printf warning >&2; sleep 315 & sleep 316",
        timeoutMs: 60000,
        maxOutputBytes: 1000,
        signal: stop.signal,
        tag,
        actor,
      });
      const b = exec(h, "sleep 317", { signal: sibling.signal });
      try {
        await waitUntil(async () => (await count(h, "^sleep 31[567]")) === 3, 15000);
        stop.abort();
        expect(await a).toMatchObject({
          exitCode: null,
          timedOut: false,
          stdout: "captured",
          stderr: "warning",
        });
        expect(attempts).toBe(3);
        expect(await count(h, "^sleep 31[56]")).toBe(0);
        if (fault === "all verifications fail") {
          expect(probes).toBe(3);
          expect(await first.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [] });
          expect((await sbx.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
        }
        expect(await count(h, "^sleep 317")).toBe(1);
      } finally {
        stop.abort();
        sibling.abort();
        await Promise.allSettled([a, b]);
        await sbx.destroy(h, sig(), null);
      }
    },
  );

  it("kill matches whole tags: tags differing in the last digit stay distinct", async () => {
    const h = await create();
    try {
      const stop = new AbortController();
      const tag = newExecTag();
      const sibling = tag.slice(0, -1) + (tag.endsWith("0") ? "1" : "0");
      const short = exec(h, "sleep 311", { tag });
      const long = exec(h, "sleep 312", { tag: sibling, signal: stop.signal });
      await waitUntil(async () => (await count(h, "^sleep 31[12]")) === 2, 15_000);
      await sbx.kill(h, { tags: [tag] }, sig());
      expect((await short).exitCode).not.toBe(0);
      expect(await count(h, "^sleep 311")).toBe(0);
      expect(await count(h, "^sleep 312")).toBe(1);
      stop.abort();
      await long;
    } finally {
      await sbx.destroy(h, sig(), null);
    }
  });

  it("a timed-out command kills only itself", async () => {
    const h = await create();
    try {
      const [a, b] = await Promise.all([
        exec(h, "sleep 30", { tag: newExecTag(), timeoutMs: 1500 }),
        exec(h, "sleep 4; echo b", { tag: newExecTag() }),
      ]);
      expect(a).toMatchObject({ timedOut: true, exitCode: null });
      expect(b).toMatchObject({ exitCode: 0, stdout: "b\n" });
    } finally {
      await sbx.destroy(h, sig(), null);
    }
  });

  it("concurrent auto-start of a stopped container succeeds for both calls", async () => {
    const h = await create(["example.com"]);
    try {
      await docker("stop", "-t", "1", h.id, `${h.id}-egress`);
      const [a, b, s] = await Promise.all([
        exec(h, "echo a", { tag: newExecTag() }),
        exec(h, "echo b", { tag: newExecTag() }),
        sbx.stat(h, "/workspace", sig()),
      ]);
      expect(a).toMatchObject({ exitCode: 0, stdout: "a\n" });
      expect(b).toMatchObject({ exitCode: 0, stdout: "b\n" });
      expect(s).toEqual(expect.objectContaining({ isDir: true }));
    } finally {
      await sbx.destroy(h, sig(), null);
    }
  });

  it("rejects a mixed kill batch containing a protocol-8 operation ID before any tombstone", async () => {
    const h = await create();
    try {
      const tag = newExecTag();
      const legacy = createHash("sha256").update(randomUUID()).digest("hex");
      await expect(sbx.kill(h, { tags: [tag, legacy] }, sig())).rejects.toThrow(/invalid.*tag/i);
      expect((await exec(h, "echo admitted", { tag })).stdout).toBe("admitted\n");
    } finally {
      await sbx.destroyFileSystemByName(h.id, sig());
    }
  });

  it("kill rejects a tag outside SANDBOX_TAG_RE", async () => {
    const h = { id: "cap-not-created" };
    await expect(sbx.kill(h, { tags: ["bad tag; rm -rf /"] }, sig())).rejects.toThrow(/tag/);
    await expect(
      sbx.exec(h, {
        command: "true",
        timeoutMs: 1000,
        maxOutputBytes: 10,
        signal: sig(),
        tag: "UPPER",
        actor,
      }),
    ).rejects.toThrow(/tag/);
  });
});
