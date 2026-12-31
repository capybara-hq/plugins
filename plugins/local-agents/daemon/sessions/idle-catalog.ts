import type { LocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import type { ReadSnapshot } from "../session-read-pipe.js";
import { sameTree } from "../trees.js";
import { stillAdmittedDirectory } from "../workspace.js";
import type { Live, SessionContext } from "./types.js";

export type ReadRequest = Extract<LocalSessionReadRequest, { kind: "read" }>;

function owns(live: Live, r: ReadRequest) {
  const a = live.binding;
  return (
    a.initiator === "person" &&
    a.taskId === undefined &&
    a.action.kind === "launch" &&
    a.service === "local-agents.agents" &&
    a.placementId === r.placementId &&
    a.treeId === r.treeId &&
    a.orgId === r.orgId &&
    a.accountId === r.accountId &&
    a.deviceId === r.deviceId &&
    a.conversationId === r.conversationId &&
    a.agent === r.agent &&
    a.mode === r.mode &&
    a.modeDigest === r.modeDigest &&
    a.root === r.root &&
    a.cwd === r.cwd
  );
}

function matches(live: Live, r: ReadRequest) {
  const m = live.meta;
  const last = m.handled.at(-1);
  return (
    m.conversationId === r.conversationId &&
    m.orgId === r.orgId &&
    m.accountId === r.accountId &&
    m.deviceId === r.deviceId &&
    m.kind === r.agent &&
    m.mode === r.mode &&
    (m.model ?? null) === r.model &&
    (m.effort ?? null) === r.effort &&
    (m.driverCwd === undefined || m.driverCwd === live.launchCwd) &&
    last &&
    typeof last !== "string" &&
    sameTree(last.work, live.binding)
  );
}

function idle(live: Live) {
  const m = live.meta;
  return (
    live.launched === true &&
    live.settled === true &&
    !live.revoked &&
    !live.stopping &&
    !live.endReason &&
    !live.processExited &&
    live.unconfirmedIdentities === 0 &&
    !live.requests.size &&
    !m.openRequests?.length &&
    !m.running &&
    !m.pendingTurns.length &&
    (m.outstanding ?? 0) === 0 &&
    live.activeTurnId === undefined &&
    live.driver.observe?.() === "idle"
  );
}

// Do not enter the work queue or load a session. Even an equal driver event
// replaces the chain and invalidates an outstanding observation.
export async function idleCatalog(
  ctx: SessionContext,
  r: ReadRequest,
  available: () => boolean,
): Promise<ReadSnapshot | undefined> {
  if (r.kind !== "read" || r.method !== "readLocalCommands" || r.turnId !== null) return;
  const live = ctx.live.get(r.conversationId);
  const sessionId = live?.meta.driverSessionId;
  if (!live || !sessionId || !live.driver.idleCommands) return;
  const { chain, driver, launchCwd: cwd, binding, meta } = live;
  const requested = meta.cwd;

  let valid = true;
  const current = () => {
    try {
      valid =
        valid &&
        available() &&
        ctx.live.get(r.conversationId) === live &&
        live.binding === binding &&
        live.driver === driver &&
        live.meta === meta &&
        meta.cwd === requested &&
        meta.driverSessionId === sessionId &&
        owns(live, r) &&
        !!matches(live, r) &&
        idle(live) &&
        !Array.from(ctx.live.values()).some(
          (other) => other !== live && sameTree(other.binding, binding),
        ) &&
        live.chain === chain;
    } catch {
      valid = false;
    }
    return valid;
  };
  // Keep a single optional filesystem probe outstanding even across a
  // disconnect. Aborting a request cannot cancel an already issued lstat.
  const directory = async (withinBudget: () => boolean = () => true) => {
    const allowed = () => withinBudget() && current();
    if (ctx.verifyingCatalog || !allowed()) return false;
    ctx.verifyingCatalog = true;
    try {
      return await stillAdmittedDirectory(binding, ctx.home, cwd, allowed);
    } finally {
      ctx.verifyingCatalog = false;
    }
  };
  try {
    if (!current() || !(await directory()) || !current()) return;
    const { agent, conversationId, mode, model, effort } = r;
    const proof = driver.idleCommands?.({
      sessionId,
      agent,
      conversationId,
      cwd,
      mode,
      model,
      effort,
      turnId: null,
    });
    if (!proof) return;
    const fresh = () => {
      try {
        valid = current() && proof.current() === true && current();
      } catch {
        valid = false;
      }
      return valid;
    };
    if (!fresh()) return;
    return {
      revision: proof.revision,
      observation: proof.observation,
      current: fresh,
      recheck: directory,
    };
  } catch {
    return;
  }
}
