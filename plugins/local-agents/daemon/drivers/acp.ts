// ACP v1, one stdio peer per admitted tree. Only the SDK mode mapping supplies authority.

import {
  type AnswerDecision,
  EXTERNAL_EVENT_LIMITS,
  type LocalAgentModeSpec,
  localAgentSpecs,
} from "@capybara-hq/plugin-sdk";
import type { AcpDescriptor } from "../agents/types.js";
import { headBytes, safeId } from "../events.js";
import { vendorDiagnostic, vendorFailure } from "../failure.js";
import type {
  AgentKind,
  DriverEvent,
  DriverSessionOptions,
  DriverSink,
  DriverStartOptions,
} from "../protocol.js";
import { OPEN_REQUESTS_MAX } from "../protocol.js";
import { AcpEvents } from "./acp-events.js";
import { BaseDriver, checkDirectory, type DriverContext, errorText, LaunchError } from "./base.js";
import { acpEnv, probeLogin, probeVersion, recordAcpLogin } from "./detect.js";
import { acpCommand, acpExecutable } from "./probe.js";
import {
  JsonRpcPeer,
  killTree,
  olderThan,
  ProcessExited,
  RpcError,
  spawnAgent,
  spawned,
  summarize,
} from "./process.js";
import { versionNotice, versionWarning } from "./version.js";

// Only expand generic one-shot labels. Keep named choices and scopes as supplied.
function permissionLabel(
  kind: unknown,
  decision: AnswerDecision,
  optionKind: unknown,
  name: string,
) {
  if (kind === "read" || kind === "edit") {
    if (decision === "allow" && optionKind === "allow_once" && name === "Allow")
      return kind === "read"
        ? { zh: "允许本次读取", en: "Allow read once" }
        : { zh: "允许本次编辑", en: "Allow edit once" };
    if (
      decision === "deny" &&
      optionKind === "reject_once" &&
      (name === "Reject" || name === "Deny")
    )
      return kind === "read"
        ? { zh: "拒绝读取", en: `${name} read` }
        : { zh: "拒绝编辑", en: `${name} edit` };
  }
  return { zh: name, en: name };
}

const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };
const INIT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** A turn that runs longer than this is given up. */
const TURN_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const DELTA_MAX_CHARS = 16 * 1024;

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

interface OpenRequest {
  rpcId: number | string;
  peer: JsonRpcPeer;
  /** Our option id (safe for the event) → the agent's. */
  options: Map<string, string>;
}

/** The text of an ACP tool call's `content` list (text blocks and diff paths). */
function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      const c = obj(raw);
      if (c?.type === "content") return str(obj(c.content)?.text) ?? "";
      if (c?.type === "diff")
        return `${str(c.path) ?? ""}\n${str(c.newText)?.slice(0, 2000) ?? ""}`;
      return "";
    })
    .filter((t) => t !== "")
    .join("\n");
}

const activityStatus = (s: unknown): "running" | "done" | "failed" =>
  s === "completed" ? "done" : s === "failed" ? "failed" : "running";

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(obj).filter((v) => v !== undefined) : [];
}
function config(session: Json, category: string) {
  return list(session.configOptions).find((o) => o.category === category);
}
function current(session: Json) {
  return str(config(session, "mode")?.currentValue) ?? str(obj(session.modes)?.currentModeId);
}
const COPILOT_MODE_PREFIX = "https://agentclientprotocol.com/protocol/session-modes#";

export class AcpDriver extends BaseDriver {
  // Only these two exact Copilot identifiers have SDK equivalents. Never match arbitrary fragments.
  private modeId(id: string | undefined) {
    if (this.kind === "copilot") {
      if (id === `${COPILOT_MODE_PREFIX}agent`) return "agent";
      if (id === `${COPILOT_MODE_PREFIX}plan`) return "plan";
    }
    return id;
  }

  private peer: JsonRpcPeer | undefined;
  private readonly requests = new Map<string, OpenRequest>();
  private readonly titles = new Map<string, string>();
  private output: AcpEvents | undefined;
  private outputLimited = false;
  private reportLimit() {
    if (this.outputLimited) return;
    this.outputLimited = true;
    this.notice("output_limit");
  }
  private opened = false;
  private message: { id: string; text: string; bytes: number } | undefined;
  private messageSeq = 0;
  private sequence = 0;
  private version: string | undefined;
  private loginEvidence: (loggedIn: boolean) => void = () => {};
  private mode!: LocalAgentModeSpec;
  private session: Json = {};
  private restore = false;
  private applying = false;
  private observed: string | undefined;
  private prompting = false;
  private cancelling = false;
  private readonly modes: readonly LocalAgentModeSpec[];

  constructor(
    private readonly descriptor: AcpDescriptor<AgentKind>,
    ctx: DriverContext,
    sink: DriverSink,
  ) {
    super(descriptor.kind, ctx, sink);
    this.modes = localAgentSpecs().find((spec) => spec.kind === this.kind)?.modes ?? [];
  }

  readonly interruptReason = "cancelled";
  private started = false;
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
    if (!this.opts?.storedCwd)
      throw new LaunchError(
        "This session was created with an older version and cannot be resumed. Start a new session.",
        "resume_failed",
      );
    if (this.opts?.storedCwd !== this.opts?.cwd) return false;
    await this.launch();
    return true;
  }
  private permissionNotice(code: "no_usable_options" | "approval_in_full_access") {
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
    if (e instanceof LaunchError) return e;
    const { label, errors, loginSteps } = this.descriptor;
    const msg = vendorDiagnostic(errorText(e));
    // Some providers wrap plan restrictions in the same RPC error as a missing login.
    if (errors.subscription?.test(msg)) return new LaunchError(msg, "subscription_required", msg);
    const rpc = e instanceof RpcError ? e : undefined;
    if (
      rpc?.code === -32000 ||
      /auth_required/i.test(msg) ||
      obj(rpc?.data)?.code === "auth_required" ||
      errors.auth?.test(msg)
    ) {
      this.loginEvidence(false);
      return new LaunchError(loginSteps, "not_logged_in", msg);
    }
    if (errors.network?.test(msg))
      return new LaunchError(`${label} could not reach its service.`, "network", msg);
    if (errors.quota?.test(msg))
      return new LaunchError(`${label} reports its usage limit is reached.`, "quota", msg);
    if (errors.policy?.test(msg)) return new LaunchError(msg, "policy", msg);
    if (errors.rateLimit?.test(msg)) return new LaunchError(msg, "rate_limit", msg);
    if (rpc?.code === -32601)
      return new LaunchError(
        `${label} ${this.version ?? ""} does not support ${method}.`,
        "invalid_config",
        msg,
      );
    if (method === "process" || e instanceof ProcessExited)
      return vendorFailure(msg, "process_exited");
    if (method === "session/set_mode") return vendorFailure(msg, "mode_rejected");
    if (method.startsWith("session/set_")) return vendorFailure(msg, "invalid_config");
    if (method === "session/load" || method === "session/resume")
      return vendorFailure(msg, "resume_failed");
    return vendorFailure(msg, method === "session/prompt" ? "other" : "start_failed");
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
      )
        throw new LaunchError(failure.message, "mode_rejected", failure.diagnostic);
      throw failure;
    }
  }
  private async launch() {
    const opts = this.opts;
    if (!opts?.initiator) throw new LaunchError("Missing launch initiator.");
    const mode = this.admittedMode();
    this.mode = mode;
    const d = this.descriptor;
    const epoch = this.epoch;
    const path = acpExecutable(d, this.ctx.env);
    if (!path)
      throw new LaunchError(`${d.label} is not installed on this computer.`, "not_installed");
    const original = this.snapshot(path);
    const { file, identity } = original;
    const identified = d.preExecIdentity?.(file);
    if (identified === "unknown")
      throw new LaunchError(
        `Could not verify the identity of ${d.label}. ${d.installSteps ?? ""}`.trim(),
        "identity_mismatch",
      );
    if (identified === "legacy")
      throw new LaunchError(`Unsupported legacy ${d.label}.`, "identity_mismatch");
    const o = { ...this.ctx, home: this.ctx.home ?? this.ctx.env.HOME ?? opts.cwd };
    this.version = await probeVersion(d, file, o, "launch");
    const v = this.version;
    if (v === "legacy" || (v && olderThan(v, d.minVersion)))
      throw new LaunchError(
        `${d.label} requires version ${d.minVersion} or later.`,
        v === "legacy" ? "identity_mismatch" : "outdated",
      );
    const warning = versionWarning(d, v);
    if (warning) {
      if (opts.initiator !== "person")
        throw new LaunchError(
          v
            ? `${warning.replace(/\.$/, "")}; agents cannot start it until it is tested, or start it yourself`
            : `${d.label}'s version could not be checked; agents cannot start it`,
        );
      const code = versionNotice(d.testedUpTo, v);
      if (code) this.notice(code);
    }
    this.loginEvidence = (value) => {
      try {
        if (this.snapshot(path).identity === identity) recordAcpLogin(d, file, o, value);
      } catch {
        // An uninstalled binary cannot contribute evidence to future detection.
      }
    };
    if ((await probeLogin(d, file, o)) === false)
      throw new LaunchError(d.loginSteps, "not_logged_in");
    if (epoch !== this.epoch) throw new LaunchError("The launch was stopped.", "stopped");
    checkDirectory(opts.cwd);
    this.claimLaunch(original);
    if (d.preExecIdentity && d.preExecIdentity(file) !== "ok")
      throw new LaunchError(
        `Could not verify the identity of ${d.label}. ${d.installSteps ?? ""}`.trim(),
        "identity_mismatch",
      );
    const proc = spawnAgent(
      ...acpCommand(d, file, this.ctx.env, [...d.acpArgs, ...mode.native.launchArgs]),
      { cwd: opts.cwd, env: acpEnv(d, this.ctx.env) },
      (child) => this.recordLaunch(child),
    );
    try {
      await spawned(proc);
      let closed: string | undefined;
      const peer = new JsonRpcPeer(proc, {
        jsonrpc: true,
        acpStderr: true,
        onNotification: (method, params) => this.onNotification(method, params, epoch),
        onRequest: (id, method, params, p) => this.onRequest(p, id, method, params, epoch),
        onClose: (why) => {
          closed = why;
          if (this.peer === peer)
            this.processExited(epoch, this.failure(new Error(why), "process"));
        },
      });
      const init = await this.call(
        peer,
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: CLIENT_INFO,
        },
        INIT_TIMEOUT_MS,
      );
      if (init.protocolVersion !== 1)
        throw new LaunchError(
          "This version speaks ACP protocol " +
            String(init.protocolVersion) +
            "; Capybara supports 1.",
          "invalid_config",
        );
      if (d.agentName && !d.agentName.test(str(obj(init.agentInfo)?.name) ?? ""))
        throw new LaunchError(`Unexpected ACP agent identity for ${d.label}.`, "identity_mismatch");
      const caps = obj(init.agentCapabilities);
      const args = { cwd: opts.cwd, mcpServers: [] };
      const opened = (result: unknown) => {
        const session = obj(result) ?? {};
        if (!this.sessionId) {
          const id = str(session.sessionId);
          if (!id || !/^[A-Za-z0-9._:-]{1,256}$/.test(id))
            throw new LaunchError("Invalid ACP session identifier.");
          this.sessionId = id;
        }
        this.session = session;
        this.observed = current(session);
        this.opened = true;
      };
      if (this.sessionId !== undefined) {
        const method = obj(obj(caps?.sessionCapabilities)?.resume)
          ? "session/resume"
          : caps?.loadSession === true
            ? "session/load"
            : undefined;
        if (!method)
          throw new LaunchError("This version cannot pick a session up.", "resume_failed");
        await this.call(
          peer,
          method,
          { ...args, sessionId: this.sessionId },
          REQUEST_TIMEOUT_MS,
          opened,
        );
      } else {
        await this.call(peer, "session/new", args, REQUEST_TIMEOUT_MS, opened);
        const sessionId = str(this.session.sessionId);
        if (!sessionId) throw new LaunchError("The agent started no session.");
        this.sessionId = sessionId;
        const session = { sessionId, cwd: opts.cwd, ...(v && { version: v }) };
        if (!opts.launch?.persist) throw new LaunchError("Missing session storage.");
        await opts.launch.persist(session);
        this.emit({ type: "session", ...session }, epoch);
      }
      try {
        if (opts.model) await this.setting(peer, "model", opts.model);
        if (opts.effort) await this.setting(peer, "thought_level", opts.effort);
      } catch (e) {
        if (e instanceof LaunchError && e.failureCode === "invalid_config")
          this.notice("settings_not_applied");
        throw e;
      }
      await this.setMode(peer);
      await this.keepIfCurrent(epoch, proc);
      if (closed !== undefined) throw this.failure(new Error(closed), "process");
      this.peer = peer;
      return peer;
    } catch (e) {
      await killTree(proc, 1000);
      throw e;
    }
  }

  private async setting(peer: JsonRpcPeer, category: string, requested: string) {
    const option = config(this.session, category);
    const legacy =
      category === "mode"
        ? obj(this.session.modes)
        : category === "model"
          ? obj(this.session.models)
          : undefined;
    const offered = (
      option
        ? list(option.options)
            .flatMap((item) => (item.options ? list(item.options) : [item]))
            .map((item) => str(item.value))
        : category === "mode"
          ? list(legacy?.availableModes).map((m) => str(m.id))
          : list(legacy?.availableModels).map((m) => str(m.modelId))
    ).filter(Boolean);
    const value =
      category === "mode" && !offered.includes(requested)
        ? (offered.find((id) => this.modeId(id) === requested) ?? requested)
        : requested;
    if (!offered.includes(value))
      throw new LaunchError(
        "this session does not offer the " +
          category +
          ' "' +
          value +
          '" (it offers ' +
          offered.join(", ") +
          ").",
        category === "mode" ? "mode_rejected" : "invalid_config",
      );
    const args = { sessionId: this.sessionId };
    // Process replies in wire order with notifications, even in a single stdout chunk.
    const observe = (reply: unknown) => {
      const mode = current(obj(reply) ?? {});
      if (mode !== undefined) this.observed = mode;
    };
    if (option) {
      if (!str(option.id)) throw new LaunchError("Missing config option id.", "invalid_config");
      const result = await this.call(
        peer,
        "session/set_config_option",
        {
          ...args,
          configId: option.id,
          value,
        },
        REQUEST_TIMEOUT_MS,
        observe,
      );
      // ACP config writes return the resulting option set. A missing mode cannot
      // confirm the launch. The legacy set_mode RPC instead acknowledges with {}.
      if (category === "mode" && current(result) !== value)
        throw new LaunchError(
          "The agent did not apply the admitted permission mode.",
          "mode_rejected",
        );
      if (Array.isArray(result.configOptions)) this.session.configOptions = result.configOptions;
      return current(result);
    }
    // Legacy set_mode can acknowledge with {}. Only mode evidence from this
    // write onward describes its effect. Flag-only modes never clear evidence.
    if (category === "mode") this.observed = undefined;
    const result = await this.call(
      peer,
      `session/set_${category}`,
      {
        ...args,
        [`${category}Id`]: value,
      },
      REQUEST_TIMEOUT_MS,
      observe,
    );
    return current(result);
  }

  private async setMode(peer: JsonRpcPeer) {
    const wanted = this.mode.native.sessionMode;
    if (!wanted) {
      const actual = current(this.session);
      // A process-only override may be independent of session modes (agy yolo).
      // When all modes are launch flags, a contradictory reported mode is unsafe.
      const flagsOnly = this.modes.every((m) => !m.native.sessionMode);
      if (
        (flagsOnly && actual && actual !== this.mode.id) ||
        (this.observed && this.observed !== actual && this.observed !== this.mode.id)
      )
        throw new LaunchError(
          "The agent did not apply the admitted permission mode.",
          "mode_rejected",
        );
      return;
    }
    this.applying = true;

    try {
      await this.setting(peer, "mode", wanted);
      if (this.observed !== undefined && this.modeId(this.observed) !== wanted)
        throw new LaunchError(
          "The agent did not apply the admitted permission mode.",
          "mode_rejected",
        );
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
    if (this.busy)
      this.reportTurn({
        type: "turn",
        state: "failed",
        code: overflow ? "other" : "mode_rejected",
        error: error ?? "The agent changed its own permission mode.",
      });
    // SessionManager reconciles the recorded group even if the first kill attempt fails.
    const retire = () => launch?.exited("failed");
    void this.stop().then(retire, retire);
  }
  private changed(wireMode: string | undefined) {
    const mode = this.modeId(wireMode);
    this.observed = mode;
    if (!this.peer || this.applying) {
      return;
    }
    const expected = this.mode.native.sessionMode ?? this.mode.id;
    if (mode === expected) return;
    const tiers = ["read-only", "ask", "edits", "auto", "full"];
    const known = this.modes.find((m) => (m.native.sessionMode ?? m.id) === mode);
    if (
      !known ||
      tiers.indexOf(known.tier) >= tiers.indexOf(this.mode.tier) ||
      !this.mode.native.sessionMode
    )
      this.stopForViolation("mode_changed");
    else this.restore = true;
  }

  protected async beginTurn(text: string) {
    this.outputLimited = false;
    this.output = new AcpEvents(
      (e) => this.emit(e),
      () => this.stopForViolation("output_limit", "Too many pending ACP events or tool calls."),
    );
    const peer = this.peer ?? (await this.launch());
    if (this.cancelling) return this.endTurn("ended");
    if (this.restore) {
      try {
        await this.setMode(peer);
      } catch (e) {
        if (this.cancelling) return this.endTurn("ended");
        this.stopForViolation("mode_changed");
        throw e;
      }
    }
    if (this.cancelling) return this.endTurn("ended");
    if (peer !== this.peer) throw new LaunchError("The agent stopped.", "process_exited");
    this.checkDelivery();
    const epoch = this.epoch;
    this.prompting = true;
    void this.call(
      peer,
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      TURN_TIMEOUT_MS,
    ).then(
      (result) => {
        if (epoch !== this.epoch) return;
        this.flushMessage();
        this.prompting = false;
        const reason = result.stopReason;
        if (reason === "max_tokens" || reason === "max_turn_requests") this.reportLimit();
        if (this.cancelling) return this.endTurn("ended");
        this.output?.drain(() => {
          if (epoch !== this.epoch) return;
          if (reason === "refusal")
            this.endTurn(
              "failed",
              new LaunchError(`${this.descriptor.label} refused this request.`, "policy"),
            );
          else if (
            reason === "end_turn" ||
            reason === "max_tokens" ||
            reason === "max_turn_requests" ||
            reason === "cancelled"
          ) {
            if (reason !== "cancelled") this.loginEvidence(true);
            this.endTurn("ended");
          } else this.endTurn("failed", "Unexpected ACP stop reason.");
        });
      },
      (e) => {
        if (epoch !== this.epoch) return;
        this.flushMessage();
        this.endTurn("failed", e instanceof LaunchError ? e : errorText(e));
      },
    );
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
    for (const r of this.requests.values())
      r.peer.respond(r.rpcId, { outcome: { outcome: "cancelled" } });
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
  async answer(requestId: string, optionId: string): Promise<boolean> {
    const r = this.requests.get(requestId);
    if (r === undefined) return false; // answered already, or its turn is over
    const agentOption = r.options.get(optionId);
    if (agentOption === undefined) throw new Error(`Unknown option "${optionId}".`);
    this.requests.delete(requestId);
    r.peer.respond(r.rpcId, { outcome: { outcome: "selected", optionId: agentOption } });
    return true;
  }

  /** A tool call's event id: the process's nonce first (ids may repeat across processes). */
  private toolId(raw: unknown): string | undefined {
    const id = str(raw);
    return id === undefined ? undefined : safeId(`${this.nonce}-${id}`, 128);
  }

  private flushMessage(): void {
    const m = this.message;
    this.message = undefined;
    if (m !== undefined && m.text.trim() !== "")
      this.output?.push({ type: "message", messageId: m.id, text: m.text });
  }

  private onNotification(method: string, params: Json, epoch: number): void {
    if (epoch !== this.epoch || method !== "session/update") return;
    if (params.sessionId !== this.sessionId) return;
    const u = obj(params.update);
    if (!this.opened) return;
    if (u?.sessionUpdate === "current_mode_update") {
      this.changed(str(u.currentModeId));
      return;
    }
    if (u?.sessionUpdate === "config_option_update") {
      this.session.configOptions = u.configOptions;
      if (config(u, "mode")) this.changed(current(u));
      return;
    }
    if (!this.prompting) return;
    switch (u?.sessionUpdate) {
      case "plan":
        this.note(summarize(u.entries, 1000) || "Plan");
        return;
      case "agent_message_chunk": {
        const content = obj(u.content);
        if (content?.type !== "text") return;
        if (this.message === undefined) {
          this.messageSeq += 1;
          this.message = { id: `${this.nonce}-m${this.messageSeq}`, text: "", bytes: 0 };
        }
        const remaining = EXTERNAL_EVENT_LIMITS.textBytes - this.message.bytes;
        const chunk = str(content.text) ?? "";
        if (!chunk) return;
        if (remaining <= 0) {
          this.reportLimit();
          return;
        }
        const prefix = headBytes(chunk, remaining);
        if (prefix.length !== chunk.length) this.reportLimit();
        this.message.text += prefix;
        this.message.bytes =
          prefix.length === chunk.length
            ? this.message.bytes + Buffer.byteLength(prefix)
            : EXTERNAL_EVENT_LIMITS.textBytes;
        if (this.message.text.length <= DELTA_MAX_CHARS)
          this.output?.push({ type: "delta", messageId: this.message.id, text: this.message.text });
        return;
      }
      case "tool_call": {
        this.flushMessage();
        if (epoch !== this.epoch) return;
        const id = this.toolId(u.toolCallId);
        if (id === undefined) return;
        const title = (str(u.title) ?? str(u.kind) ?? "Tool").slice(0, 200);
        const status = activityStatus(u.status);
        if (status === "running") this.titles.set(id, title);
        else this.titles.delete(id);
        const detail = summarize(u.rawInput, 4000) || toolContentText(u.content).slice(0, 4000);
        this.output?.push({
          type: "activity",
          activityId: id,
          title,
          ...(detail !== "" && { detail }),
          status,
        });
        return;
      }
      case "tool_call_update": {
        const id = this.toolId(u.toolCallId);
        const status = activityStatus(u.status);
        if (id === undefined) return;
        const title = (str(u.title) ?? this.titles.get(id) ?? "Tool").slice(0, 200);
        if (status === "running") this.titles.set(id, title);
        else this.titles.delete(id);
        const detail = toolContentText(u.content).slice(0, 4000);
        this.output?.push({
          type: "activity",
          activityId: id,
          title,
          ...(detail !== "" && { detail }),
          status,
        });
        return;
      }
      default:
    }
  }

  private onRequest(
    peer: JsonRpcPeer,
    id: number | string,
    method: string,
    params: Json,
    epoch: number,
  ): void {
    if (method !== "session/request_permission" || epoch !== this.epoch) {
      peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
      return;
    }
    const cancel = () => peer.respond(id, { outcome: { outcome: "cancelled" } });
    if (
      this.peer !== peer ||
      params.sessionId !== this.sessionId ||
      !this.prompting ||
      this.cancelling
    ) {
      cancel();
      return;
    }
    this.flushMessage();
    if (epoch !== this.epoch) return;
    if (this.requests.size >= OPEN_REQUESTS_MAX) {
      cancel();
      this.stopForViolation("output_limit", "Too many open permission requests.");
      return;
    }
    const options = new Map<string, string>();
    const shown: Extract<DriverEvent, { type: "request" }>["options"] = [];
    const call = obj(params.toolCall) ?? {};
    const seen = new Set<string>();

    let filteredModeChange = false;
    const rules = this.descriptor.options;
    const version = this.version;
    const offered = list(params.options);
    const questions = rules.questionSet?.(call, offered) ?? true;
    for (const o of offered) {
      const raw = str(o.optionId);
      if (!raw || raw.length > 256 || seen.has(raw)) {
        this.permissionNotice("no_usable_options");
        cancel();
        return;
      }
      seen.add(raw);
      let decision: AnswerDecision | undefined;
      const modeChange = rules.modeChanging?.includes(raw) || rules.modeChangingPattern?.test(raw);
      if (modeChange) filteredModeChange = true;
      const persistent = rules.dropped?.includes(raw) || rules.persistentPattern?.test(raw);
      if (!modeChange && !persistent) {
        if (questions && rules.question?.(call, o)) decision = "choice";
        else if (o.kind === "allow_once") decision = "allow";
        else if (o.kind === "reject_once") decision = "deny";
        else if (
          version &&
          rules.session?.some(
            (r) =>
              r.optionId === raw &&
              !olderThan(version, r.minVersion) &&
              !olderThan(r.maxVersion, version),
          )
        ) {
          if (o.kind === "allow_always") decision = "allow-session";
          if (o.kind === "reject_always") decision = "deny";
        }
      }
      if (!decision) {
        continue;
      }
      const ours = `o${options.size + 1}`;
      options.set(ours, raw);
      const name = (str(o.name) || raw).slice(0, 200);
      shown.push({ id: ours, decision, label: permissionLabel(call.kind, decision, o.kind, name) });
    }
    if (!shown.length && rules.modeChangeNotice) {
      if (filteredModeChange)
        this.output?.push({
          type: "notice",
          noticeId: `n${this.nonce}-${++this.sequence}`,
          code: "mode_change_required",
        });
      cancel();
      return;
    }
    if (!shown.length || shown.length > EXTERNAL_EVENT_LIMITS.options) {
      this.permissionNotice("no_usable_options");
      cancel();
      return;
    }
    if (this.mode.tier === "full" && shown.some((o) => o.decision !== "choice"))
      this.permissionNotice("approval_in_full_access");
    const requestId = `p${this.nonce}-${++this.sequence}`;
    this.requests.set(requestId, { rpcId: id, peer, options });
    const command = str(obj(call.rawInput)?.command)?.slice(0, 4000);
    this.output?.push({
      type: "request",
      requestId,
      ...(command && { command }),
      ...(this.opts && { cwd: this.opts.cwd }),
      title: str(call.title)?.slice(0, 200) ?? "Allow this action?",
      detail: summarize(call.rawInput, 4000) || toolContentText(call.content).slice(0, 4000),
      options: shown,
    });
  }
}
