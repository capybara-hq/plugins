// A scripted agent for the daemon's own tests, behind the same `Driver` interface as the real
// drivers (daemon/drivers). What a turn does follows the message text:
//   `hold ...`     the turn waits until `release()` of the registry
//   `long:<n> ...` the assistant message is `<n>` characters
//   `output:<n>`   a tool activity whose detail is `<n>` characters
//   `ask ...`      a permission request; the turn ends when it is answered (`ask-slow-end`:
//                  and only after `release()`)
//   `fail ...`     the turn fails
//   `stream:<n>:<ms>` `<n>` partial texts, one every `<ms>` ms, then the whole message
// Any other text is answered with `echo: <text>`.

import { externalReviewDigest } from "@capybara-hq/plugin-sdk";
import type {
  AgentDetection,
  AgentKind,
  AgentRegistry,
  AnswerVerification,
  Driver,
  DriverSessionOptions,
  DriverSink,
  DriverStartOptions,
  DriverTurn,
  UsageReport,
} from "./protocol.js";

export const FAKE_MODELS = [
  { id: "fake-fast", label: "Fake fast" },
  { id: "fake-deep", label: "Fake deep" },
];

export function fakeDetection(kind: AgentKind): AgentDetection {
  return {
    kind,
    installed: true,
    checkedAt: new Date().toISOString(),
    version: "0.0.0-fake",
    minVersion: "0.0",
    outdated: false,
    loggedIn: true,
    models: FAKE_MODELS,
    efforts: ["low", "high"],
    modes: [{ id: kind === "claude" ? "manual" : "default", label: "Default" }],
  };
}

export class FakeRegistry implements AgentRegistry {
  /** Drivers made, in order (tests inspect what they were asked to do). */
  readonly drivers: FakeDriver[] = [];
  /** The next `start` of a driver throws (once). */
  failNextStart = false;
  /** Every `start` waits for this before it begins (a slow agent start). */
  startGate: Promise<void> | undefined;
  private gate: { promise: Promise<void>; open: () => void };

  constructor(private readonly opts: { resumable?: boolean } = {}) {
    this.gate = newGate();
  }

  /** Lets every turn waiting on `hold` go on. */
  release(): void {
    this.gate.open();
    this.gate = newGate();
  }

  waitForRelease(): Promise<void> {
    return this.gate.promise;
  }

  get resumable(): boolean {
    return this.opts.resumable ?? true;
  }

  async detect(): Promise<AgentDetection[]> {
    return (["claude", "codex", "agy"] as const).map(fakeDetection);
  }

  async usage(kind: AgentKind): Promise<UsageReport> {
    void kind;
    return {
      windows: [
        { id: "5h", label: "5-hour limit", usedPercent: 12, resetsAt: "2026-12-04T15:00:00.000Z" },
        {
          id: "weekly",
          label: "Weekly limit",
          usedPercent: 40,
          resetsAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      plan: "fake",
    };
  }

  create(kind: AgentKind, sink: DriverSink): Driver {
    const d = new FakeDriver(kind, sink, this);
    this.drivers.push(d);
    return d;
  }
}

function newGate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

export class FakeDriver implements Driver {
  readonly sent: string[] = [];
  cwd: string | undefined;
  sessionId: string | undefined;
  private turn = 0;
  private pendingAnswer: ((optionId: string) => void) | undefined;

  constructor(
    readonly kind: AgentKind,
    private readonly sink: DriverSink,
    private readonly registry: FakeRegistry,
  ) {}

  async start(opts: DriverStartOptions): Promise<void> {
    if (this.registry.startGate !== undefined) await this.registry.startGate;
    if (this.registry.failNextStart) {
      this.registry.failNextStart = false;
      throw new Error("The fake agent could not start.");
    }
    opts.checkTurn?.();
    this.cwd = opts.cwd;
    this.sessionId = `fake-${opts.conversationId}`;
    this.sink({ type: "session", sessionId: this.sessionId });
    void this.runTurn(opts.text, opts.messageId);
  }

  async send(text: string, interrupt: boolean, turn?: DriverTurn): Promise<void> {
    turn?.checkTurn?.();
    if (interrupt) {
      const pending = this.pendingAnswer;
      this.pendingAnswer = undefined;
      pending?.("interrupted");
    }
    void this.runTurn(text, turn?.messageId);
  }

  async answer(
    requestId: string,
    optionId: string,
    _verify?: AnswerVerification,
  ): Promise<boolean> {
    void requestId;
    const pending = this.pendingAnswer;
    if (pending === undefined) return false;
    this.pendingAnswer = undefined;
    pending(optionId);
    return true;
  }

  async stop(): Promise<void> {
    const pending = this.pendingAnswer;
    this.pendingAnswer = undefined;
    pending?.("stopped");
  }

  async resume(sessionId: string, opts: DriverSessionOptions): Promise<boolean> {
    if (!this.registry.resumable) return false;
    this.sessionId = sessionId;
    opts.checkTurn?.();
    this.cwd = opts.cwd;
    return true;
  }

  private async runTurn(text: string, turnId: string | undefined): Promise<void> {
    const n = ++this.turn;
    this.sent.push(text);
    const id = `${this.sessionId ?? "fake"}-t${n}`;
    // events of one turn follow one another across ticks, as a real agent's do
    await Promise.resolve();
    if (text.startsWith("hold")) await this.registry.waitForRelease();
    const long = /^long:(\d+)/.exec(text);
    const output = /^output:(\d+)/.exec(text);
    if (output) {
      this.sink({
        type: "activity",
        activityId: `${id}-a`,
        title: "Run command",
        detail: "x".repeat(Number(output[1])),
        status: "done",
      });
    } else {
      this.sink({
        type: "activity",
        activityId: `${id}-a`,
        title: "Think",
        status: "running",
      });
      this.sink({
        type: "activity",
        activityId: `${id}-a`,
        title: "Think",
        status: "done",
      });
    }
    if (text.startsWith("ask")) {
      const choice = new Promise<string>((r) => {
        this.pendingAnswer = r;
      });
      const reviewText = `Tool: fake\nCommand: ${text}\nExecution cwd: ${this.cwd ?? "/fake"}\nOptions:\n- allow [once]: Allow fake action once\n- deny [deny]: Deny fake action`;
      this.sink(
        {
          type: "request",
          purpose: "approval",
          requestId: `${id}-r`,
          title: "Allow this command?",
          options: [
            { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
            { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
          ],
          review: {
            complete: true,
            text: reviewText,
            reason: null,
            digest: externalReviewDigest(reviewText),
            missing: [],
            scopes: { allow: "once" },
          },
        },
        turnId,
      );
      const picked = await choice;
      this.pendingAnswer = undefined;
      // `ask-slow-end`: the turn's end waits for `release()` (an interrupted turn ending late)
      if (text.startsWith("ask-slow-end")) await this.registry.waitForRelease();
      this.sink({
        type: "message",
        messageId: `${id}-m`,
        text: `answered: ${picked}`,
      });
    } else if (/^stream:\d+:\d+/.test(text)) {
      const [, n, every] = /^stream:(\d+):(\d+)/.exec(text) as RegExpExecArray;
      let so = "";
      for (let i = 0; i < Number(n); i++) {
        so += `c${i} `;
        this.sink({ type: "delta", messageId: `${id}-m`, text: so });
        await new Promise((r) => setTimeout(r, Number(every)));
      }
      this.sink({ type: "message", messageId: `${id}-m`, text: so });
    } else if (text.startsWith("fail")) {
      this.sink({ type: "turn", state: "failed", error: "The fake agent failed." }, turnId);
      return;
    } else {
      this.sink({
        type: "message",
        messageId: `${id}-m`,
        text: long ? "y".repeat(Number(long[1])) : `echo: ${text}`,
      });
    }
    this.sink({ type: "turn", state: "ended" }, turnId);
  }
}
