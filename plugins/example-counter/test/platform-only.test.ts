import { configJsonSchema } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import plugin from "../src/index.js";

describe("deployment config classification", () => {
  it("marks the whole deployment schema platform-only", () => {
    const schema = configJsonSchema(plugin.config?.deployment as never) as Record<string, unknown>;
    expect(schema["x-platform-only"]).toBe(true);
  });

  it("keeps step at least 1 with `minimum`, inside the isolated config subset", () => {
    const schema = configJsonSchema(plugin.config?.deployment as never) as {
      properties: { step: Record<string, unknown> };
    };
    expect(schema.properties.step.minimum).toBe(1);
    expect(schema.properties.step).not.toHaveProperty("exclusiveMinimum");
    const deployment = plugin.config?.deployment;
    expect(deployment?.safeParse({ step: 0 }).success).toBe(false);
    expect(deployment?.safeParse({ step: 1.5 }).success).toBe(false);
    expect(deployment?.parse({})).toEqual({ step: 1 });
  });
});
