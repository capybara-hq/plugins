import { randomUUID } from "node:crypto";
import {
  type ExtensionContext,
  matchesProjectReachAck,
  type ProjectReachAuthority,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import { negotiateDeviceProjectReach } from "@capybara-hq/plugin-sdk/device-protocol";
import { OP_DEADLINE_MS, type ReachReply } from "./frames.js";
import { ownerFactsOf } from "./owner-report.js";
import type { Binding, DeviceLocalStore } from "./store.js";

export const FAILED_REACH_PROOF =
  "The device did not confirm the project reach ceiling. Upgrade the device program and recreate the instance.";

export function assertReachAvailable(binding: Binding | null): void {
  if (binding?.projectReachProof === "failed")
    throw new SandboxPermissionUnsupportedError(FAILED_REACH_PROOF);
}

/**
 * Only the first proof for a generation and ceiling needs a reservation. Once verified, each
 * call still checks its own reply and may fence the generation. The reservation expires at the
 * relay deadline, so a lost worker cannot hold it forever.
 */
export function createProjectReachGate(
  store: DeviceLocalStore,
  ctx: Pick<ExtensionContext, "log"> & Partial<Pick<ExtensionContext, "devices">>,
  now: () => number = Date.now,
) {
  return async function admit<T>(
    handle: { id: string; generation: string },
    requested: ProjectReachAuthority | undefined,
    send: (authority?: ProjectReachAuthority, reply?: ReachReply) => Promise<T>,
    deadlineMs = OP_DEADLINE_MS,
  ): Promise<T> {
    const { id, generation } = handle;
    if (!requested) {
      const binding = await store.binding(id);
      if (binding && binding.generation !== generation)
        throw new SandboxGoneError("The device's machine no longer holds this instance generation");
      assertReachAvailable(binding);
      return send();
    }
    if (requested.instanceGeneration !== generation)
      throw new SandboxScopeDeniedError(
        "Project reach belongs to another instance generation; refresh the device binding",
      );

    const admission = await store.change<
      { authority: ProjectReachAuthority; holder: string | null } | undefined
    >(id, ({ binding, connection }) => {
      if (
        binding?.generation !== generation ||
        binding.unattested ||
        binding.status !== "installed"
      )
        throw new SandboxGoneError("The device's machine no longer holds this instance generation");
      assertReachAvailable(binding);
      const owner = ownerFactsOf(connection?.ownerReport ?? null);
      const decision = negotiateDeviceProjectReach(
        {
          features: connection?.features ?? [],
          ownerCeiling: { projectReach: owner.state === "report" ? owner.projectReach : "machine" },
        },
        requested.ceiling,
        generation,
      );
      if (decision.kind === "unavailable")
        throw new SandboxPermissionUnsupportedError(decision.reason);
      if (decision.kind === "owner") return { result: undefined };

      const { authority } = decision;
      const previous = binding.projectReachChecks?.[authority.ceiling];
      if (previous === "verified") return { result: { authority, holder: null } };
      const startedAt = now();
      if (previous && previous.expiresAt > startedAt)
        throw new SandboxWorkUnsettledError(
          "The device is still confirming this project reach ceiling. Retry after the current operation.",
        );
      const holder = randomUUID();
      return {
        result: { authority, holder },
        binding: {
          ...binding,
          projectReachChecks: {
            ...binding.projectReachChecks,
            [authority.ceiling]: { holder, expiresAt: startedAt + Math.ceil(deadlineMs) },
          },
        },
      };
    });
    if (!admission) return send();
    const { authority, holder } = admission;
    const { ceiling } = authority;

    let proof: "verified" | "failed" | undefined;
    const reply: ReachReply = (echoed) => {
      proof = matchesProjectReachAck(authority, echoed) ? "verified" : "failed";
    };
    const settle = async () => {
      if (!holder && !proof) return;
      const changed = await store.change(id, ({ binding }) => {
        if (binding?.generation !== generation || binding.projectReachProof === "failed")
          return { result: false };

        const checks = { ...binding.projectReachChecks };
        if (proof === "failed")
          return {
            result: true,
            binding: { ...binding, projectReachProof: "failed" as const },
          };
        const current = checks[ceiling];
        if (holder && (typeof current !== "object" || current.holder !== holder))
          return { result: false };
        if (proof === "verified") {
          if (!holder && binding.verifiedProjectReach === ceiling) return { result: false };
          checks[ceiling] = "verified";
          return {
            result: binding.verifiedProjectReach !== ceiling,
            binding: { ...binding, projectReachChecks: checks, verifiedProjectReach: ceiling },
          };
        }
        delete checks[ceiling];
        return { result: false, binding: { ...binding, projectReachChecks: checks } };
      });
      if (changed && ctx.devices) {
        try {
          await ctx.devices.reportChanged(id);
        } catch (error) {
          ctx.log.warn("could not tell the kernel the device report changed", {
            deviceId: id,
            error,
          });
        }
      }
    };

    try {
      const result = await send(authority, reply);
      if (proof !== "verified") {
        proof = "failed";
        throw new SandboxOperationOutcomeUnknownError(FAILED_REACH_PROOF);
      }
      return result;
    } catch (error) {
      if (proof === "failed" && !(error instanceof SandboxOperationOutcomeUnknownError))
        throw new SandboxOperationOutcomeUnknownError(FAILED_REACH_PROOF, { cause: error });
      throw error;
    } finally {
      await settle();
    }
  };
}
