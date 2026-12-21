import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { bailianRoutes } from "../fixtures.js";

const model = "qwen3.8-flash";

describeModelProviderConformance("bailian", {
  plugin: "bailian",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  config: { region: "cn-beijing" },
  upstream: { hosts: ["dashscope.aliyuncs.com"], routes: bailianRoutes() },
  model,
  expect: {
    thinking: true,
    caching: true,
    embedding: { model: "text-embedding-v4", dimensions: 512 },
  },
});
