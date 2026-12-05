import {
  CHANNEL_EXTENSION_POINT,
  configJsonSchema,
  DIRECTORY_EXTENSION_POINT,
  fieldExtensionPoints,
  IDENTITY_SOURCE_EXTENSION_POINT,
  validateConfigUi,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { SlackDeployment } from "../src/config.js";
import extension from "../src/index.js";

describe("deployment config capabilities", () => {
  it("ties each top-level field to the extension points that read it", () => {
    expect(fieldExtensionPoints(configJsonSchema(SlackDeployment))).toEqual({
      apiUrl: [CHANNEL_EXTENSION_POINT, DIRECTORY_EXTENSION_POINT],
      openidUrl: [IDENTITY_SOURCE_EXTENSION_POINT],
      clientId: [IDENTITY_SOURCE_EXTENSION_POINT],
      clientSecret: [IDENTITY_SOURCE_EXTENSION_POINT],
      directory: [DIRECTORY_EXTENSION_POINT],
    });
  });

  it("names only points the extension provides", () => {
    expect(
      validateConfigUi(configJsonSchema(SlackDeployment), "deployment", {
        provides: extension.provides,
      }),
    ).toEqual([]);
  });
});
