import {
  type ExtensionContext,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  matchesProjectReachAck,
  type ProjectReachAuthority,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import { negotiateDeviceProjectReach } from "@capybara-hq/plugin-sdk/device-protocol";
import type { ReachReply } from "./frames.js";
import { ownerFactsOf } from "./owner-report.js";
import type { Binding, DeviceLocalStore } from "./store.js";

export const FAILED_REACH_PROOF =
  "The device did not confirm the project reach ceiling. Upgrade the device program and recreate the instance.";

export function assertReachAvailable(binding: Binding | null): void {
  if (binding?.projectReachProof === "failed")
    throw new SandboxPermissionUnsupportedError(FAILED_REACH_PROOF);
  if (binding?.projectReachProof === "pending")
    throw new SandboxWorkUnsettledError(
      "The device is still confirming the project reach ceiling. If this persists, recreate the instance.",
    );
}

/**
 * Reserves the current generation before sending negotiated work. No replica can admit another
 * operation while proof is pending. A lost worker leaves the reservation closed, and only a new
 * binding replaces failed proof. No transaction is held during the device round trip.
 */
export function createProjectReachGate(
  store: DeviceLocalStore,
  ctx: Pick<ExtensionContext, "log"> & Partial<Pick<ExtensionContext, "devices">>,
) {
  return async function admit<T>(
    handle: { id: string; generation: string },
    requested: ProjectReachAuthority | undefined,
    send: (authority?: ProjectReachAuthority, reply?: ReachReply) => Promise<T>,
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
    const authority = await store.change(id, ({ binding, connection }) => {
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
      return {
        result: decision.authority,
        binding: { ...binding, projectReachProof: "pending" },
      };
    });
    if (!authority) return send();

    let verified = false;
    let refused = false;
    const reply: ReachReply = (echoed) => {
      refused = echoed === null;
      verified = echoed !== null && matchesProjectReachAck(authority, echoed);
      if (!refused && !verified) throw new SandboxOperationOutcomeUnknownError(FAILED_REACH_PROOF);
    };

    const settle = async (failure: boolean) => {
      const changed = await store.change(id, ({ binding }) => {
        if (binding?.generation !== generation || binding.projectReachProof !== "pending")
          return { result: false };
        const { projectReachProof: _pending, ...kept } = binding;
        return {
          result: failure || (verified && binding.verifiedProjectReach !== authority.ceiling),
          binding: {
            ...kept,
            ...(failure && { projectReachProof: "failed" as const }),
            ...(verified && { verifiedProjectReach: authority.ceiling }),
          },
        };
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

    let result: T;
    try {
      result = await send(authority, reply);
    } catch (error) {
      const failure =
        !verified && !refused && !isDeviceRequestNotSent(error) && !isDeviceOfflineError(error);
      await settle(failure);
      if (failure)
        throw new SandboxOperationOutcomeUnknownError(FAILED_REACH_PROOF, { cause: error });
      throw error;
    }
    await settle(!verified);
    if (!verified) throw new SandboxOperationOutcomeUnknownError(FAILED_REACH_PROOF);
    return result;
  };
}
