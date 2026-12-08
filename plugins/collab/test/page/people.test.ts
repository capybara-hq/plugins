import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { Directory } from "../../src/page/people.js";

type Ctx = Pick<ExtensionContext, "people" | "agents" | "log">;

function ctxReturning(people: { id: string; name?: string; avatar?: unknown }[]): Ctx {
  return {
    people: { get: vi.fn(async () => people), search: vi.fn(async () => []) },
    agents: { usableBy: vi.fn(async () => []) },
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as Ctx;
}

describe("Directory without reviewed name and avatar fields", () => {
  it("falls back to the member ID and the default avatar", async () => {
    const dir = new Directory(ctxReturning([{ id: "acc-1" }]), "org-1");
    await dir.load(["acc-1"]);
    expect(dir.person("acc-1")).toEqual({ id: "acc-1", name: "acc-1", avatar: null });
  });

  it("keeps reviewed fields when they are present", async () => {
    const avatar = { kind: "preset", id: "capy" };
    const dir = new Directory(ctxReturning([{ id: "acc-1", name: "Alice", avatar }]), "org-1");
    await dir.load(["acc-1"]);
    expect(dir.person("acc-1")).toEqual({ id: "acc-1", name: "Alice", avatar });
  });
});
