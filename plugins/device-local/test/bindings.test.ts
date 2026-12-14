import { expect, it } from "vitest";
import { activate, nextGeneration, reserve, retire } from "../src/bindings.js";
import { consentOf, memoryStore, ROOTS } from "./fakes.js";

it("advances generations even under clock rollback", () => {
  expect(nextGeneration(null, 123)).toBe("123");
  expect(nextGeneration("123", 123)).toBe("124");
  expect(nextGeneration("9007199254740992", 10)).toBe("9007199254740993");
});
it("rejects late creates after a reconnect or replacement and stale destroys", async () => {
  const { store, connections } = memoryStore();
  const id = "dev";
  const c = {
    deviceId: id,
    orgId: "org",
    machineId: "m",
    machineEpoch: 1,
    connectionId: "a",
    consent: consentOf(),
    roots: ROOTS,
    sessionIsolation: false,
    features: [],
    home: null,
  };
  await expect(reserve(store, id, { token: 1 }, Date.now)).rejects.toThrow();
  connections.set(id, c);
  const first = await reserve(store, id, { token: 1 }, () => 1);
  connections.set(id, { ...c, connectionId: "b" });
  await expect(activate(store, id, first.generation, "a")).rejects.toThrow();
  const second = await reserve(store, id, { token: 2 }, () => 1);
  await expect(activate(store, id, first.generation, "b")).rejects.toThrow();
  await activate(store, id, second.generation, "b");
  await retire(store, id, first.generation, null);
  await expect(retire(store, id, second.generation, { token: 1 })).rejects.toMatchObject({
    current: 2,
  });
  expect(await store.binding(id)).toMatchObject({ generation: "2", status: "active" });
});

it("never publishes a delayed create after its generation has been retired", async () => {
  const { store, connections } = memoryStore();
  const deviceId = "dev";
  connections.set(deviceId, {
    deviceId,
    orgId: "org",
    machineId: "m",
    machineEpoch: 1,
    connectionId: "a",
    consent: consentOf(),
    roots: ROOTS,
    sessionIsolation: false,
    features: [],
    home: null,
  });
  const { generation } = await reserve(store, deviceId, { token: 1 }, () => 1);
  await retire(store, deviceId, generation, { token: 2 });
  await expect(activate(store, deviceId, generation, "a")).rejects.toThrow();
});
