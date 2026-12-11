import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKGROUND_DIR,
  BACKGROUND_SCRIPT,
  execStatus,
  parseStatusAnswer,
  parseTailAnswer,
} from "../src/operations.js";

/**
 * The background supervisor and its readers (`BACKGROUND_SCRIPT`, standard-library python3) run
 * for real on this machine: the framed spool, the exit record, the windows split by stream without
 * cutting a UTF-8 character, the cap, and the `.ran` marker that says a tag ran. What needs a
 * Linux `/proc` (a live wrapper) is covered by the live tests.
 */

const py = (op: string, request: unknown) => {
  const r = spawnSync("python3", ["-I", "-c", BACKGROUND_SCRIPT, op], {
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`python3 failed: ${r.stderr}`);
  return r.stdout;
};

const tags: string[] = [];
const newTag = () => {
  const t = randomUUID();
  tags.push(t);
  return t;
};
const scratch = mkdtempSync(join(tmpdir(), "bg-script-"));

afterAll(() => {
  for (const t of tags)
    for (const ext of [".exit", ".spool", ".trunc", ".pid"])
      rmSync(`${BACKGROUND_DIR}/${t}${ext}`, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

/** Launches `script` as the command of a new tag and waits for its exit record. */
async function run(script: string, maxOut = 1_000_000) {
  const tag = newTag();
  py("launch", { tag, argv: ["/bin/sh", "-c", script], maxOut });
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

  it("a tag nothing remembers is unknown; a .ran marker says it ran", () => {
    expect(execStatus(parseStatusAnswer(py("status", { tag: newTag() })))).toEqual({
      state: "unknown",
    });
    const tag = newTag();
    const marker = `/tmp/.capybara-exec-${tag}-${randomUUID()}.ran`;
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
});
