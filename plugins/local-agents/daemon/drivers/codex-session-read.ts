import type { CodexReadScope, OwnerReadFence } from "../protocol.js";
import type { ReadSnapshot } from "../session-read-pipe.js";
import { type CodexGoalSource, readCodexGoal } from "./codex-goal.js";

type Hint = { revision: string; connection: string; deadline: number; valid: () => boolean };

// Never cache the goal. A hint is only a candidate; the kernel must also
// match its committed owner proof, revision, connection and original expiry.
export class CodexSessionReads {
  private generation = Symbol();
  private hint: Hint | undefined;
  invalidate() {
    this.generation = Symbol();
    this.hint = undefined;
  }
  catalog(scope: CodexReadScope, source: CodexGoalSource): ReadSnapshot | undefined {
    const generation = this.generation;
    const hint = this.hint;
    const current = () => generation === this.generation && source.current();
    if (!current()) return;
    if (
      !hint ||
      hint.connection !== scope.readConnectionId ||
      !hint.valid() ||
      performance.now() >= hint.deadline
    )
      return { revision: null, observation: { state: "unknown" }, current };
    return {
      revision: hint.revision,
      observation: { state: "reported", source: "codex", controls: ["goal.read"] },
      current: () =>
        current() && this.hint === hint && hint.valid() && performance.now() < hint.deadline,
    };
  }
  async read(scope: CodexReadScope, source: CodexGoalSource, fence: OwnerReadFence) {
    if (!source.current() || !fence.current() || fence.signal.aborted) return;
    this.invalidate();
    const generation = this.generation;
    const deadline = performance.now() + fence.remaining();
    const current = () => generation === this.generation && source.current() && fence.current();
    const proof = await readCodexGoal({ ...source, current }, fence.signal, fence.remaining);
    if (!proof?.current() || performance.now() >= deadline) return;
    if (proof.revision)
      this.hint = {
        revision: proof.revision,
        connection: scope.readConnectionId,
        deadline,
        valid: source.current,
      };
    return proof;
  }
}
