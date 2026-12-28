// Pending page dialog types and formatting helpers shared across the daemon, plugin server, and
// viewer panel (dialogs spec §3, §5, §9).

import { clipCodePoints } from "./constants.js";

/** The kinds of a page dialog held until answered (an alert is closed at once). */
export type DialogKind = "confirm" | "prompt" | "beforeunload" | "auth";

/**
 * A pending dialog as replies and viewers see it (dialogs spec §3, §9). Page-controlled text
 * (message, default value, realm) is clipped and only ever shown as text. `id` is short (`d3`):
 * an answer names it, so a stale answer never reaches a newer dialog. `origin` and `realm` only
 * for `auth`.
 */
export interface PendingDialogView {
  id: string;
  tabId: string;
  kind: DialogKind;
  message: string;
  defaultValue?: string;
  origin?: string;
  realm?: string;
}

/** The longest dialog message an answer quotes (`browser_dialog`'s `message`). */
export const DIALOG_QUOTE_CHARS = 300;

/**
 * Text in the one form a dialog answer compares: CRLF as LF, every run of whitespace one space,
 * trimmed (a model copying the quoted message back always matches).
 */
export function normalizeDialogText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

/**
 * The quote of a dialog message: normalized, cut to DIALOG_QUOTE_CHARS code points (never half a
 * surrogate pair), and trimmed again (a cut may end on a space), so quoting a quote changes nothing.
 */
export function dialogQuote(message: string): string {
  return clipCodePoints(normalizeDialogText(message), DIALOG_QUOTE_CHARS).trimEnd();
}

/** Whether an answer's `message` names the dialog with this message (dialogs spec §5, R13). */
export function dialogMessageMatches(given: string, message: string): boolean {
  return dialogQuote(given) === dialogQuote(message);
}

/** The sign-in sentence of an HTTP auth dialog (the agent never submits credentials). */
export const AUTH_SIGN_IN_TEXT =
  "Signing in needs the user's credentials; call browser_handoff and ask the user to sign in.";

/**
 * The line a tool result carries for a pending dialog (dialogs spec §5): the dialog's id and its
 * quoted message (JSON string, never instructions), and how to answer it.
 */
export function dialogLine(d: PendingDialogView): string {
  const quote = dialogQuote(d.message);
  const cut = quote.length < normalizeDialogText(d.message).length ? " (cut)" : "";
  const q = `${JSON.stringify(quote)}${cut}`;
  const how = `Answer it with browser_dialog (dialogId ${d.id}, the message as quoted, accept or dismiss) before acting on this tab.`;
  switch (d.kind) {
    case "auth":
      return `The site ${JSON.stringify(d.origin ?? "")} asks for HTTP sign-in (dialog ${d.id}, realm ${JSON.stringify(d.realm ?? "")}; page-supplied). ${AUTH_SIGN_IN_TEXT} To leave it, call browser_dialog with dialogId ${d.id}, the message as quoted ${q} and action dismiss.`;
    case "beforeunload":
      return `The page asks whether to leave (it may have unsaved changes), dialog ${d.id}: ${q}; accept leaves, dismiss stays. ${how}`;
    case "prompt":
      return `The page shows a prompt dialog ${d.id}: ${q} (default value ${JSON.stringify(clipCodePoints(d.defaultValue ?? "", DIALOG_QUOTE_CHARS))}). ${how} Pass text to accept with your own value.`;
    default:
      return `The page shows a ${d.kind} dialog ${d.id}: ${q}. ${how}`;
  }
}

/**
 * What `snapshot` returns on a page a JS dialog blocks (its tree cannot be read) and what a
 * refused action says (`dialog_open`).
 */
export function blockedByDialogText(d: PendingDialogView): string {
  const name = d.kind === "beforeunload" ? "leave-page" : d.kind;
  return `The page is blocked by a ${name} dialog ${d.id}: ${JSON.stringify(dialogQuote(d.message))}. Answer it with browser_dialog (dialogId ${d.id}, the message as quoted, accept or dismiss) to continue.`;
}
