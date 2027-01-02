// ACP v1, one stdio peer per admitted tree. Only the SDK mode mapping supplies authority.

import { type LocalAgentModeSpec, localAgentSpecs } from "@capybara-hq/plugin-sdk";
import type { AcpDescriptor } from "../../agents/types.js";
import type {
  AgentKind,
  AnswerVerification,
  DriverEvent,
  DriverSessionOptions,
  DriverSink,
  DriverStartOptions,
  IdleCatalogScope,
} from "../../protocol.js";
import { AcpEvents } from "../acp-events.js";
import { config, current, type Json, list, modeId, obj, str } from "../acp-settings.js";
import { answerLiveApproval } from "../approval-review.js";
import { BaseDriver, type DriverContext, errorText, LaunchError } from "../base.js";
import { type JsonRpcPeer, killTree } from "../process.js";
import type { SessionCommands } from "../session-commands.js";
import { launchAcpPeer } from "./launch.js";
import { dispatchPromptUpdate, type MessageBuffer } from "./notifications.js";
import { handlePermissionRequest, type PermissionNoticeCode } from "./permissions.js";
import {
  classifyAcpFailure,
  classifyPromptStopReason,
  type OpenRequest,
  REQUEST_TIMEOUT_MS,
  TURN_TIMEOUT_MS,
} from "./protocol.js";
import { applyAcpSetting, checkFlagOnlyMode, classifyModeChange } from "./settings.js";

export class AcpDriver extends BaseDriver {
  private peer: JsonRpcPeer | undefined;
  private commands: SessionCommands | undefined;
  protected readonly requests = new Map<string, OpenRequest>();
  private readonly titles = new Map<string, string>();
  private output: AcpEvents | undefined;
  private outputLimited = false;
  private opened = false;
  private message: MessageBuffer | undefined;
  private messageSeq = 0;
  private sequence = 0;
  private version: string | undefined;
  private mode!: LocalAgentModeSpec;
  private session: Json = {};
  private sessionBound = false;
  private resumable = false;
  private readonly configured = new Map<string, string>();
  private restore = false;
  private applying = false;
  private observed: string | undefined;
  private prompting = false;
  private cancelling = false;
  private readonly modes: readonly LocalAgentModeSpec[];
  private started = false;

  readonly interruptReason = "cancelled";

  constructor(
    private readonly descriptor: AcpDescriptor<AgentKind>,
    ctx: DriverContext,
    sink: DriverSink,
  ) {
    super(descriptor.kind, ctx, sink);
    this.modes = localAgentSpecs().find((spec) => spec.kind === this.kind)?.modes ?? [];
  }

  private liveCommands() {
    const child = this.proc;
    if (!child?.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
    return child.stdin.writable && child.stdout.readable ? this.commands : undefined;
  }

  private catalogSettingsMatch(scope: IdleCatalogScope) {
    const options = list(this.session.configOptions);
    if (options.filter((row) => row.category === "mode").length > 1) return false;
    const matches = (category: string, expected: string | null) => {
      if (expected === null) return true;
      const rows = options.filter((option) => option.category === category);
      return rows.length === 1 && rows[0]?.currentValue === expected;
    };
    return matches("model", scope.model) && matches("thought_level", scope.effort);
  }

  idleCommands(scope: IdleCatalogScope) {
    const peer = this.peer;
    return this.captureIdleCatalog(scope, () => {
      if (
        !peer ||
        this.peer !== peer ||
        !this.opened ||
        !this.sessionBound ||
        this.restore ||
        !this.catalogSettingsMatch(scope) ||
        this.applying ||
        this.prompting ||
        this.cancelling
      )
        return;
      return this.liveCommands();
    });
  }

  commandSnapshot() {
    if (!this.peer || this.applying) return;
    return this.liveCommands()?.read(this.epoch, this.sessionId);
  }

  private matchesSession(id: unknown, cwd: unknown) {
    return (
      (id === undefined || id === this.sessionId) && (cwd === undefined || cwd === this.opts?.cwd)
    );
  }

  private reportLimit() {
    if (this.outputLimited) return;
    this.outputLimited = true;
    this.notice("output_limit");
  }

  private fresh() {
    if (this.started) throw new LaunchError("A fresh tree admission is required.");
    this.started = true;
  }

  override async start(opts: DriverStartOptions) {
    if (!opts.initiator) throw new LaunchError("Missing launch initiator.");
    this.fresh();
    await super.start(opts);
  }

  override async resume(id: string, opts: DriverSessionOptions) {
    if (!opts.initiator) throw new LaunchError("Missing launch initiator.");
    this.fresh();
    return super.resume(id, opts);
  }

  protected async reattach() {
    if (!this.opts?.storedCwd) {
      throw new LaunchError(
        "This session was created with an older version and cannot be resumed. Start a new session.",
        "resume_failed",
      );
    }
    if (this.opts?.storedCwd !== this.opts?.cwd) return false;
    await this.launch();
    return true;
  }

  private permissionNotice(code: PermissionNoticeCode) {
    this.output?.push({ type: "notice", noticeId: `n${this.nonce}-${++this.sequence}`, code });
  }

  private note(title: string) {
    const activity: DriverEvent = {
      type: "activity",
      activityId: `${this.nonce}-note${++this.sequence}`,
      title,
      status: "done",
    };
    if (this.output) this.output.push(activity);
    else this.emit(activity);
  }

  private failure(e: unknown, method: string) {
    return classifyAcpFailure(this.descriptor, this.version, e, method);
  }

  private async call(
    peer: JsonRpcPeer,
    method: string,
    params: Json,
    timeout = REQUEST_TIMEOUT_MS,
    onResult?: (value: unknown) => void,
  ) {
    try {
      return obj(await peer.request(method, params, this.ms(timeout), onResult)) ?? {};
    } catch (e) {
      const failure = this.failure(e, method);
      if (
        method === "session/set_config_option" &&
        params.configId === config(this.session, "mode")?.id &&
        failure.failureCode === "invalid_config"
      ) {
        throw new LaunchError(failure.message, "mode_rejected", failure.diagnostic);
      }
      throw failure;
    }
  }

  private async launch() {
    const opts = this.opts;
    if (!opts?.initiator) throw new LaunchError("Missing launch initiator.");
    const mode = this.admittedMode();
    this.mode = mode;
    return launchAcpPeer({
      descriptor: this.descriptor,
      ctx: this.ctx,
      opts,
      mode,
      epoch: this.epoch,
      configured: this.configured,
      getEpoch: () => this.epoch,
      snapshot: (path) => this.snapshot(path),
      claimLaunch: (original) => this.claimLaunch(original),
      recordLaunch: (child) => this.recordLaunch(child),
      keepIfCurrent: (epoch, proc) => this.keepIfCurrent(epoch, proc),
      setVersion: (v) => {
        this.version = v;
      },
      notice: (code) => this.notice(code),
      call: (p, method, params, timeout, onResult) =>
        this.call(p, method, params, timeout, onResult),
      applySetting: (peer, category, requested) => this.setting(peer, category, requested),
      setMode: (peer) => this.setMode(peer),
      getPeer: () => this.peer,
      setPeer: (peer) => {
        this.peer = peer;
      },
      getCommands: () => this.commands,
      setCommands: (commands) => {
        this.commands = commands;
      },
      getSessionId: () => this.sessionId,
      setSessionId: (id) => {
        this.sessionId = id;
      },
      getSession: () => this.session,
      onOpened: (session) => {
        this.session = session;
        this.observed = current(session);
        this.opened = true;
      },
      matchesSession: (id, cwd) => this.matchesSession(id, cwd),
      setSessionBinding: (same, canResume) => {
        this.sessionBound = same;
        this.resumable = same && canResume;
      },
      emit: (event, eventEpoch) => this.emit(event, eventEpoch),
      onNotification: (method, params, ep) => this.onNotification(method, params, ep),
      onRequest: (peer, id, method, params, ep) => this.onRequest(peer, id, method, params, ep),
      onProcessClosed: (ep, why) => this.processExited(ep, this.failure(new Error(why), "process")),
      processFailure: (why) => this.failure(new Error(why), "process"),
    });
  }

  private async setting(peer: JsonRpcPeer, category: string, requested: string) {
    await applyAcpSetting({
      kind: this.kind,
      peer,
      session: this.session,
      sessionId: this.sessionId,
      configured: this.configured,
      category,
      requested,
      call: (p, method, params, timeout, onResult) =>
        this.call(p, method, params, timeout, onResult),
      getObserved: () => this.observed,
      setObserved: (mode) => {
        this.observed = mode;
      },
      clearCommands: () => this.commands?.clear(this.epoch),
    });
  }

  private async setMode(peer: JsonRpcPeer) {
    const wanted = this.mode.native.sessionMode;
    if (!wanted) {
      checkFlagOnlyMode(this.modes, this.mode, this.session, this.observed);
      return;
    }
    this.applying = true;
    try {
      await this.setting(peer, "mode", wanted);
      if (this.observed !== undefined && modeId(this.kind, this.observed) !== wanted) {
        throw new LaunchError(
          "The agent did not apply the admitted permission mode.",
          "mode_rejected",
        );
      }
      this.restore = false;
    } finally {
      this.applying = false;
    }
  }

  private stopForViolation(reason: "mode_changed" | "output_limit", error?: string) {
    const launch = this.opts?.launch;
    const overflow = reason === "output_limit";
    if (overflow) this.reportLimit();
    else this.notice("mode_changed");
    if (this.busy) {
      this.reportTurn({
        type: "turn",
        state: "failed",
        code: overflow ? "other" : "mode_rejected",
        error: error ?? "The agent changed its own permission mode.",
      });
    }
    // SessionManager reconciles the recorded group even if the first kill attempt fails.
    const retire = () => launch?.exited("failed");
    void this.stop().then(retire, retire);
  }

  private changed(wireMode: string | undefined) {
    const mode = modeId(this.kind, wireMode);
    this.observed = mode;
    if (!this.peer || this.applying) return;
    const outcome = classifyModeChange(this.modes, this.mode, mode);
    if (outcome === "violation") this.stopForViolation("mode_changed");
    else if (outcome === "restore") this.restore = true;
  }

  private async restoreMode(peer: JsonRpcPeer): Promise<boolean> {
    try {
      await this.setMode(peer);
      return true;
    } catch (e) {
      if (this.cancelling) {
        this.endTurn("ended");
        return false;
      }
      this.stopForViolation("mode_changed");
      throw e;
    }
  }

  protected async beginTurn(text: string) {
    this.outputLimited = false;
    this.output = new AcpEvents(
      (e) => this.emit(e),
      () => this.stopForViolation("output_limit", "Too many pending ACP events or tool calls."),
    );
    const peer = this.peer ?? (await this.launch());
    if (this.cancelling) return this.endTurn("ended");
    if (this.restore && !(await this.restoreMode(peer))) return;
    if (this.cancelling) return this.endTurn("ended");
    if (peer !== this.peer) throw new LaunchError("The agent stopped.", "process_exited");
    this.checkDelivery();
    const epoch = this.epoch;
    const commands = this.commands;
    this.prompting = true;
    void this.call(
      peer,
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      TURN_TIMEOUT_MS,
    ).then(
      (result) => this.onPromptResolved(result, epoch, commands),
      (e) => this.onPromptRejected(e, epoch, commands),
    );
  }

  private onPromptResolved(
    result: Json,
    epoch: number,
    commands: SessionCommands | undefined,
  ): void {
    if (epoch !== this.epoch) return;
    this.flushMessage();
    this.prompting = false;
    const { stopReason: reason, sessionId, cwd } = result;
    if (!this.matchesSession(sessionId, cwd)) {
      // A later prompt can omit both fields. Only opening a session can restore the binding.
      this.sessionBound = false;
      this.resumable = false;
      commands?.reset();
    }
    if (reason === "max_tokens" || reason === "max_turn_requests") this.reportLimit();
    if (this.cancelling) {
      this.endTurn("ended");
      return;
    }
    this.output?.drain(() => this.finishPromptTurn(reason, epoch));
  }

  private finishPromptTurn(reason: unknown, epoch: number): void {
    if (epoch !== this.epoch) return;
    const outcome = classifyPromptStopReason(
      this.descriptor.label,
      reason,
      this.resumable,
      this.cancelling,
    );
    if (outcome.kind === "failed") {
      this.endTurn("failed", outcome.error);
      return;
    }
    if (this.sessionBound) this.confirmed("idle", outcome.confirmedAttempt ? "attempt" : undefined);
    this.endTurn("ended");
  }

  private onPromptRejected(e: unknown, epoch: number, commands: SessionCommands | undefined): void {
    if (epoch !== this.epoch) return;
    this.flushMessage();
    if (e instanceof LaunchError && e.failureCode === "not_logged_in") commands?.reset();
    this.endTurn("failed", e instanceof LaunchError ? e : errorText(e));
  }

  protected override reportTurn(event: Extract<DriverEvent, { type: "turn" }>) {
    super.reportTurn(this.cancelling ? { ...event, cancelled: true } : event);
  }

  protected async cancelTurn() {
    this.cancelling = true;
    this.cancelRequests();
    this.peer?.notify("session/cancel", { sessionId: this.sessionId });
    if (!this.prompting && !this.applying && this.peer) this.endTurn("ended");
  }

  private cancelRequests() {
    for (const r of this.requests.values()) {
      r.cancel?.();
    }
    this.requests.clear();
  }

  protected override endTurn(
    state: "ended" | "failed",
    error?: string | LaunchError,
    epoch = this.epoch,
  ) {
    if (epoch === this.epoch && this.busy) this.output?.flushOutput();
    super.endTurn(state, error, epoch);
  }

  protected onProcessGone() {
    this.commands?.reset();
    this.commands = undefined;
    if (this.busy) {
      this.flushMessage();
      this.output?.flushOutput();
    }
    this.opened = false;
    this.peer = undefined;
    this.onTurnEnded();
  }

  protected override onTurnEnded() {
    this.cancelRequests();
    this.output?.close();
    this.output = undefined;
    this.titles.clear();
    this.message = undefined;
    this.prompting = false;
    this.cancelling = false;
  }

  async answer(requestId: string, optionId: string, verify?: AnswerVerification): Promise<boolean> {
    return answerLiveApproval({
      requests: this.requests,
      requestId,
      optionId,
      verify,
      isIdentityCurrent: (id) =>
        id.peer === this.peer &&
        id.epoch === this.epoch &&
        (id.nativeThreadId === undefined || id.nativeThreadId === this.sessionId),
      now: this.ctx.now,
      onAfterRemove: () => {
        if (!this.requests.size) this.observationChanged();
      },
      onDeliveryFailed: (entry) => {
        const proc = this.proc;
        const closed = { type: "request_closed" as const, requestId, reason: "cancelled" as const };
        if (this.output) this.output.push(closed);
        else this.emit(closed, entry.identity.epoch);
        this.processExited(
          entry.identity.epoch,
          this.failure(
            new Error("The agent input channel closed before the reply was written."),
            "process",
          ),
        );
        if (proc !== undefined) void killTree(proc).catch(() => undefined);
      },
    });
  }

  private flushMessage(): void {
    const m = this.message;
    this.message = undefined;
    if (m !== undefined && m.text.trim() !== "") {
      this.output?.push({ type: "message", messageId: m.id, text: m.text });
    }
  }

  private onNotification(method: string, params: Json, epoch: number): void {
    if (epoch !== this.epoch || method !== "session/update") return;
    const u = obj(params.update);
    if (u?.sessionUpdate === "available_commands_update") {
      this.liveCommands()?.observe(epoch, params.sessionId, u.availableCommands);
      return;
    }
    if (!this.opened) {
      if (u?.sessionUpdate === "current_mode_update" || u?.sessionUpdate === "config_option_update")
        this.commands?.clearMatching(epoch, params.sessionId);
      return;
    }
    if (params.sessionId !== this.sessionId) return;
    if (u?.sessionUpdate === "current_mode_update") {
      if (u.currentModeId !== this.observed) this.commands?.clear(epoch);
      else this.commands?.renew(epoch);
      this.changed(str(u.currentModeId));
      return;
    }
    if (u?.sessionUpdate === "config_option_update") {
      this.commands?.clear(epoch);
      this.session.configOptions = u.configOptions;
      if (config(u, "mode")) this.changed(current(u));
      return;
    }
    if (!this.prompting) return;
    dispatchPromptUpdate(u, epoch, {
      nonce: this.nonce,
      titles: this.titles,
      getMessage: () => this.message,
      startMessage: () => {
        this.messageSeq += 1;
        this.message = { id: `${this.nonce}-m${this.messageSeq}`, text: "", bytes: 0 };
        return this.message;
      },
      flushMessage: () => this.flushMessage(),
      isCurrentEpoch: (e) => e === this.epoch,
      reportLimit: () => this.reportLimit(),
      note: (title) => this.note(title),
      pushDelta: (messageId, text) => this.output?.push({ type: "delta", messageId, text }),
      pushActivity: (activity) => this.output?.push(activity),
    });
  }

  private onRequest(
    peer: JsonRpcPeer,
    id: number | string,
    method: string,
    params: Json,
    epoch: number,
  ): void {
    handlePermissionRequest(peer, id, method, params, epoch, {
      rules: this.descriptor.options,
      version: this.version,
      isFullAccess: () => this.mode.tier === "full",
      cwd: this.opts?.cwd,
      requests: this.requests,
      isCurrentEpoch: (e) => e === this.epoch,
      canAcceptPermission: (p, sid) =>
        this.peer === p && sid === this.sessionId && this.prompting && !this.cancelling,
      flushMessage: () => this.flushMessage(),
      stopForOutputLimit: (error) => this.stopForViolation("output_limit", error),
      permissionNotice: (code) => this.permissionNotice(code),
      nextRequestId: () => this.nextRequestId("acp"),
      pushRequest: (event) => this.output?.push(event),
      pushRequestClosed: (requestId, reason) =>
        this.output?.push({ type: "request_closed", requestId, reason }),
    });
  }
}
