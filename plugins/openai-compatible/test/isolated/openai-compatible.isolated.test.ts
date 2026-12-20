import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { chatRoutes } from "../fixtures.js";

const model = "qwen3.8-flash";

describeModelProviderConformance("openai-compatible", {
  plugin: "openai-compatible",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  trustedOrigins: ["https://compatible.example.com"],
  config: {
    endpoints: [
      {
        name: "qwen",
        baseUrl: "https://compatible.example.com/v1",
        dialect: "qwen",
        models: [
          {
            id: model,
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            reasoning: true,
            caching: true,
            vision: true,
            documents: true,
          },
        ],
      },
    ],
  },
  upstream: { hosts: ["compatible.example.com"], routes: chatRoutes("qwen") },
  model: `qwen/${model}`,
  expect: { thinking: true, caching: true },
});
