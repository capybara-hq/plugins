import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import { attachObservationPipe } from "./observation-pipe.js";
import type { SessionManager } from "./sessions.js";

const PLACEMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let claimed = false;

/** Only the supervisor's committed lifeline guard installs this immutable marker.
 * A legacy launch may use fd 4 for something else. Never probe it on that path. */
export function observeLaunch(placementId: string | undefined, sessions: SessionManager) {
  if (claimed) return;
  const marker = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("capybara.localObservationV1"),
  );
  if (marker?.value !== 4 || marker.configurable || marker.writable || marker.enumerable) return;
  // A closed descriptor can be reused. One launch has exactly one chance to claim it.
  claimed = true;
  if (!placementId || !PLACEMENT.test(placementId)) return;
  let socket: Socket | undefined;
  try {
    if (!fstatSync(4).isSocket()) return;
    socket = new Socket({ fd: 4, readable: true, writable: true });
    const pipe = attachObservationPipe(socket, placementId, (id, trees) =>
      sessions.observe(id, trees),
    );
    sessions.watchObservations(placementId, pipe.changed);
    return pipe;
  } catch {
    // Losing the optional pipe must leave both normal service calls and fd 3 alone.
    socket?.destroy();
    return;
  }
}
