import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import {
  admittedRequest,
  removeDir,
  startEventSink,
  startTestDaemon,
  turnEnded,
} from "./helpers.js";

describe("event outbox", () => {
  it("requests succeed and the daemon starts while the event socket is unreachable, and queued events flow once it is back", async () => {
    const sockDir = mkdtempSync(join(tmpdir(), "clo-"));
    const eventSocketPath = join(sockDir, "events.sock");
    const d = await startTestDaemon({
      registry: new FakeRegistry(),
      eventSocketPath,
      eventRetryMs: 10,
    });
    try {
      // the device's event socket does not exist yet: start returns, the roll check answers
      const reply = await admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "o1",
        kind: "claude",
        cwd: null,
        text: "hello",
        messageId: "o1-m1",
      });
      expect(reply).toEqual({ ok: true });
      expect(await admittedRequest(d.socketPath, { op: "detect" })).toMatchObject({ ok: true });

      const sink = await startEventSink(sockDir);
      try {
        await sink.next(turnEnded("o1"));
        const texts = sink.bodies
          .flatMap((b) => b.events ?? [])
          .filter((e) => e.type === "external_message")
          .map((e) => e.payload.text);
        expect(texts).toEqual(["echo: hello"]);
      } finally {
        await sink.close();
      }
    } finally {
      await d.stop();
      removeDir(sockDir);
      removeDir(d.stateDir);
    }
  });
});
