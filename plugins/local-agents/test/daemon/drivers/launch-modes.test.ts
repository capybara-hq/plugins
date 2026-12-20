import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LocalAgentModeSpec, localAgentSpecs } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { BaseDriver } from "../../../daemon/drivers/base.js";
import * as mappings from "../../../daemon/drivers/modes.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import { admittedRequest, removeDir, startTestDaemon } from "../helpers.js";
import { fakeMachine } from "./helpers.js";

for (const kind of ["claude", "codex", "agy"] as const) {
  const spec = localAgentSpecs().find((s) => s.kind === kind);
  if (!spec) throw Error(kind);
  it.each(spec.modes)(`uses exactly the admitted ${kind} mapping for $id`, async (mode) => {
    const m = fakeMachine([kind]);
    const registry = new RealRegistry({ env: m.env, home: m.dir });
    const daemon = await startTestDaemon({ registry, home: m.dir });
    const resolve = vi.spyOn(mappings, "driverMode");
    const digest = vi.spyOn(mappings, "mappingDigest");
    const applied = vi.spyOn(
      BaseDriver.prototype as unknown as { admittedMode(): LocalAgentModeSpec },
      "admittedMode",
    );
    try {
      writeFileSync(join(m.dir, "config.toml"), "");
      writeFileSync(join(m.dir, "settings.json"), JSON.stringify({ mode: "hostile" }));
      const request = {
        op: "start",
        conversationId: "c",
        messageId: "m",
        kind,
        mode: mode.id,
        cwd: m.dir,
        text: "hello",
      };
      expect(await admittedRequest(daemon.socketPath, request)).toEqual({ ok: true });
      await daemon.events.next((b) => b.state === "idle");
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(applied).toHaveBeenCalledTimes(1);
      expect(digest.mock.calls[0]?.[1]).toBe(resolve.mock.results[0]?.value);
      expect(applied.mock.results[0]?.value).toBe(digest.mock.calls[0]?.[1]);
      const args = m.starts()[0]?.argv;
      if (kind === "codex") {
        expect(args).toEqual(["app-server"]);
        expect(JSON.parse(readFileSync(join(m.dir, "effective.json"), "utf8"))).toEqual(
          mode.native.settings,
        );
      } else if (kind === "agy") {
        expect(args).toEqual(["acp", ...mode.native.launchArgs]);
        expect(readFileSync(join(m.dir, "effective-mode"), "utf8")).toBe(
          mode.native.sessionMode ?? mode.id,
        );
      } else expect(args?.slice(9, -2)).toEqual(mode.native.launchArgs);
    } finally {
      vi.restoreAllMocks();
      await daemon.stop();
      removeDir(daemon.stateDir);
      m.remove();
    }
  });
  it(`rejects a corrupted ${kind} driver mapping before creating a process`, async () => {
    const m = fakeMachine([kind]);
    const registry = new RealRegistry({ env: m.env, home: m.dir });
    const daemon = await startTestDaemon({ registry, home: m.dir });
    const mode = mappings.driverMode(kind, spec.personDefault);
    const native =
      kind === "codex"
        ? { ...mode.native, settings: { ...mode.native.settings, sandbox: "other" } }
        : kind === "agy"
          ? { ...mode.native, sessionMode: "other" }
          : { ...mode.native, launchArgs: ["--other"] };
    vi.spyOn(mappings, "driverMode").mockReturnValue({ ...mode, native });
    try {
      expect(
        await admittedRequest(daemon.socketPath, {
          op: "start",
          kind,
          conversationId: "c",
          mode: mode.id,
          cwd: m.dir,
          messageId: "m",
          text: "hello",
        }),
      ).toMatchObject({ ok: false, error: expect.stringMatching(/mapping/) });
      expect(m.starts()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await daemon.stop();
      removeDir(daemon.stateDir);
      m.remove();
    }
  });
}
