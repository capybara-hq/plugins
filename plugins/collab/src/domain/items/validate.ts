import type { CollabDb } from "../../store/db.js";
import { CollabError } from "../errors.js";

/** How deep a parent chain may go before it is treated as a cycle. */
const MAX_PARENT_DEPTH = 100;

/** Input caps: longer input is refused with `invalid_input`. */
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 50_000;
export const MAX_COMMENT_CHARS = 20_000;
const MAX_LABELS = 20;
const MAX_LABEL_CHARS = 50;
const MAX_FIELDS_BYTES = 16 * 1024;

export function checkTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new CollabError("invalid_input", "The title must not be empty.");
  if (trimmed.length > MAX_TITLE_CHARS) {
    throw new CollabError(
      "invalid_input",
      `The title must be at most ${MAX_TITLE_CHARS} characters.`,
    );
  }
  return trimmed;
}

export function checkDescription(description: string): string {
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new CollabError(
      "invalid_input",
      `The description must be at most ${MAX_DESCRIPTION_CHARS} characters; attach longer documents as an artifact.`,
    );
  }
  return description;
}

export function checkLabels(labels: string[]): string[] {
  const clean = labels.map((l) => l.trim()).filter(Boolean);
  if (clean.length > MAX_LABELS || clean.some((l) => l.length > MAX_LABEL_CHARS)) {
    throw new CollabError(
      "invalid_input",
      `Use at most ${MAX_LABELS} labels of at most ${MAX_LABEL_CHARS} characters each.`,
    );
  }
  return clean;
}

export function checkFields(fields: Record<string, unknown>): string {
  const json = JSON.stringify(fields);
  if (new TextEncoder().encode(json).length > MAX_FIELDS_BYTES) {
    throw new CollabError("invalid_input", "Custom fields must stay under 16 KB of JSON.");
  }
  return json;
}

/** An artifact URL must be absolute http(s). */
export function checkArtifactUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CollabError("invalid_input", "The artifact URL must be an absolute http(s) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CollabError("invalid_input", "The artifact URL must be an absolute http(s) URL.");
  }
}

export function checkPriority(priority: number): number {
  if (!Number.isInteger(priority) || priority < 0 || priority > 4) {
    throw new CollabError(
      "invalid_input",
      "Priority is an integer from 0 (none) through 1 (urgent) to 4 (low).",
    );
  }
  return priority;
}

/** The parent must be another item of the same project, and must not be the item or its descendant. */
export async function checkParent(
  tx: CollabDb,
  orgId: string,
  projectId: string,
  parentId: string,
  itemId?: string,
): Promise<void> {
  let current: string | null = parentId;
  for (let depth = 0; current; depth++) {
    if (current === itemId || depth > MAX_PARENT_DEPTH) {
      throw new CollabError("invalid_input", "An item cannot be its own ancestor.");
    }
    const row: { project_id: string; parent_id: string | null } | undefined = await tx
      .selectFrom("items")
      .select(["project_id", "parent_id"])
      .where("org_id", "=", orgId)
      .where("id", "=", current)
      .executeTakeFirst();
    if (!row || row.project_id !== projectId) {
      throw new CollabError("invalid_input", "The parent must be an item of the same project.");
    }
    current = row.parent_id;
  }
}
