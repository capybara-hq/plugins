import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKGROUND_KEEP,
  backgroundScript,
  execStatus,
  parseLaunchAnswer,
  parseStatusAnswer,
  parseTailAnswer,
} from "../src/operations.js";
import { execArgs, execControlPath, SYSTEM_PATH } from "../src/provider.js";

/**
 * The background supervisor and its readers (`backgroundScript`, standard-library python3) run
 * for real on this machine: the framed spool, the exit record, the windows split by stream without
 * cutting a UTF-8 character, the cap, and the `.ran` marker that says a tag ran. What needs a
 * Linux `/proc` (a live wrapper) is covered by the live tests.
 */

/** The records directory of these tests (the real one is under /var/lib). */
const dir = mkdtempSync(join(tmpdir(), "bg-records-"));

const py = (op: string, request: unknown) => {
  const r = spawnSync("python3", ["-I", "-c", backgroundScript(dir), op], {
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`python3 failed: ${r.stderr}`);
  return r.stdout;
};

const newTag = () => randomUUID();
const scratch = mkdtempSync(join(tmpdir(), "bg-script-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

/** Launches `script` as the command of a new tag and waits for its exit record. */
async function run(script: string, maxOut = 1_000_000) {
  const tag = newTag();
  const launched = parseLaunchAnswer(
    py("launch", { tag, argv: ["/bin/sh", "-c", script], maxOut }),
  );
  expect(launched.launched).toBe(true);
  for (let i = 0; i < 400; i++) {
    const a = parseStatusAnswer(py("status", { tag }));
    if (a.state === "exited") return { tag, code: a.code };
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("the command did not end");
}

const tail = (tag: string, from: number, max: number) =>
  parseTailAnswer(py("tail", { tag, from, max }));

describe("background script", () => {
  it.runIf(process.platform === "linux")(
    "the exit sweep preserves an outstanding launch handshake",
    () => {
      const tag = newTag();
      const ctl = execControlPath(tag);
      const argv = [
        "/usr/bin/setsid",
        ...execArgs(ctl, "exit 124", 5000, SYSTEM_PATH, dir, scratch),
      ];
      // Keep the original marked launcher alive through the full post-exit sweep.
      const program = `${backgroundScript(dir)}
end = time.monotonic() + 10
while not os.path.exists(path(req["tag"], ".exit")) and time.monotonic() < end:
    time.sleep(0.01)
`;
      const launch = spawnSync("python3", ["-I", "-c", program, "launch"], {
        input: JSON.stringify({
          tag,
          argv,
          wrapper: true,
          maxOut: 1024,
          timeoutMs: 5000,
          stopDir: scratch,
        }),
        encoding: "utf8",
        env: { ...process.env, CAPYBARA_EXEC: ctl },
      });
      expect(launch.signal).toBeNull();
      expect(parseLaunchAnswer(launch.stdout).launched).toBe(true);
      expect(parseStatusAnswer(py("status", { tag }))).toEqual({ state: "exited", code: 124 });
    },
  );

  it("distinguishes a supervised deadline after the command closes both output streams", async () => {
    const tag = newTag();
    py("launch", {
      tag,
      argv: ["/bin/sh", "-c", "exec >/dev/null 2>&1; exec sleep 2"],
      maxOut: 1024,
      timeoutMs: 100,
      stopDir: scratch,
    });
    await expect
      .poll(() => execStatus(parseStatusAnswer(py("status", { tag }))))
      .toEqual({ state: "exited", exitCode: null, timedOut: true });
  });

  it("cancellation wins over timeout when a stop barrier arrives during execution", async () => {
    const tag = newTag();
    py("launch", {
      tag,
      argv: ["/bin/sh", "-c", 'touch "$1"; exec sleep 2', "test", join(scratch, tag)],
      maxOut: 1024,
      timeoutMs: 500,
      stopDir: scratch,
    });
    await expect
      .poll(() => execStatus(parseStatusAnswer(py("status", { tag }))))
      .toEqual({ state: "exited", exitCode: null });
    expect(existsSync(join(scratch, tag))).toBe(true);
  });

  it("rejects contradictory timeout evidence", () => {
    for (const code of [124, 137, 0])
      expect(() =>
        parseStatusAnswer(JSON.stringify({ state: "exited", code, timedOut: true })),
      ).toThrow();
  });

  it("records the exit code and spools both streams, in the order they arrived", async () => {
    const { tag, code } = await run(
      "printf out1; sleep 0.1; printf err1 >&2; sleep 0.1; printf out2; exit 3",
    );
    expect(code).toBe(3);
    const all = tail(tag, 0, 100);
    expect(all).toEqual({ stdout: "out1out2", stderr: "err1", nextByte: 12, truncated: false });
    // windows continue where the last stopped, in combined bytes
    const first = tail(tag, 0, 5);
    expect(first.nextByte).toBe(5);
    const rest = tail(tag, first.nextByte, 100);
    expect(first.stdout + rest.stdout).toBe("out1out2");
    expect(first.stderr + rest.stderr).toBe("err1");
    // at the end, and for a tag that never ran: empty, the next byte stays
    expect(tail(tag, 12, 10)).toEqual({ stdout: "", stderr: "", nextByte: 12, truncated: false });
    expect(tail(randomUUID(), 7, 10)).toEqual({
      stdout: "",
      stderr: "",
      nextByte: 7,
      truncated: false,
    });
  });

  it("a signal's end reads as no exit code", async () => {
    const { code } = await run("kill -9 $$");
    expect(code).toBeNull();
  });

  it("never splits a UTF-8 character across windows", async () => {
    const { tag } = await run("printf '你好世界'");
    let from = 0;
    let text = "";
    for (let i = 0; i < 12 && from < 12; i++) {
      const t = tail(tag, from, 4);
      expect(t.stdout).not.toContain("�");
      expect(t.nextByte).toBeGreaterThan(from);
      text += t.stdout;
      from = t.nextByte;
    }
    expect(text).toBe("你好世界");
  });

  it("keeps at most maxOut bytes and says more was dropped", async () => {
    const { tag } = await run("printf 0123456789", 4);
    expect(tail(tag, 0, 100)).toEqual({ stdout: "0123", stderr: "", nextByte: 4, truncated: true });
  });

  it("writes the entire managed stream even when multiple chunks exceed the tail cap", async () => {
    const tag = newTag();
    const outputPath = join(realpathSync(scratch), "full-output");
    py("launch", {
      tag,
      argv: ["python3", "-c", "import sys; sys.stdout.write('a' * 150000 + 'end')"],
      maxOut: 65536,
      background: { outputPath, retainUntilMs: Date.now() + 60000 },
    });
    await expect
      .poll(() => parseStatusAnswer(py("status", { tag })).state, { timeout: 10000 })
      .toBe("exited");
    expect(tail(tag, 0, 65536)).toMatchObject({ stdout: "a".repeat(65536), truncated: true });
    const bytes = readFileSync(outputPath, "utf8");
    expect(bytes).toHaveLength(150003);
    expect(bytes).toEqual(`${"a".repeat(150000)}end`);
  });

  it("a tag nothing remembers is unknown; a .ran marker says it ran", () => {
    expect(execStatus(parseStatusAnswer(py("status", { tag: newTag() })))).toEqual({
      state: "unknown",
    });
    const tag = newTag();
    const marker = `${dir}/${tag}.ran`;
    writeFileSync(marker, "");
    try {
      expect(execStatus(parseStatusAnswer(py("status", { tag })))).toEqual({
        state: "exited",
        exitCode: null,
      });
      // a tag that only starts with this one is not this one
      expect(execStatus(parseStatusAnswer(py("status", { tag: tag.slice(0, 8) })))).toEqual({
        state: "unknown",
      });
    } finally {
      rmSync(marker, { force: true });
    }
  });

  it("a tag launches once: a repeated start answers the first start's time and starts nothing", async () => {
    const tag = newTag();
    const argv = ["/bin/sh", "-c", "printf first; sleep 0.2"];
    const first = parseLaunchAnswer(py("launch", { tag, argv, maxOut: 100 }));
    expect(first.launched).toBe(true);

    const again = parseLaunchAnswer(
      py("launch", { tag, argv: ["/bin/sh", "-c", "printf second"], maxOut: 100 }),
    );
    expect(again).toEqual({ launched: false, startedAt: first.startedAt });
    for (let i = 0; i < 400 && parseStatusAnswer(py("status", { tag })).state !== "exited"; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(tail(tag, 0, 100).stdout).toBe("first");
  });

  it("a stale start marker cannot be reclaimed after a crash", () => {
    const tag = newTag();
    const marker = join(dir, `${tag}.start`);
    writeFileSync(marker, "");
    const retry = () => py("launch", { tag, argv: ["/bin/sh", "-c", "true"], maxOut: 10 });
    expect(() => retry()).toThrow(/launched/);
    expect(execStatus(parseStatusAnswer(py("status", { tag })))).toEqual({ state: "running" });
    const old = new Date(Date.now() - 60000);
    utimesSync(marker, old, old);
    expect(() => retry()).toThrow(/launched/);
  });

  it("does not confirm a failed supervisor launch or run the command on retry", () => {
    const tag = newTag();
    expect(() => py("launch", { tag, argv: ["/no-such-command"], maxOut: 1024 })).toThrow(
      /not confirmed/,
    );
    expect(() => py("launch", { tag, argv: ["/bin/echo", "again"], maxOut: 1024 })).toThrow(
      /launched/,
    );
    expect(existsSync(join(dir, `${tag}.launched`))).toBe(false);
  });

  it("only old output goes: every tag's exit record and start marker stay", async () => {
    const retained = newTag();
    const outputPath = join(scratch, "managed", "log");
    py("launch", {
      tag: retained,
      argv: ["/bin/sh", "-c", "printf abc; printf def >&2"],
      maxOut: 100,
      background: { outputPath, retainUntilMs: Date.now() + 600000 },
    });
    await expect
      .poll(() => parseStatusAnswer(py("status", { tag: retained })).state, { timeout: 10000 })
      .toBe("exited");
    // Fill the retention window with finished records and trigger real pruning through
    // the next launch. Only the number of newer records matters, not process scheduling.
    const oldest = await run("printf old");
    const tags = [oldest.tag];
    for (let i = 0; i < BACKGROUND_KEEP + 5; i++) {
      const tag = newTag();
      tags.push(tag);
      writeFileSync(join(dir, `${tag}.start`), "1");
      writeFileSync(join(dir, `${tag}.exit`), JSON.stringify({ code: 0 }));
      writeFileSync(join(dir, "spool", `${tag}.spool`), "");
    }
    await run("printf trigger");
    expect(tail(oldest.tag, 0, 100).stdout).toBe("");
    expect(readFileSync(outputPath, "utf8")).toBe("abcdef");
    expect(tail(retained, 0, 100)).toEqual({
      stdout: "abc",
      stderr: "def",
      nextByte: 6,
      truncated: false,
    });
    const files = new Set(readdirSync(dir));
    const spools = new Set(readdirSync(join(dir, "spool")));
    // only the commands that run have a pid record: nothing to list for the finished ones
    for (let n = 0; n < 500 && readdirSync(join(dir, "run")).length > 0; n++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(readdirSync(join(dir, "run"))).toEqual([]);
    for (const tag of tags) {
      expect(files.has(`${tag}.exit`), tag).toBe(true);
      expect(files.has(`${tag}.start`), tag).toBe(true);
    }
    expect(tags.filter((t) => spools.has(`${t}.spool`)).length).toBeLessThanOrEqual(
      BACKGROUND_KEEP + 1,
    );
    // a pruned output answers empty; the exit code is still there
    const pruned = tags.find((t) => !spools.has(`${t}.spool`));
    expect(pruned).toBeDefined();
    expect(tail(pruned as string, 0, 10).stdout).toBe("");
    expect(execStatus(parseStatusAnswer(py("status", { tag: pruned }))).state).toBe("exited");
  });
});
