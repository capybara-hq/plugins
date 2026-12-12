import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { isAbsolute, join, relative, sep } from "node:path";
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

type Valid = Pick<
  Extract<ServiceVerifyResult, { valid: true }>,
  "kind" | "expiresAt" | "conversationId" | "taskId" | "scope"
>;
export const NEED_SIGNATURE = "This mode needs your signature";

// A dedicated connection keeps event delivery independent of a stalled verifier.
// Never use the request body's claims, even if the machine accepts the envelope.
async function verify(
  path: string | undefined,
  approval: SignedApproval,
  recovering = false,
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
        if (reply?.id === id && reply.result.digest === digest) {
          const result = reply.result;
          if (
            result.valid &&
            result.service === "local-agents.agents" &&
            result.expiresAt > Date.now()
          )
            done(result);
          // The machine checks signature, service, expiry and revocation before replay.
          // Only the exact operation already in the local journal can recover its nonce.
          const s = approval.statement;
          if (
            recovering &&
            !result.valid &&
            result.reason === "replayed" &&
            s.kind === "host-call" &&
            s.service === "local-agents.agents" &&
            s.lifetime === "call" &&
            s.expiresAt > Date.now() &&
            s.conversationId &&
            s.scope
          ) {
            done({
              kind: "host-call",
              scope: s.scope,
              conversationId: s.conversationId,
              expiresAt: s.expiresAt,
            });
          }
        }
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
  const expanded = path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
  return isAbsolute(expanded) && !path.split("/").includes("..") ? expanded : undefined;
}

// One journal per conversation. Starts are serialized by SessionManager. Keep only
// hashes on disk, never the message or the signature of a single-use call.
export async function startIntent(dir: string, req: Extract<SignedRequest, { op: "start" }>) {
  const { approvals, ...body } = req;
  const digests = await Promise.all(
    (approvals ?? [])
      .filter((a) => a.statement.kind === "host-call")
      .map((a) => statementDigestId(a.statement)),
  );
  if (!digests.length) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "start.intent");
  const intent = JSON.stringify({
    digests,
    request: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  });
  let recovering = false;
  try {
    await writeFile(file, intent, { flag: "wx", mode: 0o600, flush: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    if ((await readFile(file, "utf8")) !== intent) throw Error(NEED_SIGNATURE);
    recovering = true;
  }
  return { recovering, clear: () => rm(file, { force: true }) };
}

export async function authorize(
  path: string | undefined,
  req: SignedRequest,
  home: string,
  recovering = false,
) {
  for (const approval of req.approvals ?? []) {
    const result = await verify(path, approval, recovering);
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
        ...(result.kind === "delegation" && {
          delegatedUntil: result.expiresAt,
          delegation: approval,
        }),
      };
    }
  }
  throw Error(req.op === "answer" ? "This answer needs your signature" : NEED_SIGNATURE);
}

export async function reverify(path: string | undefined, approval: SignedApproval) {
  const result = await verify(path, approval);
  if (result?.kind !== "delegation") throw Error(NEED_SIGNATURE);
}
