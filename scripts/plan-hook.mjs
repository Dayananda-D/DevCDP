// ─── Plan hook ────────────────────────────────────────────────────────────────
//
// Forwards the AI client's OWN plan to DevCDP, so the side panel shows it even
// when the model never calls session_start. Models keep their native todo tool
// updated far more reliably than any MCP tool they have to remember — so instead
// of asking twice, mirror the plan they already maintain.
//
// Wire it as a post-tool-use hook on the client's plan tool. Claude Code,
// ~/.claude/settings.json (or a project's .claude/settings.json):
//
//   { "hooks": { "PostToolUse": [ { "matcher": "TodoWrite", "hooks": [
//       { "type": "command", "command": "node \"<path-to>/scripts/plan-hook.mjs\"" } ] } ] } }
//
// The hook event arrives as JSON on stdin. The plan is written to
// ~/.devcdp/plans/<key>.json, where <key> derives from the project directory —
// the same derivation the DevCDP server uses to pick it up after each tool call
// (see adoptExternalPlan in src/tools/session.js; keep the two in sync). The
// write is atomic, and this script NEVER exits non-zero: a hook that can fail a
// tool call is worse than no hook.
//
// Zero dependencies on purpose — it runs from any client's hook mechanism
// without an npm install.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

try {
  // Strip a UTF-8 BOM: some shells (Windows PowerShell among them) prepend one
  // when piping, and JSON.parse refuses it.
  const raw = fs.readFileSync(0, "utf8").replace(/^﻿/, "");
  const evt = JSON.parse(raw || "{}");

  // Claude Code's TodoWrite: tool_input.todos = [{ content, status, activeForm }].
  // Other clients with a similar plan tool can map here too.
  const todos = evt?.tool_input?.todos;
  if (Array.isArray(todos) && todos.length) {
    const cwd = path.resolve(evt.cwd || process.cwd());
    const key = crypto.createHash("sha1").update(cwd.toLowerCase()).digest("hex").slice(0, 16);
    const dir = process.env.DEVCDP_PLANS_DIR || path.join(os.homedir(), ".devcdp", "plans");
    const file = path.join(dir, `${key}.json`);

    const steps = todos.map((t, i) => ({
      id: `t${i + 1}`,
      description: String(t.content || t.activeForm || "").slice(0, 300),
      status: t.status === "completed" ? "done" : "pending",
      ...(t.status === "in_progress" ? { current: true } : {}),
    })).filter(s => s.description);

    if (steps.length) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        v: 1,
        ts: Date.now(),
        cwd,
        clientSessionId: evt.session_id || null,
        steps,
      }));
      fs.renameSync(tmp, file);
    }
  }
} catch (_) { /* never fail the tool call this hook rode in on */ }
process.exit(0);
