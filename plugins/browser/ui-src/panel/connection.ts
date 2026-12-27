// Viewer WebSocket lifecycle: stream-ticket auth, reconnection backoff, empty polling, and message dispatch.
import {
  decodeFrame,
  type ViewerFrame,
  type ViewerOut,
  type ViewerPageInput,
} from "../../daemon/protocol.js";
import {
  EMPTY_POLL_FOR_MS,
  EMPTY_POLL_MS,
  HIDDEN_CLOSE_MS,
  type PanelContext,
  PROTOCOL,
  RESTART_RETRY_MS,
  type StateMessage,
  type View,
} from "./context.js";

export interface ConnectionHooks {
  renderChrome(): void;
  resetInput(): void;
  onOpen(): void;
  onFrame(frame: ViewerFrame): void;
  onState(msg: StateMessage): void;
  onCursor(cursor: unknown): void;
  onLoopbackPortsChanged(): void;
  onBlocked(msg: Extract<ViewerOut, { t: "blocked" }>): void;
  onDialog(msg: Extract<ViewerOut, { t: "dialog" }>): void;
  onPermission(msg: Extract<ViewerOut, { t: "permission" }>): void;
  onNotice(code: string): void;
  onInputDropped(input: ViewerPageInput["t"], kind: ViewerPageInput["kind"]): void;
  onSocketClose(): void;
}

type TicketResult = { status: "ok"; url: string } | { status: "retry" } | { status: "done" };

function decodeSocketPayloadSync(data: unknown): Uint8Array | null {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export class PanelConnection {
  private waitingForPair = false;
  private renewedBinding = false;
  private gen = 0;
  private retried401 = false;
  private attempts = 0;
  private restartRetries = 0;
  /** The last connection showed the browser: a 4404 now may be a restart, retried before "not running". */
  private wasLive = false;
  /** This connection is a quiet look for the browser from "not running": it stays there until a state. */
  private quiet = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private emptyTimer: ReturnType<typeof setTimeout> | undefined;
  private emptySince: number | undefined;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  private pausedForHidden = false;

  constructor(
    private readonly ctx: PanelContext,
    private readonly hooks: ConnectionHooks,
  ) {}

  acceptPair(m: Record<string, unknown>): void {
    this.ctx.token = typeof m.token === "string" ? m.token : "";
    this.ctx.viewerProof =
      typeof m.viewerProof === "string" && /^[A-Za-z0-9_-]{43}$/.test(m.viewerProof)
        ? m.viewerProof
        : "";
    if (this.waitingForPair && this.ctx.started && this.ctx.token && this.ctx.viewerProof) {
      void this.connect();
    }
  }

  show(next: View): void {
    this.ctx.mode = next;
    // A later browser is a new one: the idle state holds until its own first frame.
    if (next === "empty" || next === "offline" || next === "error") this.ctx.image = null;
    if (next === "empty") {
      this.wasLive = false;
      this.armEmptyPoll();
    }
    this.hooks.renderChrome();
  }

  /**
   * "Not running" looks again every EMPTY_POLL_MS while the panel is visible, for EMPTY_POLL_FOR_MS
   * at most: a ticket never starts the service, so this only notices one an agent started.
   */
  private armEmptyPoll(): void {
    this.emptySince ??= Date.now();
    if (this.emptyTimer !== undefined) clearTimeout(this.emptyTimer);
    this.emptyTimer = setTimeout(() => {
      this.emptyTimer = undefined;
      if (this.ctx.mode !== "empty" || this.emptySince === undefined) return;
      if (Date.now() - this.emptySince >= EMPTY_POLL_FOR_MS) return;
      if (this.ctx.doc.visibilityState === "hidden") this.armEmptyPoll();
      else void this.connect(true);
    }, EMPTY_POLL_MS);
  }

  stop(): void {
    this.gen++;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    if (this.emptyTimer !== undefined) clearTimeout(this.emptyTimer);
    this.emptyTimer = undefined;
    const s = this.ctx.sock;
    this.ctx.sock = null;
    this.ctx.displayedFrame = undefined;
    this.hooks.resetInput();
    if (s !== null) {
      s.onclose = null;
      s.onmessage = null;
      s.close();
    }
  }

  reconnect(): void {
    this.retried401 = false;
    this.attempts = 0;
    void this.connect();
  }

  private async requestStreamTicket(
    embed: string,
    proof: string,
    mine: number,
  ): Promise<TicketResult> {
    const ctx = this.ctx;
    try {
      const res = await ctx.doFetch("stream-ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${embed}`, "content-type": "application/json" },
        body: "{}",
        credentials: "omit",
      });
      const body = (await res.json().catch(() => ({}))) as {
        url?: unknown;
        code?: unknown;
        error?: { code?: unknown };
      };
      if (mine !== this.gen) return { status: "done" };
      // Renewal replaces both values. Never join an earlier ticket to a later proof.
      if (ctx.token !== embed || ctx.viewerProof !== proof) return { status: "retry" };
      const code = body.code ?? body.error?.code;
      // A lost Redis binding and a real owner mismatch both fail closed. Request one
      // fresh embed before leaving a persistent refusal visible.
      if (
        res.status === 401 ||
        (res.status === 403 && code === "not_owner" && !this.renewedBinding)
      ) {
        this.renewedBinding = res.status === 403;
        this.waitingForPair = true;
        this.show("offline");
        ctx.post({ protocol: PROTOCOL, type: "token-expired" });
        return { status: "done" };
      }
      if (code === "service_not_running") {
        this.show("empty");
        return { status: "done" };
      }
      if (!res.ok || typeof body.url !== "string") {
        this.show(this.quiet ? "empty" : "offline");
        return { status: "done" };
      }
      this.renewedBinding = false;
      return { status: "ok", url: body.url };
    } catch {
      if (mine === this.gen) this.show(this.quiet ? "empty" : "offline");
      return { status: "done" };
    }
  }

  /** `lookOnly`: a look from "not running" that keeps showing it until the browser answers. */
  async connect(lookOnly = false): Promise<void> {
    this.stop();
    const mine = this.gen;
    this.quiet = lookOnly && this.ctx.mode === "empty";
    // A quiet look keeps the next one armed: a handshake that hangs does not end the looking.
    if (this.quiet) this.armEmptyPoll();
    else {
      // A new connection shows the skeleton until its own first frame.
      this.ctx.image = null;
      this.show("connecting");
    }
    const embed = this.ctx.token;
    const proof = this.ctx.viewerProof;
    this.waitingForPair = !embed || !proof;
    if (this.waitingForPair) {
      this.show("offline");
      return;
    }
    const ticket = await this.requestStreamTicket(embed, proof, mine);
    if (ticket.status === "retry") {
      void this.connect(lookOnly);
      return;
    }
    if (ticket.status !== "ok") return;
    this.openSocket(ticket.url, proof, mine);
  }

  private openSocket(ticketUrl: string, proof: string, mine: number): void {
    const ws = new this.ctx.SocketCtor(ticketUrl, ["capybara.viewer.v2", proof]);
    this.ctx.sock = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.hooks.onOpen();
    ws.onmessage = (e) => {
      if (mine !== this.gen) return;
      this.onMessage(e.data);
    };
    ws.onclose = (e) => {
      if (mine === this.gen) this.onClose(e.code);
    };
  }

  private onMessage(data: unknown): void {
    const syncBytes = decodeSocketPayloadSync(data);
    if (syncBytes !== null) {
      this.handleMessageBytes(syncBytes);
      return;
    }
    if (
      data !== null &&
      typeof data === "object" &&
      typeof (data as Blob).arrayBuffer === "function"
    ) {
      void (data as Blob).arrayBuffer().then((buf) => this.handleMessageBytes(new Uint8Array(buf)));
    }
  }

  private handleMessageBytes(bytes: Uint8Array): void {
    this.retried401 = false;
    this.attempts = 0;
    this.restartRetries = 0;
    const frame = decodeFrame(bytes);
    if (frame !== null) {
      this.hooks.onFrame(frame);
      return;
    }
    let msg: ViewerOut;
    try {
      msg = JSON.parse(new TextDecoder().decode(bytes)) as ViewerOut;
    } catch {
      return;
    }
    this.dispatchMessage(msg);
  }

  private dispatchMessage(msg: ViewerOut): void {
    switch (msg.t) {
      case "ping":
        this.ctx.send({ t: "pong", id: msg.id });
        break;
      case "cursor":
        this.hooks.onCursor(msg.cursor);
        break;
      case "state":
        this.ctx.mode = "live";
        this.wasLive = true;
        this.quiet = false;
        this.emptySince = undefined;
        this.hooks.onState(msg);
        break;
      case "loopback-ports-changed":
        this.hooks.onLoopbackPortsChanged();
        break;
      case "blocked":
        this.hooks.onBlocked(msg);
        break;
      case "dialog":
        this.hooks.onDialog(msg);
        break;
      case "permission":
        this.hooks.onPermission(msg);
        break;
      case "notice":
        this.hooks.onNotice(msg.code);
        break;
      case "input-result":
        if (msg.status === "dropped") this.hooks.onInputDropped(msg.input, msg.kind);
        break;
    }
  }

  private handleRestartRetry(): void {
    // The service is not running, or (after a live view) restarting: an allow restarts it on
    // some devices, so two tries with backoff before "not running".
    const wait = this.wasLive ? RESTART_RETRY_MS[this.restartRetries] : undefined;
    if (wait === undefined) {
      this.show("empty");
      return;
    }
    this.restartRetries++;
    this.show("connecting");
    this.retryTimer = setTimeout(() => void this.connect(), wait);
  }

  private handleBackoffRetry(): void {
    // 1001 (server shutdown) and abnormal closes: back off, then offer a manual reconnect.
    this.attempts++;
    if (this.attempts > 6) {
      this.show("offline");
      return;
    }
    this.show("connecting");
    this.retryTimer = setTimeout(
      () => void this.connect(),
      Math.min(15_000, 1000 * 2 ** (this.attempts - 1)),
    );
  }

  private onClose(code: number): void {
    this.ctx.sock = null;
    this.ctx.lastState = null;
    this.ctx.displayedFrame = undefined;
    this.hooks.resetInput();
    this.hooks.onSocketClose();
    if (this.quiet && code !== 4401 && code !== 4409 && code !== 1009) {
      // A quiet look that found no browser: still "not running", look again later.
      this.show("empty");
      return;
    }
    if (code === 4401 && !this.retried401) {
      this.retried401 = true;
      void this.connect(this.quiet);
    } else if (code === 4404) {
      this.handleRestartRetry();
    } else if (code === 4409 || code === 4401) {
      this.show("offline");
    } else if (code === 1009) {
      this.show("error");
    } else if (code === 1012 || code === 1013) {
      void this.connect();
    } else {
      this.handleBackoffRetry();
    }
  }

  onVisibilityChange(): void {
    if (this.ctx.doc.visibilityState === "hidden") {
      if (this.hiddenTimer === undefined) {
        this.hiddenTimer = setTimeout(() => {
          this.hiddenTimer = undefined;
          if (this.ctx.started) {
            this.pausedForHidden = true;
            this.stop();
          }
        }, HIDDEN_CLOSE_MS);
      }
      return;
    }
    if (this.hiddenTimer !== undefined) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = undefined;
    if (this.pausedForHidden) {
      this.pausedForHidden = false;
      // From "not running" this is a quiet look, not a "Connecting…" flash.
      void this.connect(true);
    }
  }
}
