import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnswerDecision } from "@capybara-hq/plugin-sdk";
import { driverMode } from "../../../daemon/drivers/modes.js";
import type { AgentKind, AnswerVerification, DriverEvent } from "../../../daemon/protocol.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "bin");

export interface FakeMachine {
  /** The fake home directory, PATH entry and state directory. */
  dir: string;
  /** The login environment: PATH holds only the fakes asked for and `node`. */
  env: Record<string, string>;
  /** How each fake CLI process was started. */
  starts(): { name: string; argv: string[]; cwd: string; capybaraEnv: string[] }[];
  remove(): void;
}

/**
 * A machine whose login PATH has only the given fake CLIs (and `node` for their shebang), so no
 * test can reach a real `claude`, `codex` or `agy`.
 */
export function fakeMachine(
  kinds: AgentKind[] = ["claude", "codex", "agy"],
  extraEnv: Record<string, string> = {},
): FakeMachine {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cla-bin-")));
  symlinkSync(process.execPath, join(dir, "node"));
  for (const k of kinds) symlinkSync(join(FIXTURES, `${k}.mjs`), join(dir, k));
  const env = { PATH: dir, HOME: dir, FAKE_STATE_DIR: dir, ...extraEnv };
  return {
    dir,
    env,
    starts() {
      const f = join(dir, "starts.jsonl");
      if (!existsSync(f)) return [];
      return readFileSync(f, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as { name: string; argv: string[]; cwd: string; capybaraEnv: string[] },
        );
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Collects what a driver reports. */
export class Recorder {
  readonly events: DriverEvent[] = [];
  private waiters: { pred: (e: DriverEvent) => boolean; done: (e: DriverEvent) => void }[] = [];

  readonly sink = (e: DriverEvent): void => {
    this.events.push(e);
    for (const w of [...this.waiters])
      if (w.pred(e)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.done(e);
      }
  };

  /** The first event from index `from` on (already seen or later) matching `pred`. */
  next<T extends DriverEvent>(pred: (e: DriverEvent) => e is T, from?: number): Promise<T>;
  next(pred: (e: DriverEvent) => boolean, from?: number): Promise<DriverEvent>;
  next(pred: (e: DriverEvent) => boolean, from = 0): Promise<DriverEvent> {
    const hit = this.events.slice(from).find(pred);
    if (hit !== undefined) return Promise.resolve(hit);
    return new Promise((done) => this.waiters.push({ pred, done }));
  }

  /** Resolves with the `n`th turn event (1-based). */
  turn(n: number): Promise<Extract<DriverEvent, { type: "turn" }>> {
    return new Promise((resolve) => {
      const check = () => {
        const turns = this.turns();
        if (turns.length >= n) {
          resolve(turns[n - 1] as Extract<DriverEvent, { type: "turn" }>);
          return true;
        }
        return false;
      };
      if (check()) return;
      this.waiters.push({
        pred: (e) => e.type === "turn" && this.turns().length >= n,
        done: () => check(),
      });
    });
  }

  turns(): Extract<DriverEvent, { type: "turn" }>[] {
    return this.events.filter(
      (e): e is Extract<DriverEvent, { type: "turn" }> => e.type === "turn",
    );
  }

  messages(): string[] {
    return this.events.flatMap((e) => (e.type === "message" ? [e.text] : []));
  }

  types(): string[] {
    return this.events.map((e) => e.type);
  }
}

export const isRequest = (e: DriverEvent): e is Extract<DriverEvent, { type: "request" }> =>
  e.type === "request";

/** Builds a valid verification binding for a positive answer in driver unit tests. */
export function allowProof(
  req: Extract<DriverEvent, { type: "request" }>,
  optionId: string,
): AnswerVerification {
  const decision: AnswerDecision = req.options.find((o) => o.id === optionId)?.decision ?? "allow";
  const digest = req.review?.complete ? req.review.digest : undefined;
  return {
    decision,
    ...(digest !== undefined && { digest }),
    expiresAt: Date.now() + 60_000,
  };
}

/** True while a process with this pid exists. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls `cond` every 20 ms until it holds (the test's own timeout bounds it). */
export async function until(cond: () => boolean): Promise<void> {
  while (!cond()) await new Promise((r) => setTimeout(r, 20));
}

/** Driver protocol tests supply one launch. Daemon tests exercise the real admission checks. */
export const testLaunch = { mapping: driverMode, claim() {}, record() {}, exited() {} };
