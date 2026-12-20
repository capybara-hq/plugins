import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { deepseekRoutes } from "../fixtures.js";

const model = "deepseek-flash";

describeModelProviderConformance("deepseek", {
  plugin: "deepseek",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  config: { baseUrl: "https://api.deepseek.com" },
  upstream: { hosts: ["api.deepseek.com"], routes: deepseekRoutes() },
  model,
  expect: { thinking: true, caching: true },
});
