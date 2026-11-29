import { describe, expect, it } from "vitest";
import { isOverdue, localToday } from "../../src/client/shared.js";
import { checkDueDate, dueDateOf } from "../../src/domain/due.js";
import { CollabError } from "../../src/domain/errors.js";

describe("due dates", () => {
  it("validates calendar days and accepts null", () => {
    expect(checkDueDate(null)).toBeNull();
    expect(checkDueDate("2026-12-31")).toBe("2026-12-31");
    expect(checkDueDate(" 2024-02-29 ")).toBe("2024-02-29");
    for (const bad of ["", "2026-02-29", "2026-13-01", "2026-04-31", "2026/12/31", "not-a-date"]) {
      expect(() => checkDueDate(bad)).toThrow(CollabError);
    }
  });

  it("reads date strings and local-midnight Dates back as YYYY-MM-DD", () => {
    expect(dueDateOf({ due_date: null })).toBeNull();
    expect(dueDateOf({ due_date: "2026-12-31" })).toBe("2026-12-31");
    expect(dueDateOf({ due_date: new Date(2026, 11, 31) })).toBe("2026-12-31");
  });

  it("flags overdue only for open items strictly before today", () => {
    expect(localToday(new Date(2026, 10, 29))).toBe("2026-11-29");
    expect(isOverdue("2026-11-28", false, "2026-11-29")).toBe(true);
    expect(isOverdue("2026-11-29", false, "2026-11-29")).toBe(false);
    expect(isOverdue("2026-11-30", false, "2026-11-29")).toBe(false);
    expect(isOverdue("2026-11-28", true, "2026-11-29")).toBe(false);
    expect(isOverdue(null, false, "2026-11-29")).toBe(false);
  });
});
