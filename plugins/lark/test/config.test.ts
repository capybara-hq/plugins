import {
  CHANNEL_EXTENSION_POINT,
  configJsonSchema,
  DIRECTORY_EXTENSION_POINT,
  fieldExtensionPoints,
  IDENTITY_SOURCE_EXTENSION_POINT,
  validateConfigUi,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { LarkDeployment } from "../src/config.js";
import extension from "../src/index.js";

describe("deployment config capabilities", () => {
  it("ties each top-level field to the extension points that read it", () => {
    expect(fieldExtensionPoints(configJsonSchema(LarkDeployment))).toEqual({
      region: [CHANNEL_EXTENSION_POINT, IDENTITY_SOURCE_EXTENSION_POINT, DIRECTORY_EXTENSION_POINT],
      apiUrl: [CHANNEL_EXTENSION_POINT, IDENTITY_SOURCE_EXTENSION_POINT, DIRECTORY_EXTENSION_POINT],
      accountsUrl: [IDENTITY_SOURCE_EXTENSION_POINT],
      appId: [IDENTITY_SOURCE_EXTENSION_POINT],
      appSecret: [IDENTITY_SOURCE_EXTENSION_POINT],
      directory: [DIRECTORY_EXTENSION_POINT],
    });
  });

  it("names only points the extension provides", () => {
    expect(
      validateConfigUi(configJsonSchema(LarkDeployment), "deployment", {
        provides: extension.provides,
      }),
    ).toEqual([]);
  });
});

it("refuses a plaintext login secret in an isolated setup and accepts the projected app ID", async () => {
  const setup = async (config: unknown) =>
    extension.setup({
      config,
      secrets: { configReference: async () => "" },
      net: { fetch },
      provide() {},
    } as never);
  const appId = "cli_0000000000000001";
  await expect(setup({ appId, appSecret: "login-secret" })).rejects.toThrow(
    /^Unexpected isolated login secret$/,
  );
  await expect(setup({ appId })).resolves.toBeUndefined();
});

it("restricts both runtime and isolated deployment schemas to the reviewed Lark sign-in region", () => {
  expect(LarkDeployment.parse({ region: "lark" }).apiUrl).toBe("https://open.larksuite.com");
  expect(LarkDeployment.safeParse({ region: "feishu" }).success).toBe(false);
  expect(configJsonSchema(LarkDeployment)).toMatchObject({
    properties: { region: { enum: ["lark"], default: "lark" } },
  });
  expect(extension.permissions?.identityPolicy).toMatchObject({
    authorizeUrl: "https://accounts.larksuite.com/open-apis/authen/v1/authorize",
    tokenUrl: "https://open.larksuite.com/open-apis/authen/v2/oauth/token",
  });
});

it("publishes the channel credential fields for the kernel broker", () => {
  const schema = extension.channelConnectionSchema;
  expect(schema).toBeDefined();
  expect(schema && configJsonSchema(schema)).toMatchObject({
    properties: {
      appId: { type: "string" },
      appSecret: { type: "string", "x-secret": true },
      encryptKey: { type: "string", "x-secret": true },
      verificationToken: { type: "string", "x-secret": true },
    },
  });
});
