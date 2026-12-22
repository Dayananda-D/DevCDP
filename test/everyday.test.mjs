// ─── Everyday browser test ───────────────────────────────────────────────────
// Drives a real Chrome the way browser:'everyday' does, without touching anybody's
// profile: a throwaway one on --remote-debugging-port=0, which writes the same
// DevToolsActivePort file, behind a gate that reproduces what is different about
// Chrome's "Allow remote debugging" mode — every HTTP endpoint answers 404, and every
// WebSocket is a permission prompt. Counting those sockets is the point of the test.

import assert from "assert";
import { spawn } from "child_process";
import fs   from "fs";
import http from "http";
import net  from "net";
import os   from "os";
import path from "path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "devcdp-everyday-"));
process.env.DEVCDP_REGISTRY_DIR = path.join(TMP, "registry");   // before anything reads it

const { createContext } = await import("../src/core/context.js");
const { Connection }    = await import("../src/cdp/connection.js");
const { MemoryStore }   = await import("../src/store/memory.js");
const { findChrome }    = await import("../src/cdp/launch.js");
const { readActivePort, closeEveryday, connectEveryday, isEveryday } = await import("../src/cdp/transport.js");
const { getTool, resolveArgs } = await import("../src/core/tools.js");
for (const t of ["connect", "console", "network", "dom", "interact", "debugger"]) await import(`../src/tools/${t}.js`);

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (e) { failed++; process.stdout.write(`  FAIL ${name}\n       ${e.stack}\n`); }
}
async function until(fn, what, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
}

process.stdout.write("\nDevCDP everyday-browser test\n\n");

const app = http.createServer((req, res) => {
  if (req.url === "/ping") return res.end("pong");
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><title>Shop ${req.url}</title>
    <button id="add" onclick="fetch('/ping').then(()=>{document.title='Added';console.log('added')})">Add to Cart</button>
    <button id="ask" onclick="window.answer=confirm('Delete everything?')">Delete</button>
    <button id="pop" onclick="window.open('/popup')">Open</button>`);
});
await new Promise(r => app.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${app.address().port}`;

const realDir = path.join(TMP, "real"), gateDir = path.join(TMP, "gate");
fs.mkdirSync(gateDir);
const chrome = spawn(findChrome(null, "chrome"), [
  "--remote-debugging-port=0", `--user-data-dir=${realDir}`, "--no-first-run", "--no-default-browser-check",
  ...(process.env.CI ? ["--headless=new", "--no-sandbox"] : []), `${origin}/mine`,
], { stdio: "ignore" });

let gate, ctx, sockets = 0, httpHits = 0, policy = "allow";
const live = new Set();
try {
  const real = await until(() => readActivePort(realDir), "Chrome to write DevToolsActivePort", 30000);

  gate = http.createServer((_req, res) => { httpHits++; res.statusCode = 404; res.end(); });
  gate.on("upgrade", (req, client) => {
    sockets++;
    if (policy === "deny") return client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    const connect = () => {
      const up = net.connect(real.port, "127.0.0.1", () => {
        const headers = Object.entries(req.headers).filter(([k]) => k !== "host").map(([k, v]) => `${k}: ${v}`).join("\r\n");
        up.write(`GET ${req.url} HTTP/1.1\r\nHost: 127.0.0.1:${real.port}\r\n${headers}\r\n\r\n`);
        client.pipe(up).pipe(client);
      });
      live.add(client);
      for (const [a, b] of [[client, up], [up, client]]) { a.on("error", () => {}); a.on("close", () => { live.delete(client); b.destroy(); }); }
    };
    if (policy === "slow") setTimeout(connect, 900); else connect();
  });
  await new Promise(r => gate.listen(0, "127.0.0.1", r));
  const gatePort = gate.address().port;
  fs.writeFileSync(path.join(gateDir, "DevToolsActivePort"), `${gatePort}\n${real.wsPath}`);

  ctx = createContext({ memoryDir: path.join(TMP, "memory"), everydayUserDataDir: gateDir });
  // The developer's own settings file must not decide what this test proves.
  ctx.cfg.dialogPolicy = "accept"; ctx.cfg._meta.provenance.dialogPolicy = "default";
  const home = ctx.cfg.port;
  ctx.conn = new Connection(ctx);
  ctx.memory = new MemoryStore(ctx.cfg);
  const call = async (name, raw = {}) => {
    const tool = getTool(name), args = resolveArgs(tool, raw);
    if (tool.needsClient) await ctx.conn.ensure();
    return tool.handler(args, ctx);
  };
  const fails = async (fn, pattern) => {
    const e = await fn().then(() => null, err => err);
    assert.ok(e, "should have failed");
    assert.match(`${e.code} ${e.message} ${e.hint}`, pattern);
  };

  await check("a declined prompt is reported as declined, with no retry", async () => {
    policy = "deny";
    await fails(() => call("devtools_connect", { browser: "everyday" }), /declined/);
    assert.equal(sockets, 1);
    policy = "allow";
  });

  await check("an unanswered prompt is waited on again, not asked twice", async () => {
    sockets = 0; policy = "slow";
    await fails(() => connectEveryday(ctx.cfg, { timeoutMs: 150 }), /TIMEOUT/);
    await connectEveryday(ctx.cfg);
    assert.equal(sockets, 1, "the second call must reuse the prompt already on screen");
    policy = "allow";
  });

  let connected;
  await check("connects in a new tab and leaves the user's tab alone", async () => {
    connected = await call("devtools_connect", { browser: "everyday" });
    assert.equal(connected.selectedBy, "new-tab");
    assert.equal(connected.everydayBrowser.realProfile, true);
    const { tabs } = await call("list_tabs");
    const mine = tabs.find(t => t.url === `${origin}/mine`);
    assert.ok(mine, "the user's tab should be listed");
    assert.equal(mine.claimedBy, null);
  });

  await check("navigates, clicks, and captures console and network", async () => {
    await call("page_navigate", { url: `${origin}/item` });
    await call("ui_wait_for", { selector: "#add" });
    const res = await call("ui_click", { text: "Add to Cart" });
    assert.ok(res.caused.requests?.some(r => r.url.endsWith("/ping")), JSON.stringify(res.caused));
    await until(async () => (await call("console_get_logs")).logs.some(l => l.text === "added"), "the console message");
    assert.equal((await call("console_evaluate", { expression: "document.title" })).value, "Added");
  });

  await check("breakpoints work over the shared socket", async () => {
    await call("console_evaluate", { expression: "setTimeout(function(){ var basket = 42; debugger; }, 0)" });
    const cap = await until(() => ctx.pause.capture?.frames && ctx.pause.capture, "the pause to be captured");
    assert.match(JSON.stringify(cap.frames[0].scope), /basket.*42/);
  });

  await check("'Are you sure?' is dismissed, unless a policy was chosen", async () => {
    await call("ui_click", { selector: "#ask" });
    assert.equal((await call("console_evaluate", { expression: "window.answer" })).value, false);
    ctx.cfg._meta.provenance.dialogPolicy = "a settings file";
    await call("ui_click", { selector: "#ask" });
    assert.equal((await call("console_evaluate", { expression: "window.answer" })).value, true);
    ctx.cfg._meta.provenance.dialogPolicy = "default";
  });

  await check("a tab the page opens is followed", async () => {
    await call("ui_click", { selector: "#pop" });
    await until(() => ctx.conn.followed.size === 1, "the popup to be adopted");
  });

  await check("refuses to clear real site data or swap in a logged-out browser", async () => {
    await fails(() => call("page_reload", { clear_state: true }), /UNSUPPORTED/);
    await fails(() => ctx.conn.launchOwnBrowser(), /everyday/);
  });

  await check("switches to a tab the user names", async () => {
    const res = await call("devtools_connect", { browser: "everyday", target: "url-match:/mine" });
    assert.equal(res.url, `${origin}/mine`);
    assert.equal((await call("console_evaluate", { expression: "document.title" })).value, "Shop /mine");
  });

  await check("all of that cost the user one prompt and no HTTP request", () => {
    assert.equal(sockets, 1, `opened ${sockets} sockets — each one is a permission prompt`);
    assert.equal(httpHits, 0);
  });

  await check("revoked access is named, and never re-requested in the background", async () => {
    for (const s of live) s.destroy();
    await fails(() => until(() => call("console_evaluate", { expression: "1" }).then(() => false), "never"), /WebSocket is not open|has ended/);
    ctx.conn.client = null;                       // what the dispatcher does with a dropped socket
    await fails(() => ctx.conn.ensure(), /connection to the everyday browser has ended/);
    assert.equal(sockets, 1);
  });

  await check("disconnect hangs up and cleans the page", async () => {
    await call("devtools_connect", { browser: "everyday", target: "url-match:/mine" });
    assert.equal(sockets, 2, "reconnecting is a fresh request");
    const port = ctx.conn.port;
    const res = await call("devtools_disconnect");
    assert.equal(res.everydayAccessEnded, true);
    assert.equal(res.inPageCleanup.indicatorRemoved, true);
    assert.equal(isEveryday(port), false);
    assert.equal(ctx.conn.port, home);
    await until(() => live.size === 0, "the socket to close");
  });

  await check("explains how to switch it on when nothing is listening", async () => {
    ctx.cfg.everydayUserDataDir = path.join(TMP, "absent");
    await fails(() => call("devtools_connect", { browser: "everyday" }), /chrome:\/\/inspect\/#remote-debugging/);
  });
} catch (e) {
  failed++;
  process.stdout.write(`  FAIL setup\n       ${e.stack}\n`);
} finally {
  await ctx?.conn?.detach({ quiet: true }).catch(() => {});
  await closeEveryday();
  ctx?.registry?.releaseAll();
  gate?.close(); app.close(); app.closeAllConnections?.();
  const gone = new Promise(r => chrome.once("exit", r));
  chrome.kill();
  await Promise.race([gone, new Promise(r => setTimeout(r, 5000))]);
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (_) {}
}

process.stdout.write(`\n${passed} passed, ${failed} failed\n\n`);
process.exit(failed ? 1 : 0);
