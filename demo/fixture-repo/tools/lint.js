// A tiny lint stand-in: a syntax check of every source file, no `debugger` statements, no trailing spaces.
// It needs no packages, so the demo runs offline from a fresh clone.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const files = ["src", "test"].flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith(".js")).map((name) => join(dir, name)));
const problems = [];

for (const file of files) {
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) problems.push(`${file}: error syntax check failed: ${check.stderr.trim().split("\n")[0]}`);
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (line.includes("debugger")) problems.push(`${file}:${index + 1}: error unexpected debugger statement`);
      if (line !== line.trimEnd()) problems.push(`${file}:${index + 1}: error trailing whitespace`);
    });
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`lint ok: ${files.length} files`);
