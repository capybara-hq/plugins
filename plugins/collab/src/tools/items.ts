import type { ToolDeps } from "./common.js";
import { registerItemAdditionTools, registerWatchItemTool } from "./items/additions.js";
import { registerItemMutateTools } from "./items/mutate.js";
import { registerItemReadTools } from "./items/read.js";

/** Registers the item tools. */
export function registerItemTools(deps: ToolDeps): void {
  registerWatchItemTool(deps);
  registerItemReadTools(deps);
  registerItemMutateTools(deps);
  registerItemAdditionTools(deps);
}
