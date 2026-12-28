/**
 * The contract between the collab pages' server half (`ctx.ui.query` / `ctx.ui.action`, in
 * `src/page/`) and their client half (`src/client/`): the params and result of every query and
 * the payload of every action. Types and constants only, so the client bundle can import it.
 *
 * Conventions:
 * - Times are ISO 8601 strings. Item `version` is the optimistic-lock version every versioned
 *   action sends back.
 * - A query for something the viewer cannot see (not a member of its project) answers
 *   {@link NotFound}, the same as for something that does not exist.
 * - Actions answer only `{ toast?, invalidate? }` (the host passes nothing else to the client).
 *   A toast means the action was refused (keep the dialog open and show it); success answers
 *   only `invalidate`, never a toast (close the dialog). Refusals invalidate too. The inbox
 *   actions (`inbox.answer`, `inbox.stop-agent`) are the exception: inbox buttons show a toast
 *   either way.
 * - Results stay under ~900 KB of UTF-8 JSON: a list that hit the budget sets `truncated`
 *   (show "showing the first N" / open the table), the activity page ends early at its cursor.
 */

export type * from "./contract/actions.js";
export type * from "./contract/common.js";
export * from "./contract/items.js";
export * from "./contract/projects.js";
export * from "./contract/queries.js";
