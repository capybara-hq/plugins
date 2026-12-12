import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { connect } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  encodeServiceMessage,
  encodeServiceVerifyFrame,
  parseServiceFrameFromMachine,
  ServiceMessageDecoder,
  type ServiceVerifyResult,
  type SignedApproval,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import type { AgentRequest } from "./protocol.js";

type Valid = Extract<ServiceVerifyResult, { valid: true }>;
export const NEED_SIGNATURE = "This mode needs your signature";

// A dedicated connection keeps event delivery independent of a stalled verifier.
// Never use the request body's claims, even if the machine accepts the envelope.
async function verify(
  path: string | undefined,
  approval: SignedApproval,
): Promise<Valid | undefined> {
  if (!path) return;
  const id = randomUUID();
  const frame = encodeServiceVerifyFrame({ op: "verify", id, approval });
  const digest = await statementDigestId(approval.statement);
  return new Promise((done) => {
    const socket = connect(path);
    const decoder = new ServiceMessageDecoder();
    const timeout = setTimeout(() => socket.destroy(), 5000);
    socket.once("connect", () => socket.write(frame));
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timeout);
      done(undefined);
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        const messages = decoder.push(chunk);
        if (!messages.length) return;
        const reply =
          messages.length === 1 && messages[0]
            ? parseServiceFrameFromMachine(encodeServiceMessage(messages[0]))
            : null;
        if (
          reply?.id === id &&
          reply.result.valid &&
          reply.result.digest === digest &&
          reply.result.service === "local-agents.agents" &&
          reply.result.expiresAt > Date.now()
        )
          done(reply.result);
      } catch {
        // Invalid framing is a refusal.
      }
      socket.destroy();
    });
  });
}

type SignedRequest = Extract<AgentRequest, { op: "start" | "answer" }>;
const includes = (values: unknown, value: string) =>
  Array.isArray(values) && values.every((x) => typeof x === "string") && values.includes(value);
function absolute(path: string, home: string) {
  const expanded = path.startsWith("~/") ? join(home, path.slice(2)) : path;
  return isAbsolute(expanded) && !path.split("/").includes("..") ? resolve(expanded) : undefined;
}

export async function authorize(path: string | undefined, req: SignedRequest, home: string) {
  for (const approval of req.approvals ?? []) {
    const result = await verify(path, approval);
    if (
      !result ||
      (result.conversationId !== req.conversationId &&
        !(
          result.kind === "delegation" &&
          req.op === "start" &&
          result.taskId &&
          result.taskId === req.taskId
        ))
    )
      continue;
    const scope = result.scope;
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
    if (req.op === "answer") {
      if (
        result.kind === "host-call" &&
        scope.requestId === req.requestId &&
        scope.optionId === req.optionId &&
        scope.conversationId === req.conversationId
      )
        return {};
      continue;
    }
    const initiator = req.initiator ?? "person";
    if (initiator === "agent" && result.kind !== "delegation") continue;
    if (
      !req.mode ||
      !includes(scope.modes, req.mode) ||
      !includes(scope.initiators, initiator) ||
      !Array.isArray(scope.roots)
    )
      continue;
    for (const root of scope.roots) {
      if (typeof root !== "string") continue;
      const base = absolute(root, home);
      const cwd =
        req.cwd === null
          ? /^~\/\.capybara\/workspace\/[a-zA-Z0-9_-]+$/.test(root)
            ? base
            : undefined
          : absolute(req.cwd, home);
      if (!base || !cwd) continue;
      const rel = relative(base, cwd);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      // Refuse links in either the signed root or the path below it.
      if ((await realpath(cwd).catch(() => null)) !== cwd || result.expiresAt <= Date.now())
        continue;
      return {
        cwd,
        signed: true,
        ...(result.kind === "delegation" && { delegatedUntil: result.expiresAt }),
      };
    }
  }
  throw Error(req.op === "answer" ? "This answer needs your signature" : NEED_SIGNATURE);
}
