import { describe, expect, it } from "vitest";
import { createS3ObjectStore, type S3StoreConfig } from "../src/index.js";

describe("uri", () => {
  const config: S3StoreConfig = {
    endpoint: "http://127.0.0.1:8333",
    region: "us-east-1",
    bucket: "capybara",
    accessKeyId: "k",
    secretAccessKey: "s",
    forcePathStyle: true,
  };

  it("names the object it holds, unsigned and stable", async () => {
    const store = createS3ObjectStore(config, { fetch });
    await expect(store.uri?.("kernel/org-1/attachments/abc")).resolves.toBe(
      "s3://capybara/kernel/org-1/attachments/abc",
    );
    // no credentials, no signature, no public endpoint: a plain object identifier
    await expect(store.uri?.("kernel/org-1/attachments/abc")).resolves.not.toContain("?");
  });

  it("follows the configured bucket", async () => {
    const store = createS3ObjectStore({ ...config, bucket: "other" }, { fetch });
    await expect(store.uri?.("deployment/logo.svg")).resolves.toBe(
      "s3://other/deployment/logo.svg",
    );
  });
});
