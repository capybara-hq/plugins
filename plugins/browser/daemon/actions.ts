// The browser session (spec §5, §9): the tabs of the one Chromium of the device, the agents'
// actions on them, and the events viewers follow (tab and navigation state, blocked hosts,
// dialogs). Takeover: main.ts refuses a request that arrives while the person holds control, and
// run() checks again when a queued request leaves the queue (`takenOver`).
//
// Tabs are owned per conversation (tab ownership spec §4): every tab records its owner and the
// root of the owner's tree, or is unowned; each conversation has its own active tab and its own
// action queue. Notes, refused hosts, dialogs and clicks belong to the owner of their page.

export { captureFitting, type JpegCapture, jpegSize } from "./actions/capture.js";
export { safeFileName, UPLOAD_MAX_BYTES } from "./actions/files.js";
export { pastInterrupts, pastNetworkChanges } from "./actions/navigation.js";
export {
  blockedHost,
  blockedMessage,
  type ProxyAnswer,
  type ProxyVerdict,
  probeNote,
  probeProxy,
  proxyRefusal,
  refusalLayer,
} from "./actions/proxy.js";
export { BrowserSession } from "./actions/session.js";
export {
  ActionError,
  authChallenge,
  bareUrl,
  CONVERSATION_CAP_MESSAGE,
  clip,
  DEFAULT_DOWNLOAD_MAX_BYTES,
  DIALOG_CHANGED_MESSAGE,
  DIALOG_PARK,
  DOWNLOAD_WAIT_MS,
  deviceCapMessage,
  isActing,
  isStartBlank,
  LOST_TAB_WINDOW_MS,
  type LostTab,
  MAX_DIALOG_CHARS,
  MAX_PERMISSION_PAIRS,
  MAX_SCREENSHOT_BYTES,
  MAX_TITLE_CHARS,
  MAX_URL_CHARS,
  NO_DIALOG_MESSAGE,
  NO_TAB_TO_WAIT_ON,
  normalizeUrl,
  notYourTab,
  OTHER_TITLE_CHARS,
  PAUSED_BY_DIALOG_MESSAGE,
  RESTORE_NAV_WAIT_MS,
  type SessionEvent,
  TAKEN_OVER_MESSAGE,
  type TabInfo,
  type TabOwner,
  type TabUsage,
  tabEvicted,
  tabInUse,
  tabMoved,
} from "./actions/types.js";
