import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeLocalObservationMachineFrame,
  encodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
  encodeServiceMessage,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { onTestFinished } from "vitest";
import { attachObservationPipe } from "../../daemon/observation-pipe.js";

export const identity = { generation: 20, incarnation: randomUUID() };
export const placementId = randomUUID();
export const registration = {
  ...identity,
  type: "register" as const,
  placementId,
  digest: `sha256:${"a".repeat(64)}`,
};
export const cap = 8192;
export const register = (frame = registration) =>
  Buffer.from(encodeServiceMessage(encodeLocalObservationMachineFrame(frame, cap)));
export function challenge(treeIds: string[], overrides: Partial<LocalObservationKernelFrame> = {}) {
  return Buffer.from(
    encodeServiceMessage(
      encodeLocalObservationKernelFrame(
        {
          ...identity,
          type: "challenge",
          index: 0,
          total: 1,
          challenge: randomUUID(),
          treeIds,
          ...overrides,
        },
        cap,
      ),
    ),
  );
}

export async function observationWire(sample: Parameters<typeof attachObservationPipe>[2]) {
  const dir = mkdtempSync(join(tmpdir(), "obs-"));
  const path = join(dir, "io");
  const server = createServer();
  const sockets: Socket[] = [];
  onTestFinished(() => {
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const daemon = connect(path);
  sockets.push(daemon);
  const [peer] = (await accepted) as [Socket];
  sockets.push(peer);
  const decoder = new ServiceMessageDecoder();
  const replies: LocalObservationMachineFrame[] = [];
  peer.on("data", (chunk: Buffer) => {
    for (const raw of decoder.push(chunk))
      replies.push(decodeLocalObservationMachineFrame(raw, cap));
  });
  const pipe = attachObservationPipe(daemon, placementId, sample);
  async function next() {
    while (!replies.length) await once(peer, "data");
    return replies.shift();
  }
  return { peer, daemon, pipe, next };
}
