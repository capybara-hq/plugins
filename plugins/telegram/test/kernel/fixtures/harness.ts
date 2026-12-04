import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createDualReplicaHarness } from "@capybara-hq/testing";

export async function createTelegramReplicaHarness(
  options: Parameters<typeof createDualReplicaHarness>[0],
) {
  // vitest.setup.ts adds a global tsx loader for dual-replica tests. Our JavaScript entry points
  // load only their own TypeScript through tsx, so the kernel's compiled modules load natively.
  const previous = process.env.NODE_OPTIONS;
  const globalLoader = `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`;
  const remaining = previous
    ?.split(" ")
    .filter((option) => option !== globalLoader)
    .join(" ");
  if (remaining) process.env.NODE_OPTIONS = remaining;
  else delete process.env.NODE_OPTIONS;
  try {
    return await createDualReplicaHarness(options);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}
