import { describe, expect, it } from "vitest";
import { SessionCommands } from "../../../daemon/drivers/session-commands.js";

function active(source: "acp" | "claude" = "acp") {
  const commands = new SessionCommands(source, 1);
  commands.confirm(1, "s");
  return commands;
}

describe("session command observations", () => {
  it("keeps spelling and namespaces and distinguishes missing, null and blank input hints", () => {
    const commands = active();
    expect(commands.read(1, "s")).toBeUndefined();
    commands.observe(1, "s", [
      { name: "/Team:Check.me-2_3", url: "ignored", _meta: { source: "ignored" } },
      { name: "统计", description: "Counts", input: null },
      { name: "search", input: { hint: "" } },
      { name: "summarize", input: { hint: "<topic>", template: "ignored" } },
    ]);
    expect(commands.read(1, "s")).toStrictEqual({
      source: "acp",
      commands: [
        { name: "Team:Check.me-2_3" },
        { name: "统计", description: "Counts", acceptsInput: false },
        { name: "search", acceptsInput: true, hint: "" },
        { name: "summarize", acceptsInput: true, hint: "<topic>" },
      ],
    });
    commands.observe(1, "s", []);
    expect(commands.read(1, "s")).toEqual({ source: "acp", commands: [] });
    commands.observe(1, "s", undefined);
    expect(commands.read(1, "s")).toBeUndefined();
  });

  it("copies fields on replacement and returns independent defensive reads", () => {
    const commands = active();
    const raw = { name: "first", input: { hint: "query" } };
    commands.observe(1, "s", [raw]);
    raw.name = "changed";
    raw.input.hint = "altered";
    const copy = commands.read(1, "s");
    if (!copy?.commands[0]) throw Error("Missing snapshot");
    copy.commands[0].name = "tampered";
    copy.commands.pop();
    expect(commands.read(1, "s")?.commands).toStrictEqual([
      { name: "first", acceptsInput: true, hint: "query" },
    ]);
    expect(JSON.stringify(commands)).toBe("{}");
    commands.observe(1, "s", [{ name: "replacement" }]);
    expect(commands.read(1, "s")?.commands).toEqual([{ name: "replacement" }]);
  });

  it("keeps only the latest early ACP report and waits for matching confirmation", () => {
    const commands = new SessionCommands("acp", 1);
    commands.observe(1, "old", [{ name: "unrelated" }]);
    commands.observe(1, "s", [{ name: "pending" }]);
    commands.observe(1, "s", [{ name: "latest" }]);
    commands.observe(0, "s", []);
    commands.confirm(0, "s");
    expect(commands.read(1, "s")).toBeUndefined();
    commands.confirm(1, "s");
    expect(commands.read(1, "s")?.commands).toEqual([{ name: "latest" }]);
    commands.observe(1, "s", [{ name: "confirmed" }]);
    commands.confirm(1, "s");
    expect(commands.read(1, "s")?.commands).toEqual([{ name: "confirmed" }]);
  });

  it("drops staged or confirmed commands only for the matching session and epoch", () => {
    const commands = new SessionCommands("acp", 2);
    commands.observe(2, "s", [{ name: "early" }]);
    commands.clearMatching(2, "s");
    commands.confirm(2, "s");
    expect(commands.read(2, "s")).toBeUndefined();

    const other = new SessionCommands("acp", 2);
    other.observe(2, "s", [{ name: "kept" }]);
    other.clearMatching(2, "foreign");
    other.clearMatching(1, "s");
    other.confirm(2, "s");
    expect(other.read(2, "s")?.commands).toEqual([{ name: "kept" }]);
    other.clearMatching(2, "foreign");
    other.clearMatching(1, "s");
    expect(other.read(2, "s")?.commands).toEqual([{ name: "kept" }]);
    other.clearMatching(2, "s");
    expect(other.read(2, "s")).toBeUndefined();
  });

  it("cannot adopt a different, invalid or retired early update", () => {
    const commands = new SessionCommands("acp", 1);
    commands.observe(1, "wrong", [{ name: "pending" }]);
    commands.confirm(1, "s");
    expect(commands.read(1, "s")).toBeUndefined();
    expect(commands.read(1, "wrong")).toBeUndefined();
    for (const id of [undefined, "", "a b", "s\n", "s".repeat(257)]) {
      const invalid = new SessionCommands("acp", 1);
      invalid.observe(1, id, []);
      invalid.confirm(1, id);
      expect(invalid.read(1, id)).toBeUndefined();
    }
    const retired = new SessionCommands("acp", 1);
    retired.observe(1, "s", []);
    retired.reset();
    retired.confirm(1, "s");
    retired.observe(1, "s", []);
    expect(retired.read(1, "s")).toBeUndefined();
  });

  it("isolates late callbacks on resume and drops observations on scope and identity changes", () => {
    const commands = new SessionCommands("acp", 2, "s");
    commands.observe(2, "s", [{ name: "fresh" }]);
    commands.observe(2, "other", []);
    commands.confirm(2, "s");
    commands.observe(1, "s", []);
    commands.observe(2, "other", []);
    commands.clear(1);
    expect(commands.read(1, "s")).toBeUndefined();
    expect(commands.read(2, "other")).toBeUndefined();
    expect(commands.read(2, "s")?.commands).toEqual([{ name: "fresh" }]);
    commands.clear(2);
    expect(commands.read(2, "s")).toBeUndefined();
    commands.observe(2, "s", []);
    expect(commands.read(2, "s")?.commands).toEqual([]);
    commands.confirm(2, "other");
    commands.observe(2, "other", []);
    expect(commands.read(2, "s")).toBeUndefined();
    expect(commands.read(2, "other")).toBeUndefined();
    expect(active().read(1, "s")).toBeUndefined();
  });

  it("accepts only Claude names from a confirmed binding", () => {
    const commands = new SessionCommands("claude", 1);
    commands.observe(1, "s", ["/early"]);
    commands.confirm(1, "s");
    expect(commands.read(1, "s")).toBeUndefined();
    commands.observe(1, "s", ["/help", "team:review"]);
    expect(commands.read(1, "s")).toStrictEqual({
      source: "claude",
      commands: [{ name: "help" }, { name: "team:review" }],
    });
    commands.observe(1, "s", [{ name: "ACP" }]);
    expect(commands.read(1, "s")).toBeUndefined();
    commands.observe(1, "s", ["ß", "SS"]);
    expect(commands.read(1, "s")).toBeUndefined();
  });

  it("drops the entire observation on malformed names, duplicate names or unsafe text", () => {
    const commands = active();
    for (const item of [
      null,
      1,
      [],
      "name",
      {},
      { name: true },
      ...[
        "",
        "/",
        "//x",
        ".x",
        "_x",
        " x",
        "a b",
        "a/b",
        "a\\b",
        "a\n",
        "a\u202e",
        "a\u200b",
        "a\0",
        "/FIRST",
        "first",
        "First",
      ].map((name) => ({ name })),
      { name: "a", description: null },
      { name: "a", description: "hello\u2066" },
      { name: "a", description: "hello\u2028" },
      { name: "a", input: { hint: "foo\x1b" } },
      { name: "a", input: { hint: "\ud800" } },
      { name: "a", input: { hint: 1 } },
      { name: "a", input: {} },
      { name: "a", input: "none" },
    ]) {
      commands.observe(1, "s", [{ name: "previous" }]);
      commands.observe(1, "s", [{ name: "first" }, item]);
      expect(commands.read(1, "s"), JSON.stringify(item)).toBeUndefined();
    }
  });

  it("enforces UTF-8 field limits after removing the optional slash", () => {
    const commands = active();
    const name = "号".repeat(32);
    const description = "é".repeat(256);
    const hint = "💬".repeat(64);
    for (const excess of [
      { name: `${name}a` },
      { description: `${description}a` },
      { input: { hint: `${hint}a` } },
    ]) {
      const item = { name: `/${name}`, description, input: { hint } };
      commands.observe(1, "s", [item]);
      expect(commands.read(1, "s")?.commands).toEqual([
        { name, description, acceptsInput: true, hint },
      ]);
      commands.observe(1, "s", [{ ...item, ...excess }]);
      expect(commands.read(1, "s")).toBeUndefined();
    }
  });

  it("rejects oversized lists before visiting their items", () => {
    const commands = active();
    const items = Array.from({ length: 128 }, (_, i) => ({ name: String(i) }));
    commands.observe(1, "s", items);
    expect(commands.read(1, "s")?.commands).toHaveLength(128);
    items.push({ name: "extra" });
    Object.defineProperty(items, 0, {
      get: () => {
        throw Error("Unexpected access");
      },
    });
    commands.observe(1, "s", items);
    expect(commands.read(1, "s")).toBeUndefined();
  });

  it("counts the JSON envelope, escaping and separators at the exact aggregate limit", () => {
    const commands = active();
    const items = Array.from({ length: 64 }, (_, i) => ({
      name: String(i),
      description: i === 0 ? "" : '"'.repeat(242),
    }));
    const first = items[0];
    if (!first) throw Error("Missing first item");
    const remaining = 32768 - Buffer.byteLength(JSON.stringify({ source: "acp", commands: items }));
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(512);
    first.description = "x".repeat(remaining);
    commands.observe(1, "s", items);
    expect(commands.read(1, "s")?.commands).toEqual(items);
    first.description += "x";
    commands.observe(1, "s", items);
    expect(commands.read(1, "s")).toBeUndefined();
  });

  it("does not manufacture availability from reviewed Codex goal syntax", () => {
    const reviewed = [
      { text: "/goal", operation: "thread/goal/get" },
      { text: "/goal objective", operation: "thread/goal/set" },
      { text: "/goal pause", operation: "thread/goal/set" },
      { text: "/goal resume", operation: "thread/goal/set" },
      { text: "/goal clear", operation: "thread/goal/clear" },
    ];
    // @ts-expect-error Reviewed Codex syntax cannot be a source of live command reports.
    const unsupported = new SessionCommands("codex", 1);
    unsupported.confirm(1, "s");
    unsupported.observe(1, "s", [{ name: "goal" }]);
    expect(unsupported.read(1, "s")).toBeUndefined();
    for (const source of ["acp", "claude"] as const) {
      const commands = active(source);
      commands.observe(1, "s", reviewed);
      expect(commands.read(1, "s")).toBeUndefined();
    }
  });
});

it("invalidates command proof even across equivalent notifications and unknown states", () => {
  const list = active();
  const proof = () => list.capture(1, "s");
  expect(list.capture(2, "s")).toBeUndefined();
  expect(list.capture(1, "wrong")).toBeUndefined();
  const unknown = proof();
  expect(unknown?.observation).toEqual({ state: "unknown" });
  list.clear(1);
  expect(unknown?.current()).toBe(false);
  list.observe(1, "s", []);
  const empty = proof();
  expect(empty?.observation).toEqual({ state: "reported", source: "acp", commands: [] });
  list.observe(1, "other", []);
  expect(empty?.current()).toBe(true);
  list.observe(1, "s", []);
  expect(empty?.current()).toBe(false);
  const replacement = proof();
  list.observe(1, "s", null);
  expect(replacement?.current()).toBe(false);
  const invalid = proof();
  expect(invalid?.observation).toEqual({ state: "unknown" });
  list.reset();
  expect(invalid?.current()).toBe(false);
  expect(proof()).toBeUndefined();
});
