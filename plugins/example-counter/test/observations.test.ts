import { describe, expect, it } from "vitest";
import { countObservations } from "../src/index.js";

const days = [
  { day: "2026-12-10", from: "2026-12-10T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" },
  { day: "2026-12-11", from: "2026-12-11T00:00:00.000Z", to: "2026-12-12T00:00:00.000Z" },
];

describe("countObservations (the counter@1 report)", () => {
  it("reports the running count on the requested day that contains now", () => {
    const now = new Date("2026-12-11T09:30:00.000Z");
    expect(countObservations(days, 7, now)).toEqual([
      {
        day: "2026-12-11",
        metric: "count",
        unit: "count",
        count: 7,
        observedAt: now.toISOString(),
      },
    ]);
  });

  it("reports nothing when no requested day contains now", () => {
    expect(countObservations(days, 7, new Date("2026-12-13T00:00:00.000Z"))).toEqual([]);
  });
});
