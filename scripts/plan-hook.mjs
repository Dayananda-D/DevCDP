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
//   { "hooks": { "PostToolUse": [ { "matcher": "TodoWrite|update_plan|mcp__ccd_turn__update_plan", "hooks": [
//       { "type": "command", "command": "node \"<path-to>/scripts/plan-hook.mjs\"" } ] } ] } }
//
// The matcher names every plan tool Claude Code has shipped: TodoWrite (older
// versions) and update_plan (newer ones, where the plan arrives as tool_input.items
// — or as {advance:true}, whose resolved position only the response text carries).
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

/** The hook's half of planFileFor in src/tools/session.js — keep the two in sync. */
function fileFor(cwd) {
  const key = crypto.createHash("sha1").update(cwd.toLowerCase()).digest("hex").slice(0, 16);
  const dir = process.env.DEVCDP_PLANS_DIR || path.join(os.homedir(), ".devcdp", "plans");
  return { dir, file: path.join(dir, `${key}.json`) };
}

function writePlan(dir, file, body) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body));
  fs.renameSync(tmp, file);
}

/** A hook event's tool_response is a string, {text}, or MCP {content:[{text}]}. */
function responseText(r) {
  if (typeof r === "string") return r;
  if (!r || typeof r !== "object") return "";
  if (typeof r.text === "string") return r.text;
  if (Array.isArray(r.content)) return r.content.map(c => c?.text || "").join(" ");
  return "";
}

try {
  // Strip a UTF-8 BOM: some shells (Windows PowerShell among them) prepend one
  // when piping, and JSON.parse refuses it.
  const raw = fs.readFileSync(0, "utf8").replace(/^﻿/, "");
  const evt = JSON.parse(raw || "{}");

  // Claude Code's TodoWrite: tool_input.todos = [{ content, status, activeForm }].
  // Its successor (update_plan): tool_input.items = [{ content, status }].
  // Other clients with a similar plan tool can map here too.
  const todos = evt?.tool_input?.todos ?? evt?.tool_input?.items;
  const cwd = path.resolve(evt.cwd || process.cwd());
  const { dir, file } = fileFor(cwd);

  if (Array.isArray(todos) && todos.length) {
    const steps = todos.map((t, i) => ({
      id: `t${i + 1}`,
      description: String(t.content || t.activeForm || "").slice(0, 300),
      status: t.status === "completed" ? "done" : "pending",
      ...(t.status === "in_progress" ? { current: true } : {}),
    })).filter(s => s.description);

    if (steps.length) {
      writePlan(dir, file, {
        v: 1,
        ts: Date.now(),
        cwd,
        clientSessionId: evt.session_id || null,
        steps,
      });
    }
  } else {
    // update_plan's incremental calls ({advance:true} and friends) carry no items;
    // the resolved position lives only in the response text — "Plan updated:
    // step 2 of 5 is in progress." Merge it into the plan stored earlier.
    const m = responseText(evt?.tool_response).match(/step (\d+) of (\d+)/i);
    if (m) {
      let plan;
      try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { plan = null; }
      const steps = plan && Array.isArray(plan.steps) ? plan.steps : null;
      if (steps && steps.length === Number(m[2])) {
        // "step N of M" fully determines the state: everything before N is done.
        const current = Number(m[1]) - 1;
        plan.steps = steps.map((s, i) => {
          const step = { ...s, status: i < current ? "done" : "pending" };
          if (i === current) step.current = true; else delete step.current;
          return step;
        });
        plan.ts = Date.now();
        writePlan(dir, file, plan);
      }
    }
  }
} catch (_) { /* never fail the tool call this hook rode in on */ }
process.exit(0);
