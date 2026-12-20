import { fileURLToPath } from "node:url";
import { describeModelProviderConformance } from "@capybara-hq/testing";
import { arkRoutes, EMBED, SEED } from "../fixtures.js";

const model = SEED;

describeModelProviderConformance("ark", {
  plugin: "ark",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  config: { region: "cn-beijing" },
  upstream: { hosts: ["ark.cn-beijing.volces.com"], routes: arkRoutes("packed") },
  model,
  expect: { thinking: true, caching: true, embedding: { model: EMBED, dimensions: 1024 } },
});
