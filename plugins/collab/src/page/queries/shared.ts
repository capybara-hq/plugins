import type { ExtensionContext, JsonValue, UiOrgQueryArgs } from "@capybara-hq/plugin-sdk";
import type { CollabDb } from "../../store/db.js";
import type { ItemFilter, NotFound, Priority } from "../contract.js";

/** What a query handler needs. */
export interface QueryDeps {
  ctx: Pick<ExtensionContext, "people" | "agents" | "conversations" | "log">;
  db: CollabDb;
}

/** The org call position of a query (the parts of `UiOrgQueryArgs` the handlers read). */
export type QueryCall = Pick<
  UiOrgQueryArgs,
  "orgId" | "accountId" | "role" | "query" | "params" | "conversationId" | "agentId"
>;

export type Params = Record<string, unknown>;

export const NOT_FOUND: NotFound = { notFound: true };
export const ITEM_KEY = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$/;
export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;

/**
 * What a query result may weigh (UTF-8 JSON). The host allows 1 MB; the rest is headroom for the
 * envelope. Lists stop adding entries when the next one would not fit and say so (`truncated`,
 * or a cursor).
 */
export const RESULT_BUDGET_BYTES = 900 * 1024;

/** The bytes left for one result. */
export class Budget {
  private left: number;
  constructor(bytes = RESULT_BUDGET_BYTES) {
    this.left = bytes;
  }
  /** Charges `value`'s JSON size; false (and nothing charged) when it does not fit. */
  take(value: unknown): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") + 1;
    if (bytes > this.left) return false;
    this.left -= bytes;
    return true;
  }
}

/** Adds entries while they fit; returns whether any was left out. */
export function fill<T>(budget: Budget, from: T[], into: T[]): boolean {
  for (const entry of from) {
    if (!budget.take(entry)) return true;
    into.push(entry);
  }
  return false;
}

export function clipChars(text: string, max: number): { text: string; clipped: boolean } {
  const cps = [...text];
  return cps.length <= max
    ? { text, clipped: false }
    : { text: cps.slice(0, max).join(""), clipped: true };
}

/** A malformed query (the host answers it as a failed query). */
export class QueryParamsError extends Error {}

export function paramsOf(value: JsonValue): Params {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new QueryParamsError("params must be an object");
  }
  return value as Params;
}

export function str(p: Params, name: string): string {
  const v = p[name];
  if (typeof v !== "string") throw new QueryParamsError(`${name} must be a string`);
  return v;
}

export function optStr(p: Params, name: string): string | undefined {
  const v = p[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new QueryParamsError(`${name} must be a string`);
  return v;
}

export function optInt(p: Params, name: string): number | undefined {
  const v = p[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new QueryParamsError(`${name} must be an integer`);
  }
  return v;
}

export function filterOf(
  p: Params,
): ItemFilter & { type?: string; status?: string; open?: boolean } {
  const raw = p.filter;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new QueryParamsError("filter must be an object");
  }
  const f = raw as Params;
  const priority = optInt(f, "priority");
  if (priority !== undefined && (priority < 0 || priority > 4)) {
    throw new QueryParamsError("filter.priority must be 0 to 4");
  }
  const open = f.open;
  if (open !== undefined && typeof open !== "boolean") {
    throw new QueryParamsError("filter.open must be a boolean");
  }
  const out: ItemFilter & { type?: string; status?: string; open?: boolean } = {};
  for (const k of ["q", "responsible", "agent", "label", "type", "status"] as const) {
    const v = optStr(f, k);
    if (v !== undefined && v !== "") out[k] = v.slice(0, 200);
  }
  if (priority !== undefined) out.priority = priority as Priority;
  if (typeof open === "boolean") out.open = open;
  return out;
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
export const isoOf = (d: Date): string => d.toISOString();
