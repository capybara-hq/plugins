import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { acpStderr, readLines, tail } from "./streams.js";

/** An RPC rejected because the process closed without answering. */
export class ProcessExited extends Error {}

/** A JSON-RPC error a peer answered with. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

function isolatedGoalReply(m: Json) {
  if (Object.keys(m).some((k) => k !== "id" && k !== "result" && k !== "error")) return false;
  if ("result" in m) return m.error == null;
  const error = m.error as Json | undefined;
  return !!error && Number.isSafeInteger(error.code) && typeof error.message === "string";
}

/**
 * JSON-RPC over a child's stdio, one JSON object per line (Codex's app-server leaves out the
 * `jsonrpc` member, ACP requires it). Every request is bounded by a timeout.
 */
export class JsonRpcPeer {
  private nextId = 1;
  // Keep only numeric IDs for late optional replies. Bound memory even when
  // the server never responds. Exhaustion refuses further optional reads.
  private readonly goalReads = new Set<number>();
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private closedError: Error | undefined;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly handlers: {
      jsonrpc: boolean;
      acpStderr?: boolean;
      /** An incomplete or ambiguous stream can still serve chat but cannot prove a reply. */
      onLoss?: (reason?: "line_dropped") => void;
      onNotification: (method: string, params: Json) => void;
      onRequest: (id: number | string, method: string, params: Json, peer: JsonRpcPeer) => void;
      onClose: (reason: string) => void;
    },
  ) {
    const stderr = handlers.acpStderr ? acpStderr(child.stderr) : tail(child.stderr);
    readLines(
      child.stdout,
      (line) => this.onLine(line),
      undefined,
      () => handlers.onLoss?.("line_dropped"),
    );
    child.once("close", (code, signal) => {
      const why = stderr() || `exited (${signal ?? `code ${code}`})`;
      this.closedError = new ProcessExited(why);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(this.closedError);
      }
      this.pending.clear();
      this.handlers.onClose(why);
    });
  }

  private write(body: Json): boolean {
    if (
      this.closedError !== undefined ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    ) {
      return false;
    }
    try {
      this.child.stdin.write(
        `${JSON.stringify(this.handlers.jsonrpc ? { jsonrpc: "2.0", ...body } : body)}\n`,
      );
      return true;
    } catch {
      return false;
    }
  }

  request<T = Json>(
    method: string,
    params: unknown,
    timeoutMs: number,
    onResult?: (result: unknown) => void,
  ): Promise<T> {
    if (this.closedError !== undefined) return Promise.reject(this.closedError);
    const goalRead = !this.handlers.jsonrpc && method === "thread/goal/get";
    if (goalRead && this.goalReads.size >= 32)
      return Promise.reject(new Error("Goal read unavailable."));
    const id = this.nextId++;
    if (goalRead) this.goalReads.add(id);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      // Establish protocol boundaries before dispatching the next line of the same chunk.
      this.pending.set(id, {
        resolve: (value) => {
          try {
            onResult?.(value);
            resolve(value as T);
          } catch (error) {
            this.handlers.onLoss?.();
            reject(error);
          }
        },
        reject,
        timer,
      });
      if (!this.write({ id, method, ...(params !== undefined && { params }) })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(this.closedError ?? new ProcessExited("The agent input channel closed."));
      }
    });
  }

  notify(method: string, params?: unknown): boolean {
    return this.write({ method, ...(params !== undefined && { params }) });
  }

  respond(id: number | string, result: unknown): boolean {
    return this.write({ id, result });
  }

  respondError(id: number | string, code: number, message: string): boolean {
    return this.write({ id, error: { code, message } });
  }

  private handleGoalReply(id: number, m: Json) {
    const valid = isolatedGoalReply(m);
    if (!valid) this.handlers.onLoss?.();
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (!valid || m.error != null) p.reject(new Error("Goal read refused."));
    else p.resolve(m.result);
  }

  private rejectMixedEnvelope(m: Json): boolean {
    if (!("method" in m) || !("result" in m || "error" in m)) return false;
    if (typeof m.id === "number" && this.goalReads.delete(m.id)) this.handleGoalReply(m.id, m);
    else this.handlers.onLoss?.();
    return true;
  }

  private onLine(line: string): void {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      this.handlers.onLoss?.();
      return;
    }
    if (typeof m !== "object" || m === null) {
      this.handlers.onLoss?.();
      return;
    }
    if (this.rejectMixedEnvelope(m)) return;
    const params = (typeof m.params === "object" && m.params !== null ? m.params : {}) as Json;
    if (typeof m.method === "string") {
      if (!m.method.trim()) {
        this.handlers.onLoss?.();
        return;
      }
      if (m.id !== undefined && m.id !== null)
        this.handlers.onRequest(m.id as number | string, m.method, params, this);
      else this.handlers.onNotification(m.method, params);
      return;
    }
    if (typeof m.id !== "number") {
      this.handlers.onLoss?.();
      return;
    }
    const p = this.pending.get(m.id);
    if (this.goalReads.delete(m.id)) {
      this.handleGoalReply(m.id, m);
      return;
    }
    // Includes conflicting duplicate acknowledgments after the first one settled.
    if (p === undefined) {
      this.handlers.onLoss?.();
      return;
    }
    if ("method" in m || !("result" in m) || m.error != null) this.handlers.onLoss?.();
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error !== undefined && m.error !== null) {
      const err = m.error as { code?: number; message?: string; data?: unknown };
      p.reject(
        new RpcError(err.code ?? -1, err.message ?? "The agent refused the request.", err.data),
      );
    } else p.resolve(m.result);
  }
}
