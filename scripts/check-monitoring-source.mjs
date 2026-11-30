import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const submodule = "packages/monitoring-agent";
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const files = (directory, ...paths) =>
  git("-C", directory, "ls-files", "-z", "--", ...paths)
    .split("\0")
    .filter(Boolean);
const gitlink = git("ls-files", "--stage", "--", submodule).match(
  /^160000 ([a-f0-9]+) 0\t/,
);
assert.ok(gitlink, "Monitoring source must be a Git submodule");
assert.equal(
  git("-C", submodule, "rev-parse", "HEAD").trim(),
  gitlink[1],
  "Monitoring build must use the pinned submodule commit",
);

const shared = new Set(files(submodule, "src", "public"));
const overlaps = files(".", "src", "public").filter((file) => shared.has(file));
assert.deepEqual(
  overlaps,
  [],
  "Monitoring and SelectorTree source belongs to the submodule",
);

const outputs = JSON.parse(
  await readFile(resolve(root, ".build/monitoring-meta.json"), "utf8"),
);
const inputs = new Set(
  Object.values(outputs).flatMap(({ inputs }) => Object.keys(inputs)),
);
for (const path of [
  "shared/monitoring/archive-document.ts",
  "content/selector-resolver.ts",
  "shared/selectors/evaluation.js",
  "shared/selectors/validation.js",
]) {
  assert.ok(
    inputs.has(submodule + "/src/" + path),
    path + " must come from the submodule",
  );
}
for (const path of [
  "background/monitoring.ts",
  "background/monitoring-navigation.ts",
  "background/monitoring-tabs.ts",
  "background/full-archive-resources.ts",
  "background/full-archive-upload.ts",
  "content/monitoring-capture.ts",
]) {
  assert.ok(
    !inputs.has(submodule + "/src/" + path),
    path + " belongs to the headless job worker",
  );
}
for (const name of ["monitoring-tab.html", "monitoring-capture.js"]) {
  await assert.rejects(access(resolve(root, "dist", name)), { code: "ENOENT" });
}
assert.doesNotMatch(
  await readFile(resolve(root, "dist/background.js"), "utf8"),
  /jobs\/claim/,
);
