import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { anthropicRoutes } from "../fixtures.js";

const model = "claude-opus-5-5";

describeModelProviderConformance("anthropic", {
  plugin: "anthropic",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  config: { baseUrl: "https://api.anthropic.com", models: [model] },
  upstream: { hosts: ["api.anthropic.com"], routes: anthropicRoutes() },
  model,
  expect: { thinking: true, caching: true },
});
