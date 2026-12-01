#!/usr/bin/env node
// Blocks edits to protected files. Exit code 2 blocks the tool call and shows stderr to Claude.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const input = JSON.parse(readFileSync(0, "utf8"));
const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const locked = existsSync(path.join(root, ".claude", "LOCKED"));

const ALWAYS = [".claude/", "docs/SPEC.md", "docs/BUILD_PROMPT.md"];
const AFTER_LOCK = ["scripts/exit-check.mjs", "config/quality-gates.json"];
const protectedPaths = locked ? [...ALWAYS, ...AFTER_LOCK] : ALWAYS;

const tool = input.tool_name;
const ti = input.tool_input ?? {};
let hit;

if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
  const target = path.relative(root, path.resolve(root, ti.file_path ?? ti.notebook_path ?? ""));
  hit = protectedPaths.find((p) => target === p || target.startsWith(p));
} else if (tool === "Bash") {
  const cmd = ti.command ?? "";
  hit = protectedPaths.find((p) => cmd.includes(p));
}

if (hit) {
  console.error(
    `Blocked: ${hit} is protected by the operator. Read it with the Read tool if needed. ` +
      `If it needs to change, add a request under "## Requests for operator" in docs/PROGRESS.md and continue with other work.`
  );
  process.exit(2);
}
process.exit(0);