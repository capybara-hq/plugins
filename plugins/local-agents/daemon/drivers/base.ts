// What the three drivers share: the turn queue (one turn at a time, later messages wait, an
// interrupt cancels the running turn first), one process per tree and no dispatch after stop.

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { type ExternalNoticeCode, localAgentModePolicy } from "@capybara-hq/plugin-sdk";
import { effortsFor } from "../../src/efforts.js";
import { descriptors } from "../agents/index.js";
import { failureFields, LaunchError, vendorFailure } from "../failure.js";
import type {
  AgentKind,
  AnswerVerification,
  Driver,
  DriverEvent,
  DriverObservation,
  DriverResumeEvidence,
  DriverSessionOptions,
  DriverSink,
  DriverStartOptions,
  DriverTurn,
  IdleCatalogScope,
} from "../protocol.js";
import { dedicatedProbe, probeVersion } from "./probe.js";
import {
  type Env,
  findExecutable,
  killTree,
  lastLine,
  MissingLaunchHelper,
  olderThan,
  ProcessExited,
  RpcError,
} from "./process.js";
import { dedicatedTestedUpTo, MIN_VERSIONS, versionNotice, versionWarning } from "./version.js";

export const AGENT_LABELS: Record<AgentKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: descriptors.agy.label,
  copilot: descriptors.copilot.label,
  qwen: descriptors.qwen.label,
  kimi: descriptors.kimi.label,
};

export const AGENT_BINARIES: Record<AgentKind, string> = {
  claude: "claude",
  codex: "codex",
  agy: descriptors.agy.binary,
  copilot: descriptors.copilot.binary,
  qwen: descriptors.qwen.binary,
  kimi: descriptors.kimi.binary,
};

/** Check the actual path at launch, including after process loss. Never normalize away "..". */
export function checkDirectory(cwd: string) {
  try {
    if (!cwd.split("/").includes("..") && realpathSync.native(cwd) === cwd) return;
  } catch {
    /* Do not include the absolute path in a diagnostic. */
  }
  throw new LaunchError(
    "The working directory must be an absolute path without links or parent segments.",
    "invalid_cwd",
  );
}

/** How long an interrupted turn may take to end before its process is killed. */
export const INTERRUPT_WAIT_MS = 10_000;

export interface DriverContext {
  home?: string;
  /** The login environment the agents run in (its PATH finds the binaries). */
  env: Env;
  /** Scales every wait (tests shorten them). */
  timeoutScale?: number;
  /** Clock source for expiry checks (defaults to Date.now; injectable for tests). */
  now?: () => number;
}

/** 8 random characters for an agent process's event ids. */
export const newNonce = (): string => randomBytes(4).toString("hex");

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export { LaunchError } from "../failure.js";

/** Snapshot the resolved file as well as its PATH entry. A symlink can switch during a probe. */
function executable(path: string) {
  const file = realpathSync.native(path);
  const s = statSync(file);
  return { path, file, identity: [s.dev, s.ino, s.mtimeMs, s.size].join("/") };
}
type Executable = ReturnType<typeof executable>;
function unchanged(original: Executable) {
  try {
    const current = executable(original.path);
    return current.file === original.file && current.identity === original.identity;
  } catch {
    return false;
  }
}

export abstract class BaseDriver implements Driver {
  private runningBinary?: Executable;
  private launchOptions: DriverSessionOptions | undefined;
  protected snapshot(path: string) {
    try {
      return executable(path);
    } catch {
      throw new LaunchError("The executable is no longer available.", "not_installed");
    }
  }

  protected checkRunningBinary() {
    if (this.runningBinary && !unchanged(this.runningBinary)) {
      delete this.runningBinary;
      this.notice("binary_changed");
    }
  }
  protected opts: DriverSessionOptions | undefined;
  protected sessionId: string | undefined;
  protected proc: ChildProcessWithoutNullStreams | undefined;
  /**
   * Set anew for every agent process: event ids built from the protocol's own counters (request
   * numbers, message sequence) start with it, so a later process never repeats an id the kernel
   * already holds for this conversation (it drops repeats).
   */
  protected nonce = newNonce();
  /** A turn runs in the agent. */
  protected busy = false;
  /** Messages waiting for the running turn to end. */
  private readonly queue: { text: string; turn: DriverTurn | undefined }[] = [];
  /** Moves on at every stop: what an older process reports is dropped. */
  protected epoch = 0;
  private idleWaiters: (() => void)[] = [];
  /** Turns begun, and the last of them that reported its end. */
  private turnSeq = 0;
  private endedSeq = 0;

  constructor(
    readonly kind: AgentKind,
    protected readonly ctx: DriverContext,
    private readonly sink: DriverSink,
  ) {}

  protected abstract readonly requests: ReadonlyMap<string, unknown>;
  private evidence:
    | { epoch: number; child: ChildProcessWithoutNullStreams; state: DriverObservation }
    | undefined;

  protected resumeProof: DriverResumeEvidence | undefined;

  /** A confirmed final exchange can outlive its process. The next turn starts unknown. */
  resumeEvidence(): DriverResumeEvidence | undefined {
    const proof = this.resumeProof;
    if (!proof || this.busy || this.requests.size || !this.runningBinary) return undefined;
    if (this.opts !== this.launchOptions) return undefined;
    if (proof.sessionId !== this.sessionId || proof.cwd !== this.opts?.cwd) return undefined;
    return proof;
  }

  /** Even a late request with no turn to admit it invalidates idle evidence immediately. */
  protected trackRequest<T>(requests: Map<string, T>, id: string, request: T) {
    const first = requests.size === 0;
    requests.set(id, request);
    if (first) this.observationChanged();
  }

  private readiness = Symbol();

  protected observationChanged(): void {
    this.readiness = Symbol();
    try {
      this.opts?.launch?.observationChanged?.();
    } catch {
      // The private channel is optional and cannot fail a turn.
    }
  }

  /** Called only on protocol acknowledgement. A queued or written message is insufficient. */
  protected confirmed(
    state: DriverObservation,
    disposition?: DriverResumeEvidence["disposition"],
  ): void {
    if (!this.busy || !this.proc) return;
    if (
      state === "running" &&
      this.evidence?.state === state &&
      this.evidence.epoch === this.epoch &&
      this.evidence.child === this.proc
    )
      return;
    this.evidence = { epoch: this.epoch, child: this.proc, state };
    // Idle becomes observable only after endTurn releases the busy flag.
    if (state === "running") this.observationChanged();
    const sessionId = this.sessionId;
    const cwd = this.opts?.cwd;
    if (state === "idle" && disposition && sessionId && cwd && !this.requests.size)
      this.resumeProof = Object.freeze({ sessionId, cwd, disposition });
  }

  observe(): DriverObservation | undefined {
    const e = this.evidence;
    if (
      !e ||
      e.epoch !== this.epoch ||
      e.child !== this.proc ||
      !this.launched ||
      this.requests.size ||
      (e.state === "idle" && this.queue.length > 0) ||
      this.busy !== (e.state === "running")
    )
      return undefined;
    const child = e.child;
    if (
      !child.pid ||
      child.killed ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !child.stdin.writable ||
      !child.stdout.readable
    )
      return undefined;
    return e.state;
  }

  protected ownerReadFence(scope: IdleCatalogScope) {
    const options = this.launchOptions;
    const readiness = this.readiness;
    const evidence = this.evidence;
    const turn = this.currentTurn;
    const epoch = this.epoch;
    if (
      !options ||
      !evidence ||
      !scope.sessionId ||
      options.initiator !== "person" ||
      scope.agent !== this.kind ||
      scope.conversationId !== options.conversationId ||
      scope.cwd !== options.cwd ||
      scope.mode !== options.mode ||
      scope.model !== (options.model ?? null) ||
      scope.effort !== (options.effort ?? null)
    )
      return;
    if (scope.turnId === null ? !!turn : !scope.turnId || scope.turnId !== turn?.messageId) return;
    return () =>
      this.epoch === epoch &&
      this.readiness === readiness &&
      this.evidence === evidence &&
      this.opts === options &&
      this.launchOptions === options &&
      this.currentTurn === turn &&
      this.sessionId === scope.sessionId &&
      !this.queue.length &&
      !!this.runningBinary &&
      this.observe() === (scope.turnId === null ? "idle" : "running");
  }

  /** Keep the native evidence separate from the daemon's person and tree checks. */
  protected captureIdleCatalog(
    scope: IdleCatalogScope,
    live: () => import("./session-commands.js").SessionCommands | undefined,
  ) {
    const options = this.launchOptions;
    const commands = live();
    if (!options || !commands || !scope.sessionId || scope.turnId !== null) return;
    const readiness = this.readiness;
    const evidence = this.evidence;
    const current = () =>
      this.readiness === readiness &&
      this.evidence === evidence &&
      this.observe() === "idle" &&
      !this.currentTurn &&
      this.opts === options &&
      this.launchOptions === options &&
      options.initiator === "person" &&
      scope.agent === this.kind &&
      scope.conversationId === options.conversationId &&
      scope.cwd === options.cwd &&
      scope.mode === options.mode &&
      scope.model === (options.model ?? null) &&
      scope.effort === (options.effort ?? null) &&
      this.sessionId === scope.sessionId &&
      live() === commands;
    if (!current()) return;
    const proof = commands.capture(this.epoch, scope.sessionId);
    if (!proof) return;
    return { ...proof, current: () => current() && proof.current() };
  }

  protected ms(n: number): number {
    return Math.max(1, Math.round(n * (this.ctx.timeoutScale ?? 1)));
  }

  /** The agent's binary on the login PATH, or an error the person can act on. */
  protected binary(): string {
    if (this.opts) checkDirectory(this.opts.cwd);
    const name = AGENT_BINARIES[this.kind];
    const file = findExecutable(name, this.ctx.env);
    if (file === undefined)
      throw new LaunchError(
        `${AGENT_LABELS[this.kind]} is not installed on this computer: no \`${name}\` on the login PATH.`,
        "not_installed",
      );
    return file;
  }

  /** Reports an event of the process started in `epoch` (dropped once the driver moved on). */
  protected emit(e: DriverEvent, epoch = this.epoch): void {
    if (epoch === this.epoch) this.sink(e, this.currentTurn?.messageId);
  }

  private noticeSeq = 0;
  private requestSeq = 0;

  /** Allocates a fresh, collision-free public request ID decoupled from any native tool ID. */
  protected nextRequestId(prefix = "r"): string {
    return `${prefix}-${this.nonce}-${++this.requestSeq}-${randomBytes(4).toString("hex")}`;
  }

  protected notice(code: ExternalNoticeCode) {
    this.emit({ type: "notice", noticeId: `${this.nonce}-${++this.noticeSeq}-${code}`, code });
  }

  protected reportTurn(
    event: Extract<DriverEvent, { type: "turn" }>,
    id = this.currentTurn?.messageId,
  ) {
    this.sink(event, id);
  }

  /** Ends the running turn and starts the next queued one. */
  protected endTurn(
    state: "ended" | "failed",
    error?: string | LaunchError,
    epoch = this.epoch,
  ): void {
    if (epoch !== this.epoch || !this.busy) return;
    this.busy = false;
    this.endedSeq = this.turnSeq;
    this.reportTurn({
      type: "turn",
      state,
      ...(error !== undefined && { error: errorText(error) }),
      ...(state === "failed" && failureFields(error, "other")),
    });
    this.onTurnEnded();
    this.observationChanged();
    this.currentTurn = undefined;
    for (const w of this.idleWaiters.splice(0)) w();
    const next = this.queue.shift();
    if (next === undefined) return;
    // its send already returned: a failure to begin it is its failed turn
    const dispatchEpoch = this.epoch;
    void this.runTurn(next.text, next.turn).catch((e: unknown) => {
      if (this.epoch !== dispatchEpoch) return;
      this.busy = true;
      this.endTurn("failed", e instanceof LaunchError ? e : errorText(e));
    });
  }

  /** Retires the process when its input channel cannot confirm reply delivery. */
  protected retireBrokenChannel(epoch: number): void {
    const proc = this.proc;
    this.processExited(epoch, "Could not confirm reply delivery on the agent input channel.");
    if (proc !== undefined) void killTree(proc).catch(() => undefined);
  }

  /** Closes a request and retires the process when its input channel cannot accept a reply. */
  protected handleBrokenChannel(requestId: string, epoch: number): void {
    this.emit({ type: "request_closed", requestId, reason: "cancelled" }, epoch);
    this.retireBrokenChannel(epoch);
  }

  /** The agent process ended (crash, kill, or its own exit). */
  protected processExited(epoch: number, why: string | LaunchError): void {
    if (epoch !== this.epoch) return;
    this.proc = undefined;
    const failed = this.busy;
    this.onProcessGone();
    this.queue.length = 0;
    const failure = why instanceof LaunchError ? why : vendorFailure(why, "process_exited");
    this.endTurn(
      "failed",
      new LaunchError(
        `${AGENT_LABELS[this.kind]} stopped: ${lastLine(failure.message)}`,
        failure.failureCode,
        failure.diagnostic,
      ),
      epoch,
    );
    this.opts?.launch?.exited(failed ? "failed" : "exited");
  }

  async start(opts: DriverStartOptions): Promise<void> {
    this.opts = {
      ...(opts.launch && { launch: opts.launch }),
      initiator: opts.initiator,
      conversationId: opts.conversationId,
      cwd: opts.cwd,
      ...(opts.model !== undefined && { model: opts.model }),
      ...(opts.effort !== undefined && { effort: opts.effort }),
      mode: localAgentModePolicy(this.kind, opts.initiator, opts.mode).mode,
    };
    await this.runTurn(
      opts.text,
      {
        messageId: opts.messageId,
        ...(opts.checkTurn && { checkTurn: opts.checkTurn }),
      },
      true,
    );
  }

  async resume(sessionId: string, opts: DriverSessionOptions): Promise<boolean> {
    this.resumeProof = undefined;
    this.opts = {
      ...opts,
      mode: localAgentModePolicy(this.kind, opts.initiator, opts.mode).mode,
    };
    this.sessionId = sessionId;
    try {
      return await this.reattach();
    } catch (error) {
      await this.stop();
      if (error instanceof LaunchError || error instanceof MissingLaunchHelper) throw error;
      return false;
    }
  }

  async send(text: string, interrupt: boolean, turn?: DriverTurn): Promise<void> {
    if (this.opts === undefined) throw new Error("This conversation has not started.");
    if (!this.busy) {
      await this.runTurn(text, turn);
      return;
    }
    if (!interrupt) {
      this.queue.push({ text, turn });
      return;
    }
    this.queue.unshift({ text, turn });
    const epoch = this.epoch;
    await this.cancelTurn().catch(() => undefined);
    const idle = await this.waitIdle(this.ms(INTERRUPT_WAIT_MS));
    if (epoch !== this.epoch) throw Error("The agent process stopped during interruption.");
    if (idle || !this.busy) return;
    // An interrupted process cannot transfer its admission to another process.
    this.queue.length = 0;
    const proc = this.proc;
    this.epoch += 1;
    this.proc = undefined;
    this.onProcessGone();
    try {
      if (proc !== undefined) await killTree(proc);
    } finally {
      // The person superseded the active turn. Queued messages lost their process.
      this.endTurn("ended");
      this.opts?.launch?.exited("interrupted");
    }
    throw Error("The agent process stopped. Please resend the message.");
  }

  async stop(): Promise<void> {
    this.epoch += 1;
    this.queue.length = 0;
    this.busy = false;
    for (const w of this.idleWaiters.splice(0)) w();
    const proc = this.proc;
    this.proc = undefined;
    this.onProcessGone();
    if (proc !== undefined) await killTree(proc);
  }

  private waitIdle(ms: number): Promise<boolean> {
    if (!this.busy) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.idleWaiters.push(done);
    });
  }

  private currentTurn: DriverTurn | undefined;
  private launched = false;
  protected admittedMode() {
    const opts = this.opts;
    if (!opts?.launch || !opts.mode) throw new LaunchError("Missing admitted mapping.");
    return opts.launch.mapping(this.kind, opts.mode);
  }
  private warned = false;
  protected async checkDedicatedVersion(file: string) {
    const kind = this.kind;
    if ((kind !== "claude" && kind !== "codex") || !this.opts)
      throw new LaunchError("Invalid dedicated driver.");
    const epoch = this.epoch;
    const original = this.snapshot(file);
    const probe = dedicatedProbe(kind);
    let exact: string | undefined;
    const version = await probeVersion(
      {
        ...probe,
        version(output) {
          if (kind === "codex") exact = /^codex-cli ([0-9A-Za-z.-]+)$/.exec(output.trim())?.[1];
          return probe.version(output);
        },
      },
      original.file,
      {
        ...this.ctx,
        home: this.ctx.home ?? this.ctx.env.HOME ?? this.opts.cwd,
      },
      "launch",
    );
    if (this.epoch !== epoch)
      throw new LaunchError("The session stopped during the version check.");
    if (version && olderThan(version, MIN_VERSIONS[kind]))
      throw new LaunchError(
        `${AGENT_LABELS[kind]} requires version ${MIN_VERSIONS[kind]} or later.`,
        "outdated",
      );
    const testedUpTo = dedicatedTestedUpTo(kind);
    const warning = versionWarning({ label: AGENT_LABELS[kind], testedUpTo }, version);
    const checked = { ...original, codexVersion: version === exact ? exact : undefined };
    if (!warning) return checked;
    if (this.opts?.initiator !== "person")
      throw new LaunchError(`${warning} Agents cannot start it.`);
    if (this.warned) return checked;
    this.warned = true;
    const code = versionNotice(testedUpTo, version);
    if (code) this.notice(code);
    return checked;
  }
  protected claimLaunch(original: Executable) {
    if (this.launched || !this.opts?.launch) throw Error("A fresh tree admission is required.");
    this.opts.launch.claim();
    if (!unchanged(original))
      throw new LaunchError("The binary changed before launch.", "identity_mismatch");
    this.launchOptions = this.opts;
    this.runningBinary = original;
    this.launched = true;
  }
  protected recordLaunch(proc: ChildProcessWithoutNullStreams) {
    this.proc = proc;
    try {
      this.opts?.launch?.record(proc);
    } catch (e) {
      void killTree(proc).catch(() => undefined);
      throw e;
    }
    try {
      if (this.opts?.launch?.observationChanged) {
        const epoch = this.epoch;
        const lost = () => {
          if (this.proc === proc && this.epoch === epoch) this.observationChanged();
        };
        proc.stdin.once("finish", lost);
        proc.stdin.once("close", lost);
        proc.stdout.once("end", lost);
        proc.stdout.once("close", lost);
      }
    } catch {
      // Optional stream hints cannot affect process admission.
    }
  }
  protected checkDelivery() {
    this.currentTurn?.checkTurn?.();
    this.checkRunningBinary();
  }
  private async runTurn(
    text: string,
    turn: DriverTurn | undefined,
    starting = false,
  ): Promise<void> {
    const prior = this.evidence;
    this.evidence = undefined;
    if (prior) this.observationChanged();
    this.resumeProof = undefined;
    const seq = ++this.turnSeq;
    this.busy = true;
    try {
      this.currentTurn = turn;
      turn?.checkTurn?.();
      await this.beginTurn(text, starting && seq === 1 ? turn?.messageId : undefined);
    } catch (e) {
      // the turn already reported its end (its process died meanwhile): one event is enough
      if (this.endedSeq >= seq) return;
      this.busy = false;
      if (e instanceof RpcError || e instanceof ProcessExited)
        throw vendorFailure(e.message, e instanceof ProcessExited ? "process_exited" : "other");
      throw e;
    }
  }

  /** Throws when `stop` came while a process was starting (the new process is ended). */
  protected async keepIfCurrent(
    epoch: number,
    proc: ChildProcessWithoutNullStreams,
  ): Promise<void> {
    if (epoch === this.epoch) return;
    await killTree(proc);
    throw new Error(`${AGENT_LABELS[this.kind]} was stopped while it started.`);
  }

  abstract answer(
    requestId: string,
    optionId: string,
    verify?: AnswerVerification,
  ): Promise<boolean>;

  /** Starts the agent process when there is none, then sends `text` as a new turn. */
  protected abstract beginTurn(text: string, initialMessageId?: string): Promise<void>;
  /** Asks the agent to cancel the running turn (its end comes as the turn's event). */
  protected abstract cancelTurn(): Promise<void>;
  /** Picks the stored session up (`this.sessionId`); false when the agent does not know it. */
  protected abstract reattach(): Promise<boolean>;
  /** Forgets what belonged to the process (open requests, partial messages). */
  protected abstract onProcessGone(): void;
  /** Forgets what belonged to the turn that just ended. */
  protected onTurnEnded(): void {}
}

/** Defaults need no inventory. A choice must still be offered by the admitted CLI. */
export function checkChoices(
  { model, effort }: Pick<DriverSessionOptions, "model" | "effort">,
  offered: { models: { id: string; efforts?: string[] }[]; efforts: string[] },
) {
  if (
    (model !== undefined && !offered.models.some((m) => m.id === model)) ||
    (effort !== undefined && !effortsFor(offered, model).includes(effort))
  ) {
    throw new LaunchError(
      "Could not confirm the selected model or effort. Rescan the device and choose again.",
      "invalid_config",
    );
  }
}
