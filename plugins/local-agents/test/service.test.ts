import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { SERVICE, serviceSpecLoader } from "../src/service.js";

describe("serviceSpecLoader", () => {
  it("is a host spec named agents with every file under the directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cla-spec-"));
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "daemon.mjs"), "// daemon");
      writeFileSync(join(dir, "sub", "x.txt"), "x");
      const spec = await serviceSpecLoader(pathToFileURL(`${dir}/`))();
      expect(spec).toMatchObject({
        name: SERVICE,
        runtime: "node",
        entry: "daemon.mjs",
        args: [],
        host: true,
      });
      expect(spec.env).toBeUndefined();
      expect(Object.keys(spec.files).sort()).toEqual(["daemon.mjs", "sub/x.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails without a built daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cla-spec-"));
    try {
      await expect(serviceSpecLoader(pathToFileURL(`${dir}/`))()).rejects.toThrow(/run build:ui/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
