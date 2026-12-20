import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import type { ModelCase, ModelObservation } from "@capybara-hq/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { EMBED, SEED } from "../fixtures.js";

const key = "CAPYBARA_TEST_ARK_API_KEY";
const model = process.env.CAPYBARA_TEST_ARK_CHAT_MODEL || SEED;
const embedding = process.env.CAPYBARA_TEST_ARK_EMBED_MODEL || EMBED;
const accessKeyId = "CAPYBARA_TEST_ARK_ACCESS_KEY_ID";
const secretAccessKey = "CAPYBARA_TEST_ARK_SECRET_ACCESS_KEY";

// rc.109 requires bearer placements even for the optional signed management fields (core#2405).
function needsSigningFix() {
  const entry = createRequire(import.meta.url).resolve("@capybara-hq/testing");
  return (
    JSON.parse(readFileSync(resolve(entry, "../../package.json"), "utf8")).version ===
    "0.1.0-rc.109"
  );
}

const skip = !process.env[key]
  ? `${key} unset`
  : process.platform !== "linux"
    ? "live comparison requires Linux isolation"
    : needsSigningFix()
      ? "testing rc.109 lacks core#2405"
      : undefined;

function chat(id: string, tool = false): ModelRequest {
  // model-provider@2 supports auto and none. Require the prompted call in the observation.
  const text = tool
    ? 'Call lookup once with city "Paris". Do not answer in text.'
    : "Reply with just the number four.";
  return {
    model: id,
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    tools: tool
      ? [
          {
            name: "lookup",
            description: "Look up a city.",
            inputSchema: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        ]
      : [],
    maxOutputTokens: 96,
    params: { temperature: 0, thinking: "off" },
  };
}

const cases = {
  chat: { kind: "chat", request: chat(model) },
  tool: { kind: "chat", request: chat(model, true) },
  embedding: { kind: "embedding", request: { model: embedding, input: ["A small red boat."] } },
  invalid: { kind: "chat", request: chat("capybara-invalid-model") },
} satisfies Record<string, ModelCase>;

function summary(name: string, tier: string, value: ModelObservation) {
  const row = { case: name, tier };
  if ("errorKind" in value) return { ...row, status: value.errorKind };
  if ("type" in value)
    return {
      ...row,
      status: value.stopReason,
      input: value.usage.inputTokens,
      output: value.usage.outputTokens,
    };
  if ("vectors" in value) return { ...row, status: "embedded", input: value.usage.inputTokens };
  return { ...row, status: "unexpected" };
}

function cosine(a: number[], b: number[]) {
  const dot = (x: number[], y: number[]) => x.reduce((sum, n, i) => sum + n * (y[i] ?? 0), 0);
  return dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
}

function compare(name: string, a: ModelObservation, b: ModelObservation) {
  if (name === "invalid" || "errorKind" in a || "errorKind" in b) {
    const inProcess = "errorKind" in a ? a.errorKind : "ok";
    const isolated = "errorKind" in b ? b.errorKind : "ok";
    if (
      name === "invalid" &&
      inProcess !== "ok" &&
      inProcess !== "redacted" &&
      inProcess === isolated
    )
      return;
    throw new Error(`${name}: inProcess=${inProcess}, isolated=${isolated}`);
  }
  if (name === "embedding") {
    if (!("vectors" in a && "vectors" in b)) throw new Error("Expected two embedding results");
    expect(a.vectors.length).toBe(cases.embedding.request.input.length);
    expect(b.vectors.length).toBe(a.vectors.length);
    for (const [i, v] of a.vectors.entries()) {
      const other = b.vectors[i];
      if (!other || !v.length) throw new Error("Missing embedding");
      expect(other.length).toBe(v.length);
      expect(cosine(v, other)).toBeGreaterThanOrEqual(0.999);
    }
    return;
  }
  if (!("type" in a && "type" in b)) throw new Error("Expected two terminal chat events");
  for (const result of [a, b]) {
    expect(result.type).toBe("message_complete");
    expect(result.stopReason).toBe(name === "tool" ? "tool_use" : "end_turn");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    const calls = result.content.filter((block) => block.type === "tool_call");
    expect(calls.length).toBe(name === "tool" ? 1 : 0);
    for (const call of calls) {
      expect(call.name === "lookup").toBe(true);
      // The SDK returns parsed JSON. Reject stringified or malformed arguments.
      const args = call.input;
      expect(
        typeof args === "object" &&
          args !== null &&
          "city" in args &&
          typeof args.city === "string",
      ).toBe(true);
    }
  }
}

it("rejects matching auth errors for every required success", () => {
  const auth = { errorKind: "auth" } as const;
  for (const name of Object.keys(cases)) {
    if (name === "invalid") continue;
    expect(() => compare(name, auth, auth)).toThrow(`${name}: inProcess=auth, isolated=auth`);
  }
});

describe.skipIf(!!skip)(skip ?? "ark live tier comparison", () => {
  const entries = Object.entries(cases);
  let rows: { inProcess: ModelObservation; isolated: ModelObservation }[];
  beforeAll(async () => {
    const { compareModelProviderTiers } = await import("@capybara-hq/testing");
    rows = await compareModelProviderTiers({
      plugin: "ark",
      dir: fileURLToPath(new URL("../../", import.meta.url)),
      credentialEnv: {
        apiKey: key,
        ...(process.env[accessKeyId] && process.env[secretAccessKey]
          ? { "management.accessKeyId": accessKeyId, "management.secretAccessKey": secretAccessKey }
          : {}),
      },
      config: { region: process.env.CAPYBARA_TEST_ARK_REGION || "cn-beijing" },
      cases: entries.map(([, input]) => input),
    });
    expect(rows.length).toBe(entries.length);
    console.table(
      rows.flatMap(({ inProcess, isolated }, i) => {
        const name = entries[i]?.[0] ?? "unexpected";
        return [summary(name, "inProcess", inProcess), summary(name, "isolated", isolated)];
      }),
    );
  });
  entries.forEach(([name], i) => {
    it(name, () => {
      const row = rows[i];
      if (!row) throw new Error("Missing comparison");
      compare(name, row.inProcess, row.isolated);
    });
  });
});
