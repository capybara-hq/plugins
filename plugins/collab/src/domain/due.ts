import { CollabError } from "./errors.js";

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/**
 * The day an item is due, as `YYYY-MM-DD`, or null. node-postgres reads a `date` column as the
 * local midnight of that day, so the local getters give the stored day back; a string (a driver
 * that keeps dates as text) is taken as is.
 */
export function dueDateOf(item: { due_date: Date | string | null }): string | null {
  const v = item.due_date;
  if (v === null) return null;
  if (typeof v === "string") return v.slice(0, 10);
  return `${pad(v.getFullYear(), 4)}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
}

/** A due date as the domain stores it: a real calendar day `YYYY-MM-DD`, or null to clear it. */
export function checkDueDate(value: string | null): string | null {
  if (value === null) return null;
  const m = DAY.exec(value.trim());
  const [y, mo, d] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (
    !m ||
    y < 1 ||
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d
  ) {
    throw new CollabError(
      "invalid_input",
      'The due date must be a calendar day written YYYY-MM-DD (e.g. "2026-12-31"), or null to clear it.',
    );
  }
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`;
}
