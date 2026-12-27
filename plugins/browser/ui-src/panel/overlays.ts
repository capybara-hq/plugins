// Held page dialogs, transient dialog/permission/notice strips, and click flash overlay.
import type {
  PendingDialogView,
  ViewerIn,
  ViewerOut,
  ViewerPageInput,
} from "../../daemon/protocol.js";
import { type PanelContext, STRIP_MS } from "./context.js";
import type { StringKey } from "./i18n.js";

const DIALOG_KINDS: Record<PendingDialogView["kind"], StringKey> = {
  confirm: "dlgConfirm",
  prompt: "dlgPrompt",
  beforeunload: "dlgLeave",
  auth: "dlgAuth",
};

const DIALOG_BUTTON_LABELS: Record<PendingDialogView["kind"], [StringKey, StringKey]> = {
  confirm: ["dlgOk", "dlgCancel"],
  prompt: ["dlgOk", "dlgCancel"],
  beforeunload: ["dlgLeaveGo", "dlgLeaveStay"],
  auth: ["dlgSignIn", "dlgCancel"],
};

const PERMISSION_NAMES: Record<string, StringKey> = {
  notifications: "permNotifications",
  "clipboard-read": "permClipboard",
  geolocation: "permGeolocation",
  camera: "permCamera",
  microphone: "permMicrophone",
};

const DROPPED_MOUSE_KEYS: Partial<Record<ViewerPageInput["kind"], StringKey>> = {
  down: "droppedMousePress",
  up: "droppedMouseRelease",
  wheel: "droppedScroll",
};

const DROPPED_KEY_KEYS: Partial<Record<ViewerPageInput["kind"], StringKey>> = {
  down: "droppedKeyPress",
  up: "droppedKeyRelease",
  char: "droppedText",
};

export class PanelOverlays {
  /** The held dialog the box shows (its fields keep what the person typed across states). */
  private boxDialog: PendingDialogView | null = null;
  private dialogTimer: ReturnType<typeof setTimeout> | undefined;
  private dialogUrl: string | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private permissionTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ctx: PanelContext) {}

  /**
   * The held dialog of the shown tab as a box over the picture: the page's text as text, and for
   * the person in control the answer controls (confirm, prompt, leave-page, sign-in); watching,
   * the same box read-only. Fields keep what the person typed while the same dialog stays.
   */
  renderDialogBox(): void {
    const ctx = this.ctx;
    const state = ctx.mode === "live" ? ctx.lastState : null;
    const d =
      state === null ? null : ((state.dialogs ?? []).find((x) => x.tabId === state.shown) ?? null);
    const box = ctx.$("pdialog");
    box.hidden = d === null;
    if (d === null) {
      this.boxDialog = null;
      return;
    }
    const fresh = this.boxDialog?.id !== d.id;
    this.boxDialog = d;
    ctx.$("pdialog-kind").textContent = ctx.text(DIALOG_KINDS[d.kind]);
    ctx.$("pdialog-msg").textContent = d.kind === "auth" ? (d.origin ?? "") : d.message;
    const realm = ctx.$("pdialog-realm");
    realm.hidden = d.kind !== "auth" || (d.realm ?? "") === "";
    realm.textContent = `${ctx.text("dlgRealm")} ${d.realm ?? ""}`;
    const answering = ctx.interactive();
    const field = ctx.$<HTMLInputElement>("pdialog-text");
    field.hidden = d.kind !== "prompt" || !answering;
    if (fresh) field.value = d.defaultValue ?? "";
    for (const id of ["pdialog-user", "pdialog-pass"]) {
      const input = ctx.$<HTMLInputElement>(id);
      input.hidden = d.kind !== "auth" || !answering;
      if (fresh) input.value = "";
    }
    const [yes, no] = DIALOG_BUTTON_LABELS[d.kind];
    ctx.$("pdialog-yes").textContent = ctx.text(yes);
    ctx.$("pdialog-no").textContent = ctx.text(no);
    ctx.$("pdialog-yes").hidden = !answering;
    ctx.$("pdialog-no").hidden = !answering;
    const hint = ctx.$("pdialog-hint");
    hint.hidden = answering;
    hint.textContent = ctx.text("dlgReadOnly");
  }

  /** Answers the box's dialog; the password goes only into this message and is cleared at once. */
  answerDialog(action: "accept" | "dismiss"): void {
    const d = this.boxDialog;
    if (d === null || !this.ctx.interactive()) return;
    const pass = this.ctx.$<HTMLInputElement>("pdialog-pass");
    const msg: ViewerIn = { t: "dialog", id: d.id, action };
    if (action === "accept" && d.kind === "prompt") {
      msg.text = this.ctx.$<HTMLInputElement>("pdialog-text").value;
    }
    if (action === "accept" && d.kind === "auth") {
      msg.username = this.ctx.$<HTMLInputElement>("pdialog-user").value;
      msg.password = pass.value;
    }
    pass.value = "";
    this.ctx.send(msg);
  }

  /** The permission strip: the origin and the permission, allow button for a grantable one in control. */
  renderPermission(): void {
    const ctx = this.ctx;
    const p = ctx.permission;
    ctx.$("permission").hidden = p === null || ctx.mode !== "live";
    if (p === null) return;
    ctx.$("permission-origin").textContent = p.origin;
    const key = PERMISSION_NAMES[p.permission];
    ctx.$("permission-name").textContent = key === undefined ? p.permission : ctx.text(key);
    ctx.$("permission-allow").hidden = !p.grantable || !ctx.interactive();
  }

  showPermission(m: Extract<ViewerOut, { t: "permission" }>): void {
    this.ctx.permission = { origin: m.origin, permission: m.permission, grantable: m.grantable };
    this.renderPermission();
    if (this.permissionTimer !== undefined) clearTimeout(this.permissionTimer);
    this.permissionTimer = setTimeout(() => {
      this.ctx.permission = null;
      this.renderPermission();
    }, STRIP_MS);
  }

  allowPermission(): void {
    const p = this.ctx.permission;
    if (p === null || !p.grantable || !this.ctx.interactive()) return;
    this.ctx.send({ t: "permission", origin: p.origin, permission: p.permission, allow: true });
    this.ctx.permission = null;
    this.renderPermission();
  }

  showDialog(m: Extract<ViewerOut, { t: "dialog" }>): void {
    this.ctx.$("dialog-text").textContent =
      m.kind === "file" ? this.ctx.text("fileDialog") : m.message;
    this.ctx.$("dialog").hidden = false;
    this.dialogUrl = this.ctx.tabs.find((x) => x.active)?.url ?? "";
    if (this.dialogTimer !== undefined) clearTimeout(this.dialogTimer);
    this.dialogTimer = setTimeout(() => this.hideDialog(), STRIP_MS);
  }

  hideDialog(): void {
    if (this.dialogTimer !== undefined) clearTimeout(this.dialogTimer);
    this.dialogTimer = undefined;
    this.dialogUrl = undefined;
    this.ctx.$("dialog").hidden = true;
  }

  /** A dialog strip goes with the page that showed it. */
  syncDialogUrl(activeUrl: string | undefined): void {
    if (this.dialogUrl !== undefined && activeUrl !== this.dialogUrl) this.hideDialog();
  }

  /** A refusal the person should see (an allow or an answer the kernel refused). */
  notice(key: StringKey, detail: string): void {
    const label = this.ctx.text(key);
    this.ctx.$("notice-text").textContent = detail === "" ? label : `${label} ${detail}`;
    this.ctx.$("notice").hidden = false;
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.ctx.$("notice").hidden = true;
    }, STRIP_MS);
  }

  showDroppedInput(inputType: ViewerPageInput["t"], kind: ViewerPageInput["kind"]): void {
    let key: StringKey | undefined;
    if (inputType === "mouse") key = DROPPED_MOUSE_KEYS[kind];
    else if (inputType === "key") key = DROPPED_KEY_KEYS[kind];
    if (key !== undefined) this.notice(key, "");
  }

  flashAt(x: number, y: number): void {
    const ctx = this.ctx;
    const flash = ctx.$("flash");
    const r = ctx.view.getBoundingClientRect();
    const st = ctx.stage.getBoundingClientRect();
    flash.style.left = `${r.left - st.left + (x / ctx.viewport.width) * r.width}px`;
    flash.style.top = `${r.top - st.top + (y / ctx.viewport.height) * r.height}px`;
    flash.hidden = false;
    ctx.win.setTimeout(() => {
      flash.hidden = true;
    }, 600);
  }
}
