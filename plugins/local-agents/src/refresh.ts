// The background probes of a device's daemon, shared by the conversation target and the plugin
// page: a passive read asks for the detect or usage probes that are due (each claimed across
// replicas, never waited for); the daemon's answer comes back as a device event (mirror.ts).

import type {
  DeviceAccessCtx,
  DevicePersonHandle,
  DeviceServiceSpec,
  Logger,
  PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import type { AgentKind, AgentRequest } from "../daemon/protocol.js";
import { daemonRequest, refusalOf, SHORT_TIMEOUT_MS } from "./device-link.js";
import type { Blocked, DeviceState, Owner, Store, UsageRow } from "./store.js";

/** A usage report older than this is refreshed in the background by a passive read. */
export const USAGE_REFRESH_MS = 10 * 60_000;
/** How long one asked-for detect may run before another replica or call asks again. */
const DETECT_CLAIM_GUARD_MS = 30_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
const USAGE_CLAIM_GUARD_MS = 60_000;

export interface RefreshDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "ensureHostService" | "hostRequest">;
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now: () => Date;
}

export interface RefreshResult {
  /** Why the service cannot be reached, as now known (null while it can be). */
  blocked: Blocked | null;
  /** A probe was asked of the daemon: its answer arrives later as a device event. */
  asked: boolean;
}

export function createRefresher(deps: RefreshDeps) {
  const { store, deviceAccess, log, now } = deps;
  const request = daemonRequest(deviceAccess);

  /**
   * Asks the device's daemon for the probes that are due (each claimed across replicas), after
   * making sure its service runs. `kinds` are the agents whose usage is kept up to date.
   */
  async function refreshIfDue(
    a: { orgId: string; accountId: string; person: DevicePersonHandle },
    device: PersonalDeviceView,
    state: DeviceState | undefined,
    kinds: AgentKind[],
    usage: UsageRow[],
  ): Promise<RefreshResult> {
    const owner: Owner = { orgId: a.orgId, accountId: a.accountId };
    const blocked = state?.blocked ?? null;
    if (!device.online) return { blocked, asked: false };
    const at = now().getTime();
    const detectDue =
      state?.detectExpiresAt == null || state.detectExpiresAt.getTime() <= at || blocked !== null;
    const usageDue = kinds.filter((k) => {
      const u = usage.find((r) => r.deviceId === device.deviceId && r.kind === k);
      return u === undefined || at - u.fetchedAt.getTime() > USAGE_REFRESH_MS;
    });
    const asks: AgentRequest[] = [];
    if (
      detectDue &&
      (await store.claimRefresh(owner, device.deviceId, "detect", DETECT_CLAIM_GUARD_MS))
    )
      asks.push({ op: "detect", background: true });
    for (const kind of usageDue)
      if (await store.claimRefresh(owner, device.deviceId, `usage-${kind}`, USAGE_CLAIM_GUARD_MS))
        asks.push({ op: "usage", kind, background: true });
    if (asks.length === 0) return { blocked, asked: false };

    const scope = { person: a.person, deviceId: device.deviceId };
    try {
      await deviceAccess.ensureHostService(scope, await deps.spec());
    } catch (e) {
      const refused = refusalOf(e);
      if (refused === null) {
        log.warn("local-agents: the device's service did not start", {
          orgId: a.orgId,
          deviceId: device.deviceId,
          err: e instanceof Error ? e.message : String(e),
        });
        return { blocked, asked: false };
      }
      if (blocked?.code !== refused.code || blocked.message !== refused.message)
        await store.saveBlocked(owner, device.deviceId, refused);
      return { blocked: refused, asked: false };
    }
    if (blocked !== null) await store.saveBlocked(owner, device.deviceId, null);
    await Promise.all(
      asks.map((ask) =>
        request(scope, ask, SHORT_TIMEOUT_MS).then(
          (r) => {
            if (!r.ok)
              log.warn("local-agents: a background probe was refused", {
                orgId: a.orgId,
                deviceId: device.deviceId,
                error: r.error,
              });
          },
          (e: unknown) =>
            log.warn("local-agents: a background probe was not asked", {
              orgId: a.orgId,
              deviceId: device.deviceId,
              err: e instanceof Error ? e.message : String(e),
            }),
        ),
      ),
    );
    return { blocked: null, asked: true };
  }

  return { refreshIfDue };
}
