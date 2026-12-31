// Synthetic supervised launch. No real CLI or production device access.
import { once } from "node:events";
import { readSync, realpathSync } from "node:fs";
import { Socket } from "node:net";
import { localAgentModeDigest } from "@capybara-hq/plugin-sdk";
import { spawnAgent } from "../../daemon/drivers/process.js";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { readLaunch } from "../../daemon/session-read-channel.js";
import { rawRequest, startTestDaemon, turnEnded } from "./helpers.js";

const [, , dir, placementId, treeId, mode, revision] = process.argv;
if (!dir || !placementId || !treeId || !mode || !revision || !process.send)
  throw Error("missing inputs");
const life = new Socket({ fd: 3, readable: true, writable: false });
await once(life, "data");
const marker = Symbol.for("capybara.localSessionReadV1");
if (mode === "getter")
  Object.defineProperty(globalThis, marker, {
    get() {
      throw Error("marker getter");
    },
  });
else if (mode !== "legacy")
  Object.defineProperty(globalThis, marker, {
    value: mode === "wrong" ? 4 : 5,
    writable: mode === "mutable",
    enumerable: mode === "enumerable",
    configurable: mode === "configurable",
  });
const registry = new FakeRegistry();
const cwd = realpathSync(dir);
const d = await startTestDaemon({ stateDir: cwd, placementId, registry });
const identity = {
  placementId,
  treeId,
  orgId: "org",
  accountId: "owner",
  deviceId: "device",
  conversationId: "chat",
  agent: "claude",
  mode: "manual",
  modeDigest: localAgentModeDigest("claude", "manual"),
  cwd,
  root: cwd,
};
let samples = 0;
const active = mode === "enabled" || mode === "malformed";
if (active) {
  const result = await rawRequest(
    d.socketPath,
    { op: "start", kind: "claude", conversationId: "chat", cwd, text: "hello", messageId: "m" },
    {
      ...identity,
      service: "local-agents.agents",
      initiator: "person",
      action: { kind: "launch", messageId: "m" },
    },
  );
  const driver = registry.drivers[0];
  if (!result.ok || !driver) throw Error("fixture failed");
  await d.events.next(turnEnded("chat"));
  Object.assign(driver, {
    observe: () => "idle",
    idleCommands: () => {
      samples++;
      return {
        revision,
        current: () => true,
        observation: { state: "reported", source: "claude", commands: [{ name: "help" }] },
      };
    },
  });
  if (readLaunch(placementId, d.daemon.sessions)) throw Error("second claim");
}
if (mode === "enabled") {
  for (const grouped of [false, true]) {
    const child = spawnAgent(
      process.execPath,
      [
        "-e",
        `
      if (Object.hasOwn(globalThis, Symbol.for("capybara.localSessionReadV1"))) process.exit(1);
      try { if (require("node:fs").fstatSync(5).isSocket()) process.exit(2); } catch {}
    `,
      ],
      { cwd, env: {} },
      grouped ? () => {} : undefined,
    );
    const [code] = await once(child, "close");
    if (code !== 0) throw Error("private descriptor inherited");
  }
}
process.send(identity);
if (mode === "malformed") {
  await once(process, "message");
  const before = d.events.bodies.length;
  const result = await rawRequest(
    d.socketPath,
    {
      op: "send",
      conversationId: "chat",
      messageId: "second",
      text: "hello again",
      interrupt: false,
    },
    {
      ...identity,
      service: "local-agents.agents",
      initiator: "person",
      action: { kind: "turn", messageId: "second" },
    },
  );
  if (!result.ok) throw Error("send rejected");
  await d.events.next((body) => d.events.bodies.indexOf(body) >= before && turnEnded("chat")(body));
  process.send("continued");
}
await once(life, "end");
await d.stop();
if (!active) {
  const b = Buffer.alloc(1);
  if (readSync(5, b, 0, 1, null) !== 1 || b[0] !== 90) throw Error("unrelated descriptor changed");
}
process.send({ samples, drivers: registry.drivers.length });
await once(process, "message");
process.disconnect?.();
