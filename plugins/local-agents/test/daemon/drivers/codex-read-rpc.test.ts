import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcPeer } from "../../../daemon/drivers/process.js";

function setup() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const loss = vi.fn();
  const onNotification = vi.fn();
  const onRequest = vi.fn();
  const peer = new JsonRpcPeer(child as unknown as ChildProcessWithoutNullStreams, {
    jsonrpc: false,
    onLoss: loss,
    onClose: vi.fn(),
    onNotification,
    onRequest,
  });
  const send = (row: unknown) => child.stdout.emit("data", `${JSON.stringify(row)}\n`);
  return { peer, loss, send, onNotification, onRequest };
}

it.each([{ result: { goal: null } }, { error: { code: -32600, message: "sensitive" } }])(
  "isolates only one late answer to an expired goal read",
  async (row) => {
    const { peer, loss, send } = setup();
    const expired = expect(peer.request("thread/goal/get", {}, 20)).rejects.toThrow(/no answer/);
    await vi.advanceTimersByTimeAsync(20);
    await expired;
    const next = peer.request("turn/start", {}, 100);
    send({ id: 1, ...row });
    expect(loss).not.toHaveBeenCalled();
    send({ id: 2, result: { turn: { id: "live" } } });
    expect(await next).toEqual({ turn: { id: "live" } });
    send({ id: 1, ...row });
    expect(loss).toHaveBeenCalledOnce();
  },
);

it("keeps malformed optional replies out of the result path", async () => {
  const { peer, loss, send } = setup();
  const pending = peer.request("thread/goal/get", {}, 100);
  send({ id: 1, params: {}, result: { goal: null } });
  await expect(pending).rejects.toThrow("Goal read refused.");
  expect(loss).toHaveBeenCalledOnce();
});

it("bounds missing replies without consuming work capacity", async () => {
  const { peer, loss, send } = setup();
  for (let i = 0; i < 32; i++) {
    const expired = expect(peer.request("thread/goal/get", {}, 1)).rejects.toThrow(/no answer/);
    await vi.advanceTimersByTimeAsync(1);
    await expired;
  }
  await expect(peer.request("thread/goal/get", {}, 100)).rejects.toThrow(/unavailable/);
  const turn = peer.request("turn/start", {}, 100);
  send({ id: 33, result: { turn: { id: "active" } } });
  expect(await turn).toEqual({ turn: { id: "active" } });
  expect(loss).not.toHaveBeenCalled();
});

it("rejects mixed replies before dispatch while allowing independent server IDs", async () => {
  const { peer, send, loss, onRequest, onNotification } = setup();
  const pending = peer.request("thread/goal/get", {}, 100);
  const method = "item/commandExecution/requestApproval";
  send({ id: 1, method, params: {} });
  expect(onRequest).toHaveBeenCalledOnce();
  send({ id: 1, method, result: { goal: null } });
  send({ method, error: { code: 1, message: "bad" } });
  expect(onRequest).toHaveBeenCalledOnce();
  expect(onNotification).not.toHaveBeenCalled();
  expect(loss).toHaveBeenCalledTimes(2);
  await expect(pending).rejects.toThrow("Goal read refused.");
});
