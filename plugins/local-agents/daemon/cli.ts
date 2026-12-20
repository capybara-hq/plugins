// The daemon's process entry (bundled as ui/service/daemon.mjs): the device runs
// `node <state>/daemon.mjs` with CAPYBARA_SERVICE_SOCKET, CAPYBARA_SERVICE_STATE and
// CAPYBARA_SERVICE_EVENT_SOCKET set.

import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
} from "@capybara-hq/plugin-sdk";
import { type Daemon, startDaemon } from "./main.js";

async function main(): Promise<void> {
  const socketPath = process.env[DEVICE_SERVICE_SOCKET_ENV];
  const stateDir = process.env[DEVICE_SERVICE_STATE_ENV];
  if (!socketPath || !stateDir) {
    process.stderr.write(
      `local-agents daemon: ${DEVICE_SERVICE_SOCKET_ENV} and ${DEVICE_SERVICE_STATE_ENV} must be set\n`,
    );
    process.exit(2);
  }

  let daemon: Daemon | undefined;
  let stopping = false;
  const stop = (why: string) => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`local-agents daemon: stopping (${why})\n`);
    (daemon?.close() ?? Promise.resolve()).finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  daemon = await startDaemon({
    socketPath,
    placementId: process.env[DEVICE_SERVICE_PLACEMENT_ENV],
    stateDir,
    eventSocketPath: process.env[DEVICE_SERVICE_EVENT_SOCKET_ENV],
  });
  if (process.env[DEVICE_SERVICE_EVENT_SOCKET_ENV]) daemon.detectInBackground();
  process.stderr.write(`local-agents daemon: listening on ${socketPath}\n`);
}

await main();
