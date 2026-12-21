/* global process, console, setTimeout */
// A stand-in for `tirion` / `claude`: prints a canned answer. The prompt picks the scenario.
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const prompt = after("--prompt") ?? after("-p") ?? "";
const out = after("-o");

console.log(JSON.stringify({ argv: args.filter((a) => a !== prompt), env: Object.keys(process.env), cwd: process.cwd(), path: process.env.PATH }));

if (prompt.includes("SCENARIO:limit")) {
  console.error("Claude Code stopped before it answered");
  process.exit(1);
}
if (prompt.includes("SCENARIO:hang")) {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}
const answer = "Changed one line.\nRESULT: fixed — replaced parseInt with Number.parseInt";
if (out) writeFileSync(out, answer);
else console.log(answer);
console.error("tirion: completed in 1.5s · 10 input / 5 output tokens · $0.0010");
