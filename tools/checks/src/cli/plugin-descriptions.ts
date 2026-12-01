import { checkPluginDescriptions } from "../plugin-descriptions.js";
import { report, root } from "./report.js";

report("Plugin descriptions", checkPluginDescriptions(root));
