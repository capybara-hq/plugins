import { expect, it } from "vitest";
import { balance } from "../src/shards.js";

const specs = [
  { project: "docker", path: "plugins/device-docker/test/agent-contract.test.ts" },
  { project: "node", path: "plugins/example-counter/test/counter.test.ts" },
  { project: "node", path: "new.test.ts" },
  { project: "isolated", path: "new.test.ts" },
  { project: "node", path: "a.test.ts" },
] as const;

it("offsets an indivisible Docker suite with Node work", () => {
  const shards = balance([...specs], 2);
  expect(shards[0]).toEqual([specs[0]]);
  expect(shards[1]).toContain(specs[1]);
});

it("assigns every project and path once, independently of discovery order", () => {
  for (const count of [1, 2, 3, 7]) {
    const shards = balance([...specs], count);
    expect(shards).toHaveLength(count);
    expect(shards).toEqual(balance([...specs].reverse(), count));
    for (const spec of specs) expect(shards.flat().filter((item) => item === spec)).toHaveLength(1);
  }
  expect(balance([], 2)).toEqual([[], []]);
});

it("spreads unknown files with stable path ties", () => {
  const fresh = ["c", "d", "b", "a"].map((path) => ({ project: "node", path }));
  expect(balance(fresh, 2).map((group) => group.map((file) => file.path))).toEqual([
    ["a", "c"],
    ["b", "d"],
  ]);
});
