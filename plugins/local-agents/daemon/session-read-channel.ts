import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import { attachSessionReadPipe } from "./session-read-pipe.js";
import type { SessionManager } from "./sessions.js";

const placement = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let claimed = false;

/** Only a committed supervisor launch reserves descriptor 5. Legacy
 * processes may have unrelated IPC there. Never reacquire a reused fd. */
export function readLaunch(placementId: string | undefined, sessions: SessionManager) {
  if (claimed) return;
  const marker = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("capybara.localSessionReadV1"),
  );
  if (
    !marker ||
    !Object.hasOwn(marker, "value") ||
    marker.value !== 5 ||
    marker.configurable ||
    marker.writable ||
    marker.enumerable
  )
    return;
  claimed = true;
  if (!placementId || !placement.test(placementId)) return;
  let socket: Socket | undefined;
  try {
    if (!fstatSync(5).isSocket()) return;
    socket = new Socket({ fd: 5, readable: true, writable: true });
    return attachSessionReadPipe(socket, placementId, (request, signal, remaining) =>
      sessions.sessionRead(request, signal, remaining),
    );
  } catch {
    socket?.destroy();
    return;
  }
}
