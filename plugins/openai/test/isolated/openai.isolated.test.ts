import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { openaiRoutes } from "../fixtures.js";

const model = "gpt-5.5";
const imageModel = "gpt-image-2.6-flare";
describeModelProviderConformance("openai", {
  plugin: "openai",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  config: {
    baseUrl: "https://api.openai.com/v1",
    models: [
      {
        id: model,
        contextWindow: 400_000,
        maxOutputTokens: 128_000,
        reasoning: true,
        vision: true,
        documents: true,
      },
    ],
    imageModels: [imageModel],
  },
  upstream: { hosts: ["api.openai.com"], routes: openaiRoutes() },
  model,
  expect: { thinking: true, caching: true, imageGeneration: { model: imageModel } },
});
