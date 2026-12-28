// A supervised fixture. No CLI discovery, real agent or production service entry.
import { once } from "node:events";
import { readSync, realpathSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { localAgentModeDigest } from "@capybara-hq/plugin-sdk";
import { spawnAgent } from "../../daemon/drivers/process.js";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { startDaemon } from "../../daemon/main.js";
import { SessionManager } from "../../daemon/sessions.js";
import { rawRequest, reconnect } from "./helpers.js";

const [, , stateDir, placementId, treeId, scenario] = process.argv;
if (!stateDir || !placementId || !treeId || !scenario || !process.send)
  throw Error("missing fixture inputs");
const life = new Socket({ fd: 3, readable: true, writable: false });
const [go] = await once(life, "data");
if (go.toString() !== "G") throw Error("wrong launch");
const marker = Symbol.for("capybara.localObservationV1");
if (!scenario.startsWith("legacy")) {
  Object.defineProperty(globalThis, marker, { value: 4, writable: scenario === "mutable" });
}
let probes = 0;
let samples = 0;
const registry = new FakeRegistry();
registry.detect = async () => {
  probes++;
  return [];
};
registry.usage = async () => {
  probes++;
  return { windows: [] };
};
const socketPath = join(stateDir, "svc");
reconnect({ stateDir, socketPath });
if (scenario === "updates") {
  const watch = SessionManager.prototype.watchObservations;
  SessionManager.prototype.watchObservations = function (id, changed) {
    watch.call(this, id, changed, new Set(["claude"]));
  };
}
const daemon = await startDaemon({ registry, placementId, stateDir, socketPath, home: stateDir });
const sessions = daemon.sessions;
if (scenario === "enabled" || scenario === "disabled" || scenario === "updates") {
  const cwd = realpathSync(stateDir);
  const result = await rawRequest(
    socketPath,
    {
      op: "start",
      kind: "claude",
      conversationId: "c",
      cwd,
      text: "hold",
      messageId: "m",
    },
    {
      service: "local-agents.agents",
      placementId,
      treeId,
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      conversationId: "c",
      agent: "claude",
      initiator: "person",
      root: cwd,
      cwd,
      mode: "manual",
      modeDigest: localAgentModeDigest("claude", "manual"),
      action: { kind: "launch", messageId: "m" },
    },
  );
  const driver = registry.drivers[0];
  if (!result.ok || !driver) throw Error("failed to start fixture");
  Object.assign(driver, {
    observe: () => {
      samples++;
      return "running";
    },
  });
  if (scenario !== "disabled") {
    const observe = sessions.observe.bind(sessions);
    sessions.observe = (placement, ids) => observe(placement, ids, new Set(["claude"]));
  }
  if (scenario === "enabled") {
    // Ordinary probes and grouped fake tools must never inherit the supervisor's socket.
    for (const grouped of [false, true]) {
      const child = spawnAgent(
        process.execPath,
        [
          "-e",
          `
        if (Object.hasOwn(globalThis, Symbol.for("capybara.localObservationV1"))) process.exit(1);
        try { if (require('node:fs').fstatSync(4).isSocket()) process.exit(2); } catch {}
      `,
        ],
        { cwd, env: {} },
        grouped ? () => {} : undefined,
      );
      const [code] = await once(child, "close");
      if (code !== 0) throw Error(`unexpected descriptor in child: ${code}`);
    }
  }
}
process.send({ socketPath });
await once(life, "end");
await daemon.close();
if (scenario === "legacy" || scenario === "invalid" || scenario === "mutable") {
  const b = Buffer.alloc(1);
  if (readSync(4, b, 0, 1, null) !== 1 || b[0] !== 90) throw Error("ordinary fd was touched");
}
process.send({ samples, probes, drivers: registry.drivers.length });
await once(process, "message");
process.disconnect?.();
