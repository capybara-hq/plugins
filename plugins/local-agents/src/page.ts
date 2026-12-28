// Local agents management. Queries read cached device events and may refresh quota.
// Actions configure tools or start a service on the caller's own device. The kernel
// supplies the org, account and person handle for every device request.

import type {
  DeviceAccessCtx,
  DeviceServiceSpec,
  ExtensionContext,
  JsonValue,
  Logger,
  UiActionResult,
  UiOrgActionArgs,
  UiOrgQueryArgs,
} from "@capybara-hq/plugin-sdk";
import { dispatchPageAction } from "./page-actions.js";
import {
  fixFor,
  NOT_STARTED,
  type PageContext,
  START_DENIED,
  START_DIALOG_MS,
  START_WAIT_MS,
  stepOfBlocked,
} from "./page-helpers.js";
import { PAGE, QUERY_DEVICES, QUERY_SETUP_STATUS, QUERY_USAGE } from "./page-types.js";
import { queryDevices, querySetupStatus, queryUsage } from "./page-views.js";
import { createRefresher } from "./refresh.js";
import type { Store } from "./store.js";

export { fixFor, NOT_STARTED, START_DENIED, START_DIALOG_MS, START_WAIT_MS, stepOfBlocked };

export interface PageDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "personalDevices" | "ensureHostService" | "hostRequest">;
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now?: () => Date;
  /** How long a query waits for background work (refresh.ts), shorter in tests. */
  backgroundWaitMs?: number;
  /** How long an action waits for a host service to start ({@link START_WAIT_MS}), shorter in tests. */
  startWaitMs?: number;
}

export function createPage(deps: PageDeps) {
  const now = deps.now ?? (() => new Date());
  const refresher = createRefresher({
    store: deps.store,
    deviceAccess: deps.deviceAccess,
    log: deps.log,
    now,
    ...(deps.backgroundWaitMs !== undefined && { waitMs: deps.backgroundWaitMs }),
  });
  const ctx: PageContext = {
    store: deps.store,
    deviceAccess: deps.deviceAccess,
    spec: deps.spec,
    log: deps.log,
    now,
    refresher,
    startWaitMs: deps.startWaitMs ?? START_WAIT_MS,
  };

  return {
    query(a: UiOrgQueryArgs): Promise<JsonValue> {
      switch (a.query) {
        case QUERY_SETUP_STATUS:
          return querySetupStatus(ctx, a);
        case QUERY_DEVICES:
          return queryDevices(ctx, a) as unknown as Promise<JsonValue>;
        case QUERY_USAGE:
          return queryUsage(ctx, a) as unknown as Promise<JsonValue>;
        default:
          throw new Error(`local-agents: unknown query ${a.query}`);
      }
    },

    action(a: UiOrgActionArgs): Promise<UiActionResult> {
      return dispatchPageAction(ctx, a);
    },
  };
}

/** Registers the page's `ctx.ui.query` and `ctx.ui.action` handlers (in `setup`). */
export function registerPage(
  ctx: ExtensionContext,
  store: Store,
  spec: () => Promise<DeviceServiceSpec>,
): void {
  const page = createPage({ store, deviceAccess: ctx.deviceAccess, spec, log: ctx.log });
  ctx.ui.query(PAGE, async (args) => {
    if (args.scope === "platform") throw new Error("local-agents: the page is org-scoped");
    return page.query(args);
  });
  ctx.ui.action(PAGE, async (args) => {
    if (args.scope === "platform") throw new Error("local-agents: the page is org-scoped");
    return page.action(args);
  });
}
