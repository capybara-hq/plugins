import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { toExternalEvents } from "../../daemon/events.js";
import { vendorFailure } from "../../daemon/failure.js";

const binding = { treeId: "t", turnId: "m" };

it("masks credentials before writing a UTF-8 bounded diagnostic to the outbox", () => {
  const diagnostic = "Bearer sensitive sk-sensitive " + "界".repeat(600);
  const events = toExternalEvents(
    { type: "turn", state: "failed", code: "network", diagnostic },
    binding,
  );
  expect(parseExternalEvents(events)).toEqual(events);
  const turn = events[0];
  if (turn?.type !== "external_turn") throw Error("missing turn");
  expect(turn.payload).toEqual({
    ...binding,
    state: "failed",
    code: "network",
    diagnostic: expect.stringMatching(/^Bearer \[REDACTED\] \[REDACTED\] 界+$/),
  });
  expect(Buffer.byteLength(turn.payload.diagnostic ?? "")).toBeLessThanOrEqual(1024);
});

it("never mirrors internal English errors as a diagnostic", () => {
  expect(
    toExternalEvents({ type: "turn", state: "failed", error: "missing initiator" }, binding),
  ).toEqual([{ type: "external_turn", payload: { ...binding, state: "failed", code: "other" } }]);
});

it.each([
  ["No conversation found with session ID abc", "resume_failed"],
  ["Not logged in", "not_logged_in"],
  ["rate limit exceeded", "rate_limit"],
  ["quota exceeded", "quota"],
  ["policy denied", "policy"],
  ["socket ECONNRESET", "network"],
  ["unknown vendor issue", "other"],
])("classifies %s", (message, code) => {
  expect(vendorFailure(message)).toMatchObject({ failureCode: code, diagnostic: message });
});

it("does not leak URL credentials when truncation would hide the delimiter", () => {
  const diagnostic =
    "x".repeat(990) + " https://account:sensitive" + "z".repeat(50) + "@example.invalid";
  const events = toExternalEvents(
    { type: "turn", state: "failed", code: "network", diagnostic },
    binding,
  );
  expect(JSON.stringify(events)).not.toContain("sensitive");
  expect(events[0]?.payload).toMatchObject({ state: "failed", code: "network" });
});
