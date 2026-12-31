import { checkSuppressions } from "../suppressions.js";
import { report, root } from "./report.js";

report("Suppressions", checkSuppressions(root));
