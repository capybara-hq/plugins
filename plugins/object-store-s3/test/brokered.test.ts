import {
  type BrokeredObjectStore,
  configFieldOwnership,
  configJsonSchema,
  OBJECT_STORE_EXTENSION_POINT,
  type StorageInstruction,
  type StorageOperation,
  type StorageProgress,
  type StorageStep,
} from "@capybara-hq/plugin-sdk";
import {
  assertExtensionSecretsReachable,
  extensionDeploymentSecretValues,
} from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import plugin, { createBrokeredS3Store, type S3StoreConfig } from "../src/index.js";

type Operation = Exclude<StorageOperation, { method: "uri" }>;

const DONE = "instruction-1" as StorageInstruction;

/**
 * A fake host: answers each step from `script` in order and records the steps asked for. A step
 * the script does not expect fails the call, as the host refuses a step outside the operation.
 */
function fakeHost(script: [StorageStep, StorageProgress][]) {
  const asked: StorageStep[] = [];
  const step = async (action: StorageStep): Promise<StorageProgress> => {
    asked.push(action);
    const [expected, progress] = script.shift() ?? [];
    if (expected !== action) throw new Error(`unexpected step ${action}`);
    return progress as StorageProgress;
  };
  return { asked, step, left: () => script.length };
}

const done: StorageProgress = { done: true, instruction: DONE };
const more = (count: number): StorageProgress => ({ done: false, count });

/** The provider `setup` registers, with `config` as the config of the current call. */
function provided(config: unknown = {}): BrokeredObjectStore {
  let store: unknown;
  void plugin.setup?.({
    config,
    provide: (point: string, impl: unknown) => {
      expect(point).toBe(OBJECT_STORE_EXTENSION_POINT);
      store = impl;
    },
  } as never);
  return store as BrokeredObjectStore;
}

const run = (
  op: Operation,
  host: ReturnType<typeof fakeHost>,
  signal = new AbortController().signal,
) => provided().execute(op, host.step, signal);

describe("setup", () => {
  it("registers a brokered S3 store and nothing that talks to S3", () => {
    const store = provided();
    expect(store.transport).toBe("s3");
    expect(Object.keys(store).sort()).toEqual(["execute", "transport", "uri"]);
  });
});

describe("step sequencing", () => {
  const single: Exclude<Operation, { method: "deletePrefix" }>[] = [
    { method: "head", key: "k" },
    { method: "delete", key: "k" },
    { method: "get", key: "k", range: { start: 0, end: 4 } },
    { method: "list", prefix: "p/", limit: 10, cursor: "c" },
    { method: "put", key: "k", contentType: "text/plain", size: 5 },
    { method: "presignGet", key: "k", options: { ttlSeconds: 60, disposition: "inline" } },
    {
      method: "presignPut",
      key: "k",
      options: { contentType: "image/png", maxSize: 1024, ttlSeconds: 60 },
    },
  ];
  it.each(single)("$method takes its one terminal step", async (op) => {
    const host = fakeHost([[op.method, done]]);
    await expect(run(op, host)).resolves.toBe(DONE);
    expect(host.asked).toEqual([op.method]);
  });

  it("put with size 0 is still a single put", async () => {
    const host = fakeHost([["put", done]]);
    await run({ method: "put", key: "k", contentType: "text/plain", size: 0 }, host);
    expect(host.asked).toEqual(["put"]);
  });

  it("refuses a single step that does not complete the operation", async () => {
    const host = fakeHost([["head", more(1)]]);
    await expect(run({ method: "head", key: "k" }, host)).rejects.toThrow(/did not complete/);
  });

  it("deletePrefix lists and deletes page by page until the listing is empty", async () => {
    const host = fakeHost([
      ["listForDeletion", more(1000)],
      ["deletePage", more(1000)],
      ["listForDeletion", more(3)],
      ["deletePage", more(1003)],
      ["listForDeletion", done],
    ]);
    await expect(run({ method: "deletePrefix", prefix: "kernel/org/" }, host)).resolves.toBe(DONE);
    expect(host.left()).toBe(0);
  });

  it("deletePrefix of an empty prefix is one listing", async () => {
    const host = fakeHost([["listForDeletion", done]]);
    await run({ method: "deletePrefix", prefix: "none/" }, host);
    expect(host.asked).toEqual(["listForDeletion"]);
  });

  it("a streamed put without size is a multipart upload completed after the last part", async () => {
    const host = fakeHost([
      ["beginMultipart", more(0)],
      ["uploadPart", more(1)],
      ["uploadPart", more(2)],
      ["uploadPart", more(0)],
      ["completeMultipart", done],
    ]);
    await expect(run({ method: "put", key: "k", contentType: "text/plain" }, host)).resolves.toBe(
      DONE,
    );
    expect(host.left()).toBe(0);
  });

  it("refuses a multipart upload the host ends early or does not complete", async () => {
    const op: Operation = { method: "put", key: "k", contentType: "text/plain" };
    await expect(
      run(
        op,
        fakeHost([
          ["beginMultipart", more(0)],
          ["uploadPart", done],
        ]),
      ),
    ).rejects.toThrow(/ended the upload early/);
    await expect(
      run(
        op,
        fakeHost([
          ["beginMultipart", more(0)],
          ["uploadPart", more(0)],
          ["completeMultipart", more(1)],
        ]),
      ),
    ).rejects.toThrow(/did not complete/);
  });

  it("passes a failed step through and takes no further step", async () => {
    const asked: StorageStep[] = [];
    const failure = new Error("failed");
    const step = async (action: StorageStep): Promise<StorageProgress> => {
      asked.push(action);
      if (action === "deletePage") throw failure;
      return more(5);
    };
    await expect(
      provided().execute(
        { method: "deletePrefix", prefix: "p/" },
        step,
        new AbortController().signal,
      ),
    ).rejects.toBe(failure);
    expect(asked).toEqual(["listForDeletion", "deletePage"]);
  });
});

describe("abort", () => {
  it("takes no step once the call is aborted", async () => {
    const ac = new AbortController();
    ac.abort(new Error("gone"));
    const host = fakeHost([["head", done]]);
    await expect(run({ method: "head", key: "k" }, host, ac.signal)).rejects.toThrow("gone");
    expect(host.asked).toEqual([]);
  });

  it("stops a multipart upload between parts when the call is aborted", async () => {
    const ac = new AbortController();
    const asked: StorageStep[] = [];
    const step = async (action: StorageStep): Promise<StorageProgress> => {
      asked.push(action);
      if (asked.length === 3) ac.abort(new Error("cancelled"));
      return more(asked.length);
    };
    await expect(
      provided().execute({ method: "put", key: "k", contentType: "text/plain" }, step, ac.signal),
    ).rejects.toThrow("cancelled");
    expect(asked).toEqual(["beginMultipart", "uploadPart", "uploadPart"]);
  });
});

describe("uri", () => {
  it("names the object by the bucket the host passes, unsigned and stable", async () => {
    // the host passes only the bucket while the child answers uri
    const store = provided({ bucket: "capybara" });
    const uri = await store.uri?.("kernel/org-1/attachments/abc");
    expect(uri).toBe("s3://capybara/kernel/org-1/attachments/abc");
    expect(uri).not.toContain("?");
  });

  it("reads the bucket of the current call, not of setup", async () => {
    let config: unknown = {};
    const store = createBrokeredS3Store(() => config);
    config = { bucket: "other" };
    await expect(store.uri?.("deployment/logo.svg")).resolves.toBe(
      "s3://other/deployment/logo.svg",
    );
  });

  it("refuses without a bucket", async () => {
    await expect(provided({}).uri?.("k")).rejects.toThrow();
  });
});

describe("deployment config", () => {
  const config: S3StoreConfig = {
    endpoint: "http://127.0.0.1:8333",
    region: "us-east-1",
    bucket: "capybara",
    accessKeyId: "access-canary",
    secretAccessKey: "secret-canary",
    forcePathStyle: true,
  };

  it("has the shape the kernel's host reviews: these fields, all platform-level, two secrets", () => {
    const schema = configJsonSchema(plugin.config?.deployment as never) as {
      properties: Record<string, { "x-secret"?: boolean }>;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      [
        "accessKeyId",
        "bucket",
        "endpoint",
        "forcePathStyle",
        "publicEndpoint",
        "region",
        "secretAccessKey",
      ].sort(),
    );
    const { levels, problems } = configFieldOwnership(schema as never);
    expect(problems).toEqual([]);
    for (const name of Object.keys(schema.properties)) expect(levels.get(name)).toBe("platform");
    const secrets = Object.entries(schema.properties)
      .filter(([, p]) => p["x-secret"] === true)
      .map(([name]) => name);
    expect(secrets.sort()).toEqual(["accessKeyId", "secretAccessKey"]);
  });

  it("requires region and bucket; forcePathStyle defaults to false", () => {
    const schema = plugin.config?.deployment;
    expect(schema?.safeParse({ ...config, bucket: undefined }).success).toBe(false);
    const parsed = schema?.parse({
      region: "r",
      bucket: "b",
      accessKeyId: "a",
      secretAccessKey: "s",
    }) as S3StoreConfig;
    expect(parsed.forcePathStyle).toBe(false);
  });

  it("marks the keys secret so the kernel redacts them", () => {
    expect(plugin.provides).toEqual([OBJECT_STORE_EXTENSION_POINT]);
    assertExtensionSecretsReachable(plugin);
    expect(extensionDeploymentSecretValues(plugin, config).sort()).toEqual(
      ["access-canary", "secret-canary"].sort(),
    );
  });

  it("keeps the object-store private endpoint alias", () => {
    expect(
      plugin.permissions?.net?.privateEndpoints?.map((e: { alias: string }) => e.alias),
    ).toEqual(["object-store"]);
  });
});
