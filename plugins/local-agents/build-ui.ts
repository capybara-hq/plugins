// Builds what the plugin ships under ui/ (the plugin-root directory the packer copies as is;
// dist/ is replaced by the extension bundle): ui/service/, the daemon's service files
// (daemon/build.ts), sent to the device on start.
// Run by `pnpm build:ui` (the repository runs it before pack, marketplace and release).

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDaemon } from "./daemon/build.ts";

const here = dirname(fileURLToPath(import.meta.url));

export async function buildUi(outDir = join(here, "ui")): Promise<void> {
  await buildDaemon(join(outDir, "service"));
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await buildUi(process.argv[2]);
}
