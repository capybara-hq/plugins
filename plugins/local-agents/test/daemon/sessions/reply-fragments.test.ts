import { EXTERNAL_EVENT_LIMITS, type ExternalEvent } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { toExternalEvents } from "../../../daemon/events.js";
import { ReplyFragments } from "../../../daemon/sessions/reply-fragments.js";

const size = EXTERNAL_EVENT_LIMITS.textBytes;
const message = (messageId = "reply", text = "visible") =>
  ({ type: "message", messageId, text }) as const;

function capture(...messages: ReturnType<typeof message>[]) {
  const evidence = new ReplyFragments();
  for (const m of messages) evidence.observe(m, toExternalEvents(m));
  return evidence;
}

describe("first visible reply fragments", () => {
  it("requires the exact local identity and returns only the first message once", () => {
    const first = message("a/b-1", "first sentinel");
    const next = message("a_b-1-1", "second sentinel");
    const evidence = capture(first, next);
    expect(JSON.stringify(evidence)).not.toContain("sentinel");
    expect(evidence.finish(first.messageId)).toEqual(["a_b-1"]);
    expect(evidence.finish(first.messageId)).toBeUndefined();
    for (const proof of [undefined, "a_b-1", next.messageId]) {
      expect(capture(first, next).finish(proof)).toBeUndefined();
    }
    expect(capture().finish("reply")).toBeUndefined();
  });

  it("preserves a blank leading fragment and a whole astral character at the byte boundary", () => {
    const m = message("part-9", `${" ".repeat(size - 1)}🦦尾`);
    expect(capture(m).finish(m.messageId)).toEqual(["part-9", "part-9-1"]);
  });

  it("uses the real escaping split even when the original fits the raw byte limit", () => {
    const m = message("reply", '"'.repeat(size));
    const events = toExternalEvents(m);
    expect(events).toHaveLength(2);
    expect(capture(m).finish("reply")).toEqual(["reply", "reply-1"]);
    const evidence = new ReplyFragments();
    evidence.observe(m, [
      {
        type: "external_message",
        payload: { messageId: "reply", role: "assistant", text: m.text },
      },
    ]);
    expect(evidence.finish("reply")).toBeUndefined();
  });

  it.each(["", " \t\n"])("never skips a blank assistant message %j", (blank) => {
    const first = message("blank", blank);
    expect(capture(first).finish("blank")).toBeUndefined();
    expect(capture(first, message()).finish("reply")).toBeUndefined();
  });

  it("rejects collisions after replacement, truncation, or suffixing, including later duplicates", () => {
    const prefix = "a".repeat(120);
    const cases = [
      [message(), message()],
      [message("a/b"), message("a_b")],
      [message(`${prefix}x`), message(`${prefix}y`)],
      [message("a", "x".repeat(size + 1)), message("a-1")],
      [message("a-1"), message("a", "x".repeat(size + 1))],
      [message(), message("later"), message("later", "conflict")],
    ];
    for (const group of cases)
      expect(capture(...group).finish(group[0]?.messageId)).toBeUndefined();
  });

  it("rejects missing, reordered, altered or malformed fragments permanently", () => {
    const m = message("id", `${"a".repeat(size)}🦦`);
    const events = toExternalEvents(m);
    const [first, last] = events;
    if (first?.type !== "external_message" || last?.type !== "external_message") throw Error();
    const bad = (changes: object) => [first, { ...last, payload: { ...last.payload, ...changes } }];
    const cases = [
      [],
      [first],
      [last],
      [last, first],
      [first, last, last],
      [first, null],
      [first, {}],
      [first, { type: "external_activity" }],
      [first, Object.create(last)],
      [first, { ...last, payload: null }],
      new Array(2),
      bad({ extra: "unexpected" }),
      [
        first,
        {
          ...last,
          payload: Object.defineProperty({ ...last.payload }, "text", {
            get() {
              throw Error("must not read accessor");
            },
          }),
        },
      ],
      bad({ role: "user" }),
      bad({ text: "altered" }),
      bad({ messageId: "id" }),
      bad({ messageId: "id-2" }),
      bad({ messageId: "!" }),
      bad({ messageId: "x".repeat(129) }),
    ];
    for (const projection of cases) {
      const evidence = new ReplyFragments();
      evidence.observe(m, projection as ExternalEvent[]);
      evidence.observe(message(), toExternalEvents(message()));
      expect(evidence.finish("reply")).toBeUndefined();
      const invalid = new ReplyFragments();
      invalid.observe(m, projection as ExternalEvent[]);
      expect(invalid.finish("id")).toBeUndefined();
    }
  });

  it("rejects invalid sources and a dropped later projection", () => {
    for (const id of ["", " ", "x".repeat(129)])
      expect(capture(message(id)).finish(id)).toBeUndefined();
    expect(capture(message("reply", "\ud800")).finish("reply")).toBeUndefined();
    const evidence = capture(message());
    evidence.observe(message("later"), []);
    expect(evidence.finish("reply")).toBeUndefined();
  });

  it("fails closed when later messages exhaust collision tracking", () => {
    const messages = Array.from({ length: 1001 }, (_, index) => message(String(index)));
    expect(capture(...messages).finish("0")).toBeUndefined();
  });

  it("accepts exactly 50 fragments and never truncates a 51st", () => {
    const text = "a".repeat(50 * size);
    expect(capture(message("reply", text)).finish("reply")).toHaveLength(50);
    expect(capture(message("reply", `${text}b`)).finish("reply")).toBeUndefined();
  });
});
