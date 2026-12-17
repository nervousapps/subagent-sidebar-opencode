import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const solidDir = path.join(root, "node_modules", "@opentui", "solid");
const fail = (message) => {
  console.error(`Required test gate: ${message}`);
  process.exit(1);
};
const nodeVersion = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.node);
if (
  !nodeVersion ||
  Number(nodeVersion[1]) < 26 ||
  (Number(nodeVersion[1]) === 26 && Number(nodeVersion[2]) < 4)
) {
  fail("stable Node >=26.4.0 is required");
}
console.log(`Node ${process.versions.node}`);
const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
if (bun.error || bun.status !== 0) fail("Bun is required");
const bunVersion = bun.stdout.trim();
if (bunVersion !== "1.4.2")
  fail(`Bun 1.4.2 required; found ${bunVersion || "no version"}`);
console.log(`Bun ${bunVersion}`);
for (const file of ["index.js", "scripts/solid-transform.js"]) {
  if (!existsSync(path.join(solidDir, file)))
    fail(`real renderer required: missing ${file}`);
}
try {
  const resolveFromSolid = createRequire(path.join(solidDir, "index.js"));
  resolveFromSolid.resolve("solid-js/dist/solid.js");
  resolveFromSolid.resolve("@opentui/core");
} catch (error) {
  fail(`real renderer dependencies cannot be resolved: ${error.message}`);
}
mkdirSync("/tmp/opencode", { recursive: true });
const run = spawnSync(
  process.execPath,
  [
    "--test",
    "--test-reporter=tap",
    "tests/opencode-subagent-sidebar.test.mjs",
    "tests/opencode-subagent-sidebar-tui.test.mjs",
  ],
  {
    cwd: root,
    env: { ...process.env, SUBAGENT_SIDEBAR_OPENTUI_SOLID_DIR: solidDir },
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  },
);
if (run.stdout) process.stdout.write(run.stdout);
if (run.stderr) process.stderr.write(run.stderr);
if (run.error || run.status !== 0)
  fail(
    `test process failed: ${run.error?.message ?? run.signal ?? run.status}`,
  );
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
for (const marker of [
  "Headless OpenTUI/Solid simulated host: real tracker, tracked-owner red/green, panel/Escape ownership, panel/fullscreen wheel scrolling, palette, 42/25 clipping and 1/2/3 no-slide verified",
  "host host green: one tracker, completion slide and reactive child/parent",
  "tracked host green: one tracker, completion slide and reactive child/parent",
]) {
  if (!output.includes(marker))
    fail(`missing headless success marker: ${marker}`);
}
const lines = output.split(/\r?\n/);
for (const line of ["# fail 0", "# skipped 0", "# cancelled 0", "# todo 0"]) {
  if (!lines.includes(line)) fail(`missing test summary: ${line}`);
}
const passLine = lines.find((line) => /^# pass \d+$/.test(line));
if (!passLine || Number(passLine.slice(7)) < 1)
  fail("no passing tests reported");
console.log(`Summary: ${passLine}`);
console.log("REQUIRED_REFERENCE_AND_HEADLESS_TESTS_PASSED");
