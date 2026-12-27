import { checkCodeQuality, writeBaseline } from "../code-quality.js";
import { report, root } from "./report.js";

if (process.argv.includes("--write-baseline")) {
  const baseline = writeBaseline(root);
  console.log(`Wrote code quality baseline (${Object.keys(baseline).length} file(s))`);
} else {
  report("Code quality", checkCodeQuality(root));
}
