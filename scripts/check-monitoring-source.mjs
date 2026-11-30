import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const submodule = "packages/monitoring-agent";
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const files = (directory, ...paths) =>
  git("-C", directory, "ls-files", "-z", "--", ...paths).split("\0").filter(Boolean);
const gitlink = git("ls-files", "--stage", "--", submodule).match(/^160000 ([a-f0-9]+) 0\t/);
assert.ok(gitlink, "Monitoring source must be a Git submodule");
assert.equal(git("-C", submodule, "rev-parse", "HEAD").trim(), gitlink[1],
  "Monitoring build must use the pinned submodule commit");

const shared = new Set(files(submodule, "src", "public"));
const overlaps = files(".", "src", "public").filter((file) => shared.has(file));
assert.deepEqual(overlaps, [], "Monitoring and SelectorTree source belongs to the submodule");

const build = JSON.parse(await readFile(resolve(root, ".build/monitoring-meta.json"), "utf8"));
assert.equal(build.capture.entryPoint, submodule + "/src/content/monitoring-capture.ts");
for (const [output, required] of [
  [build.background, ["background/monitoring.ts", "background/monitoring-navigation.ts",
    "background/full-archive-resources.ts", "background/full-archive-upload.ts"]],
  [build.capture, ["content/monitoring-comparison.ts", "content/selector-resolver.ts",
    "shared/selectors/evaluation.js", "shared/selectors/validation.js"]],
]) {
  for (const path of required)
    assert.ok(Object.hasOwn(output.inputs, submodule + "/src/" + path), path + " must come from the submodule");
}
