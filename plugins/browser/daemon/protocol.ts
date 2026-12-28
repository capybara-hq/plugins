// The browser daemon's message contract (browser use spec §5, §8–§10), shared by the daemon, the
// plugin server (tool requests) and the panel (viewer streams). Only type imports, so every
// side can load it (Node and the browser).
//
// Transport: the device service socket protocol of @capybara-hq/plugin-sdk (`device-service.ts`).
// Every message is one UTF-8 JSON value.
// - A request connection (`{"kind":"request"}`) carries one ToolRequest and gets one ToolReply.
//   Every request names its conversation and the root of its conversation tree (written by the
//   plugin server from the tool call context, never from tool input); one that does not is refused
//   with NO_CONVERSATION_MESSAGE. Tabs are owned per conversation (tab ownership spec §4): a
//   conversation acts only on its own tabs and has its own active tab.
// - A stream connection (`{"kind":"stream"}`) is one viewer. Its first stream message is the
//   kernel's viewer context (`parseViewerContext` of @capybara-hq/plugin-sdk: the ticket's
//   conversation, its root and an explicit shared null or exact private browserScopeId).
//   Missing or mismatched scope closes the stream before any reply. A later
//   message of that shape (the panel's) is never read as context. The viewer sees its tree: the
//   tabs its conversation and the tree's other conversations own. The viewer's next message is
//   `hello`; the daemon answers at once with a full `state` message and a first frame, then
//   sends `state` on every change. A frame is a binary message ({@link encodeFrame}: a zero tag
//   byte, then seq, width, height and the raw JPEG); every other message is JSON (its first byte
//   is `{`). Frames are paced by the viewer's `frame-ack`: at most VIEWER_UNACKED_FRAMES
//   unacknowledged, fewer while the measured link is slow, never more often than VIEWER_MAX_FPS,
//   and only the newest frame waits (a stale one is replaced, never queued). JSON messages
//   (state, cursor, dialogs) never wait behind a held frame. A quiet stream is not a dead one:
//   Chromium sends frames only when the page changes, so the viewer keeps the last one.
// - Viewer input (mouse, key, nav, tab) acts on the viewer's shown tab and is applied only while
//   the person holds control (`state.control === "user"`, after a `takeover` from any viewer): a
//   viewer in the watch state is read-only, and the daemon drops its input, also input still
//   queued when control returns to the agent. Two messages pass in the watch state too: `show`
//   (the viewer-local shown tab) and `tab` with `action: "adopt"` (an ownership change). Input
//   already running then (a navigation, a long paste) finishes; keys and buttons the person still
//   holds are released for the agent. Mouse moves are coalesced (the newest wins). After a move
//   the daemon answers the page's cursor at the pointer (`cursor`) when it changed, resolved off
//   the input queue.
// - Viewer coordinates are viewport CSS pixels (the panel maps them back through its scale).
// - Viewer key input: `down` / `up` carry a key name (KeyboardEvent.key); a printable key's `down`
//   types its character. `char` inserts text (IME composition, paste); never send both for one key.

export {
  BROWSER_CRASHED_MESSAGE,
  BROWSER_PERMISSIONS,
  BROWSER_RESTARTED_NOTE,
  type BrowserPermission,
  type BrowserViewport,
  CONVERSATION_DELETED_MESSAGE,
  CONVERSATION_IDLE_MS,
  clipCodePoints,
  DOWNLOAD_BLOCKED_PREFIX,
  EVICT_MIN_IDLE_MS,
  type GeolocationOverride,
  GRANTABLE_PERMISSIONS,
  HANDOFF_KEEPALIVE_MS,
  HANDOFF_MAX_CHARS,
  IDLE_STOP_MS,
  isSiteAction,
  MAX_TABS,
  MAX_TABS_PER_CONVERSATION,
  NO_CONVERSATION_MESSAGE,
  REPLY_TOO_LARGE_MESSAGE,
  REPORTED_PERMISSIONS,
  type ReportedPermission,
  ROLL_CHECK_REQUEST,
  SITE_ACCESS_ACTIONS,
  type SiteAccessAction,
  type SiteAccessApproval,
  type SiteAccessChallenge,
  type SiteAccessGrant,
  SNAPSHOT_MAX_CHARS,
  TAKEOVER_GRACE_MS,
  VIEWPORT,
  VIEWPORT_MAX,
  VIEWPORT_PROFILES,
  type ViewerViewport,
  type ViewportPreset,
  type ViewportProfile,
} from "./protocol/constants.js";
export {
  AUTH_SIGN_IN_TEXT,
  blockedByDialogText,
  DIALOG_QUOTE_CHARS,
  type DialogKind,
  dialogLine,
  dialogMessageMatches,
  dialogQuote,
  normalizeDialogText,
  type PendingDialogView,
} from "./protocol/dialogs.js";
export {
  type BlockedHost,
  DEVTOOLS_OPS,
  MAX_WATCHES,
  type RequestConversation,
  type TabCount,
  type ToolErrorCode,
  type ToolOp,
  type ToolReply,
  type ToolRequest,
  WAIT_CONDITION_MAX_CHARS,
  WATCH_HEARTBEAT_MS,
  type WaitCondition,
  type WatchState,
} from "./protocol/tools.js";
export {
  DEFAULT_FRAME_MAX_BYTES,
  decodeFrame,
  encodeFrame,
  FAVICON_MAX_BYTES,
  FRAME_HEADER_BYTES,
  FRAME_TAG,
  isIconDataUrl,
  toViewerCursor,
  VIEWER_CURSORS,
  VIEWER_MAX_FPS,
  VIEWER_TEXT_MAX_CHARS,
  VIEWER_UNACKED_FRAMES,
  type ViewerCursor,
  type ViewerFrame,
  type ViewerHandoff,
  type ViewerIn,
  type ViewerOtherTab,
  type ViewerOut,
  type ViewerPageInput,
  type ViewerTab,
} from "./protocol/viewer.js";
