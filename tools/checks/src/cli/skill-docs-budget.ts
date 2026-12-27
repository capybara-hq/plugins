import { join } from "node:path";
import { checkSkillDocsBudget } from "../skill-docs-budget.js";
import { report, root } from "./report.js";

report("Skill docs budget", checkSkillDocsBudget(join(root, ".agents/skills")));
