// Per-socket connection handling: framed message decoding, network scope publications,
// viewer stream sessions, and single-request dispatch.

import type { Socket } from "node:net";
import {
  encodeServiceMessage,
  encodeServiceNetworkAck,
  parseConversationDeleted,
  parseServiceNetworkEnvelope,
  parseServiceRequestEnvelope,
  parseViewerContext,
  ServiceMessageDecoder,
  type ServiceNetworkRoute,
} from "@capybara-hq/plugin-sdk";
import { ActionError } from "../actions.js";
import type { PrivateContexts } from "../private-contexts.js";
import { REPLY_TOO_LARGE_MESSAGE, type ToolReply, type ViewerIn } from "../protocol.js";
import type { Clock } from "../state.js";
import { ViewerSession } from "../viewer.js";
import type { SharedBrowserManager } from "./browser-lifecycle.js";
import { type DeletedConversations, type RequestHandler, rollCheckReply } from "./requests.js";
import {
  type BrowserTarget,
  failReply,
  hasScopeOverrides,
  isRollCheck,
  type PrivateScope,
  parseMessage,
  type ViewerStreamEntry,
  writeMessage,
} from "./types.js";

export interface ConnectionDeps {
  clock: Clock;
  frameCap: number;
  shared: SharedBrowserManager;
  scopes: PrivateContexts<PrivateScope>;
  sockets: Set<Socket>;
  streams: Map<Socket, ViewerStreamEntry>;
  deletions: DeletedConversations;
  requests: RequestHandler;
  onSealed: (() => void) | undefined;
}

class DaemonConnection {
  private readonly decoder = new ServiceMessageDecoder();
  private kind: "request" | "stream" | undefined;
  /** A stream's viewer context (its first stream message, written by the kernel). */
  private context: { conversationId: string; rootConversationId: string } | undefined;
  private route: ServiceNetworkRoute | undefined;
  private target: BrowserTarget;
  private handled = false;
  private viewer: ViewerSession | undefined;
  // set when this connection counted itself as a viewer: every open is balanced by one close,
  // also when the socket closes before Chromium is ready and no ViewerSession exists
  private opened = false;
  private viewerChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly sock: Socket,
    private readonly deps: ConnectionDeps,
  ) {
    this.target = deps.shared;
    deps.sockets.add(sock);
    sock.on("close", () => this.onClose());
    sock.on("error", () => sock.destroy());
    sock.on("data", (chunk: Buffer) => this.onData(chunk));
  }

  // Pin the admitted object as well as its scope ID. A fresh publication
  // can replace the proxy while Chromium is starting or a frame is queued.
  private viewerCurrent = (): boolean => {
    if (this.sock.destroyed || !this.context) return false;
    try {
      if ((this.deps.scopes.get(this.context.conversationId) ?? this.deps.shared) === this.target)
        return true;
    } catch {
      // An expired or partially installed scope cannot serve this stream.
    }
    this.sock.destroy();
    return false;
  };

  private onClose(): void {
    this.deps.sockets.delete(this.sock);
    this.deps.streams.delete(this.sock);
    if (this.viewer !== undefined) {
      const v = this.viewer;
      this.viewer = undefined;
      void v.close();
    }
    if (this.opened) {
      this.opened = false;
      this.deps.shared.state.viewerClosed();
      if (this.target !== this.deps.shared) this.target.state.viewerClosed();
    }
  }

  private onData(chunk: Buffer): void {
    let msgs: Uint8Array[];
    try {
      msgs = this.decoder.push(chunk);
    } catch {
      this.sock.destroy();
      return;
    }
    for (const m of msgs) this.onMessage(m);
  }

  private onMessage(raw: Uint8Array): void {
    if (this.handled || this.sock.destroyed) return;
    if (this.kind === undefined) {
      this.handleFirstMessage(raw);
      return;
    }
    if (this.kind === "stream" && this.context === undefined) {
      this.handleViewerContext(raw);
      return;
    }
    if (this.kind === "request") {
      this.handleRequestMessage(raw);
      return;
    }
    this.handleViewerInput(raw);
  }

  private handleFirstMessage(raw: Uint8Array): void {
    const first = parseMessage(raw) as { kind?: unknown } | undefined;
    if (first?.kind === "network") {
      this.handleNetworkEnvelope(raw);
      return;
    }
    if (first?.kind === "stream" && Object.keys(first).length === 1) {
      this.kind = "stream";
      return;
    }
    const envelope = parseServiceRequestEnvelope(raw);
    if (!envelope || envelope.admission) {
      this.sock.destroy();
      return;
    }
    this.route = envelope.route;
    this.kind = "request";
  }

  private handleNetworkEnvelope(raw: Uint8Array): void {
    this.handled = true;
    const input = parseServiceNetworkEnvelope(raw);
    if (
      !input ||
      input.scopes.some(
        (binding) => this.deps.deletions.deletedTree(binding.conversationId) !== undefined,
      )
    ) {
      this.sock.destroy();
      return;
    }
    const { service, epoch, revision } = input;
    this.deps.scopes
      .apply(input)
      .then(() => {
        this.deps.shared.live?.sharingChanged();
        this.sock.end(encodeServiceMessage(encodeServiceNetworkAck({ service, epoch, revision })));
      })
      .catch(() => this.sock.destroy());
  }

  private handleViewerContext(raw: Uint8Array): void {
    // the kernel writes the viewer context as the first stream message; anything else (an
    // older kernel, a panel's own message) closes the stream, and a later message of that
    // shape is never read as context
    const ctx = parseViewerContext(raw);
    // a deleted conversation's viewer (the kernel closes it too) is never served
    if (
      ctx === null ||
      !Object.hasOwn(ctx, "browserScopeId") ||
      hasScopeOverrides(parseMessage(raw) as object) ||
      this.deps.deletions.deletedTree(ctx.conversationId) !== undefined ||
      this.deps.deletions.deletedTree(ctx.rootConversationId) !== undefined
    ) {
      this.sock.destroy();
      return;
    }
    const target = this.admitViewerTarget(ctx);
    if (target === undefined) {
      this.sock.destroy();
      return;
    }
    this.target = target;
    this.context = {
      conversationId: ctx.conversationId,
      rootConversationId: target === this.deps.shared ? ctx.rootConversationId : ctx.conversationId,
    };
    this.startViewerStream(ctx.conversationId, ctx.rootConversationId, this.context);
  }

  private admitViewerTarget(ctx: {
    conversationId: string;
    rootConversationId: string;
    browserScopeId?: string | null;
  }): BrowserTarget | undefined {
    try {
      const scope = this.deps.scopes.get(ctx.conversationId);
      if (ctx.browserScopeId !== (scope?.binding.scopeId ?? null)) return undefined;
      if (scope) scope.deletionRoot = ctx.rootConversationId;
      return scope ?? this.deps.shared;
    } catch {
      return undefined;
    }
  }

  private startViewerStream(
    conversationId: string,
    rootConversationId: string,
    viewerContext: { conversationId: string; rootConversationId: string },
  ): void {
    const target = this.target;
    this.deps.streams.set(this.sock, {
      id: conversationId,
      root: rootConversationId,
      state: target.state,
    });
    this.opened = true;
    this.deps.shared.state.viewerOpened();
    if (target !== this.deps.shared) target.state.viewerOpened();

    this.viewerChain = target.browser().then(
      (session) => {
        if (!this.viewerCurrent()) return;
        this.viewer = new ViewerSession({
          browser: session,
          state: target.state,
          conversationId: viewerContext.conversationId,
          rootConversationId: viewerContext.rootConversationId,
          clock: this.deps.clock,
          frameMaxBytes: this.deps.frameCap,
          transport: this.viewerTransport(),
        });
        // messages that arrived while Chromium was starting were queued on the chain
      },
      () => {
        this.sock.destroy();
      },
    );
  }

  private viewerTransport() {
    return {
      send: (m: unknown) => {
        if (!this.viewerCurrent()) return true;
        // a message above the service limit is dropped, never thrown
        let dropped = false;
        const ok = writeMessage(this.sock, m, () => {
          dropped = true;
        });
        return ok || dropped || this.sock.destroyed;
      },
      sendFrame: (frame: Uint8Array) => {
        if (!this.viewerCurrent()) return true;
        // the frame cap keeps it far below the service message limit
        return this.sock.write(encodeServiceMessage(frame));
      },
      whenDrained: () => new Promise<void>((r) => this.sock.once("drain", () => r())),
    };
  }

  private handleRequestMessage(raw: Uint8Array): void {
    this.handled = true;
    // the kernel's conversation-deleted notice: closes the tree's tabs and forgets its state
    // (no browser start, no activity, any control state); the profile is never touched
    const deleted = parseConversationDeleted(raw);
    if (deleted !== null) {
      this.deps.deletions
        .forgetDeleted(deleted.conversationId)
        .then((closed) => writeMessage(this.sock, { ok: true, closed }))
        .catch((e) =>
          writeMessage(this.sock, failReply(e instanceof Error ? e.message : String(e))),
        )
        .finally(() => this.sock.end());
      return;
    }
    const body = parseMessage(raw);
    // the kernel's roll check: answered from the control state alone (no browser start, no
    // activity), busy while a restart would lose what the person is doing
    if (isRollCheck(body)) {
      writeMessage(
        this.sock,
        rollCheckReply(this.deps.shared.state, this.deps.scopes.values(), this.deps.clock),
      );
      this.sock.end();
      return;
    }
    const { state } = this.deps.shared;
    state.requestStarted();
    this.deps.requests
      .handleRequest(body, this.route)
      .catch((e): ToolReply => failReply(e instanceof ActionError ? e.message : String(e)))
      .then((reply) => {
        writeMessage(this.sock, reply, () =>
          writeMessage(this.sock, failReply(REPLY_TOO_LARGE_MESSAGE), () => undefined),
        );
        this.sock.end();
        // a restart reply: this process exits once the reply is out
        if (!reply.ok && reply.error === "restart")
          this.sock.once("close", () => this.deps.onSealed?.());
      })
      .catch(() => this.sock.destroy())
      .finally(() => state.requestEnded());
  }

  private handleViewerInput(raw: Uint8Array): void {
    const msg = parseMessage(raw) as ViewerIn | undefined;
    if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;
    if (hasScopeOverrides(msg) || Object.hasOwn(msg, "browserScopeId")) {
      this.sock.destroy();
      return;
    }
    // the browser this stream opened with; a failed launch leaves no viewer (input is dropped)
    this.viewerChain = this.viewerChain
      .then(() => {
        if (this.viewerCurrent()) return this.viewer?.handle(msg);
      })
      .catch(() => undefined);
  }
}

export function attachConnection(sock: Socket, deps: ConnectionDeps): void {
  new DaemonConnection(sock, deps);
}
