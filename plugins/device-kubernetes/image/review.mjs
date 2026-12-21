// Run only in the external acceptance harness. The integrator supplies trusted DK1 APIs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [adapter, archive, sha256, expected] = process.argv.slice(2);
const { reviewedPackageFiles, extractExtensionPackage, reviewedKubernetesImages } = await import(
  pathToFileURL(resolve(adapter)).href
);
const bytes = await readFile(archive);
const limits = { maxBytes: 16 * 1024 * 1024 };
const review = (data) => reviewedPackageFiles("device-kubernetes", data, { sha256 }, limits);
const files = await review(bytes);
await assert.rejects(review(bytes.subarray(1)), { name: "ReviewedPackageDigestError" });
const root = await mkdtemp(join(tmpdir(), "dk2-review-"));
try {
  await extractExtensionPackage(bytes, root, limits);
  const pins = await reviewedKubernetesImages({ root, files });
  assert.deepEqual(pins, JSON.parse(await readFile(expected, "utf8")));
  assert.deepEqual(Object.keys(pins).sort(), ["agentDigest", "egressImage", "sandboxImage"]);
  await assert.rejects(reviewedKubernetesImages({ root, files: new Map() }));
  // Keep JSON valid to isolate the reviewed digest check.
  await writeFile(join(root, "images.json"), " ", { flag: "a" });
  await assert.rejects(reviewedKubernetesImages({ root, files }));
  console.log("DK1 verified the three pins and rejected archive and cache changes");
} finally {
  await rm(root, { recursive: true, force: true });
}
