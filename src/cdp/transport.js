// ─── CDP transport: debug browsers and the everyday browser ──────────────────
// DevCDP used to require a browser started with --remote-debugging-port, which Chrome
// 136+ refuses on the profile people actually use. Chrome 144+ has a supported way in:
// the user turns on "Allow remote debugging" at chrome://inspect/#remote-debugging, and
// Chrome listens from then on. Two things about that mode break an ordinary client:
//
//   • /json/list, /json/version and /json/protocol answer 404. The only way to find the
//     endpoint is the DevToolsActivePort file in the browser's user-data directory.
//   • Every WebSocket asks the user for permission. DevCDP opens one per tab, one per
//     visibility probe and one for the tab watcher — that would be a prompt storm.
//
// So an everyday browser gets exactly ONE socket, and each "connection" to a tab is a
// flattened CDP session on it. The functions below look like their chrome-remote-interface
// counterparts, so callers do not care which kind of browser they are talking to.
//
// Only connectEveryday() ever opens that socket. Nothing in the background may, because
// a permission prompt the user did not just ask for is indistinguishable from an attack.

import CDP  from "chrome-remote-interface";
import fs   from "fs";
import os   from "os";
import path from "path";
import { CODES, DevCdpError, fail } from "../core/errors.js";
import { log } from "../core/log.js";
import { defaultUserDataDir, findChrome, portOpen } from "./launch.js";

const LOOPBACK = "127.0.0.1";
export const APPROVAL_TIMEOUT_MS = 60_000;

const HOW_TO_ENABLE =
  "In the browser you normally use (Chrome 144 or later), open chrome://inspect/#remote-debugging and turn on "
  + "\"Allow remote debugging for this browser instance\" (edge://inspect in Edge). Then call "
  + "devtools_connect(browser:'everyday') again and click Allow when the browser asks.";

/** port → { root, open, pending, sessions: Map<sessionId, SessionClient>, name } */
const everyday = new Map();

export const isEveryday     = port => everyday.has(port);
export const isEverydayOpen = port => everyday.get(port)?.open === true;

// ── discovery ────────────────────────────────────────────────────────────────

/** Parse DevToolsActivePort: the port on line one, the browser socket path on line two. */
export function readActivePort(userDataDir) {
  try {
    const [p, wsPath] = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split(/\r?\n/);
    const port = Number(p);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!/^\/devtools\/browser\/[\w-]+$/.test((wsPath || "").trim())) return null;
    return { port, wsPath: wsPath.trim(), userDataDir };
  } catch (_) { return null; }
}

/** User-data directories worth looking in, the preferred browser's first. */
function everydayDirs(cfg = {}) {
  if (cfg.everydayUserDataDir) return [cfg.everydayUserDataDir];
  let preferred = "";
  try { preferred = findChrome(cfg.chromePath, cfg.preferredBrowser); } catch (_) {}
  return [...new Set([preferred, "chrome", "msedge"].map(exe => defaultUserDataDir(exe)).filter(Boolean))];
}

/** Everyday browsers that are running with remote debugging allowed. Opens no CDP connection. */
export async function findEveryday(cfg = {}) {
  const found = everydayDirs(cfg).map(readActivePort).filter(Boolean);
  // The file outlives a browser that crashed, so it proves nothing without a listener.
  const alive = await Promise.all(found.map(e => portOpen(LOOPBACK, e.port)));
  return found.filter((_, i) => alive[i]);
}

// ── the one shared socket ────────────────────────────────────────────────────

/**
 * Connect to the user's own running browser and return its port. Reuses the open
 * socket if there is one; otherwise the browser asks the user to allow it.
 */
export async function connectEveryday(cfg = {}, { timeoutMs = APPROVAL_TIMEOUT_MS } = {}) {
  const [endpoint] = await findEveryday(cfg);
  if (!endpoint) {
    fail(CODES.CHROME_UNREACHABLE,
      "No running everyday browser is accepting remote debugging.",
      HOW_TO_ENABLE, { lookedIn: everydayDirs(cfg) });
  }

  const { port, wsPath, userDataDir } = endpoint;
  let entry = everyday.get(port);
  if (entry?.open) return { port, userDataDir, product: entry.product };

  // A prompt that is still on screen is waited on again, not asked a second time.
  if (!entry?.pending) {
    entry = { root: null, open: false, sessions: new Map(), product: null, pending: null };
    everyday.set(port, entry);
    const mine = entry;
    mine.pending = CDP({ target: `ws://${LOOPBACK}:${port}${wsPath}`, local: true })
      .then(root => adoptRoot(port, mine, root))
      .finally(() => { mine.pending = null; });
    mine.pending.catch(() => {});       // a late refusal, after we stopped waiting, is not a crash
  }

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DevCdpError(CODES.TIMEOUT,
      `Nobody answered the browser's permission prompt within ${Math.round(timeoutMs / 1000)}s.`,
      "Ask the user to click Allow in their browser, then call devtools_connect(browser:'everyday') again — the same "
      + "prompt is still waiting.")), timeoutMs);
  });
  try {
    await Promise.race([entry.pending, timeout]);
  } catch (e) {
    if (e instanceof DevCdpError) throw e;
    everyday.delete(port);
    if (/40[13]|ECONNRESET|socket hang up|closed/i.test(e.message || "")) {
      fail(CODES.CHROME_UNREACHABLE, "The browser refused the debugging connection.",
        "The permission prompt was declined, or remote debugging was switched off. Do not retry unless the user asks "
        + "for it. " + HOW_TO_ENABLE, { cause: e.message });
    }
    fail(CODES.CHROME_UNREACHABLE, `Could not connect to the everyday browser: ${e.message}`, HOW_TO_ENABLE);
  } finally { clearTimeout(timer); }

  return { port, userDataDir, product: entry.product };
}

async function adoptRoot(port, entry, root) {
  // closeEveryday() ran while the prompt was up: the approval is no longer wanted.
  if (everyday.get(port) !== entry) { await root.close().catch(() => {}); throw new Error("connection closed"); }

  entry.root = root;
  entry.open = true;
  root.on("event", ({ method, params, sessionId }) => {
    if (method === "Target.detachedFromTarget") entry.sessions.get(params.sessionId)?._end();
    if (sessionId) entry.sessions.get(sessionId)?._emit(method, params);
    else for (const s of [...entry.sessions.values()]) if (!s.sessionId) s._emit(method, params);
  });
  root.on("disconnect", () => {
    entry.open = false;
    log.warn("transport", "the everyday browser closed the debugging connection");
    for (const s of [...entry.sessions.values()]) s._end();
  });
  try { entry.product = (await root.send("Browser.getVersion")).product || null; } catch (_) {}
  log.info("transport", "connected to the everyday browser", { port, product: entry.product });
}

/** Hang up, so nothing keeps access to the user's browser once the work is done. */
export async function closeEveryday() {
  for (const [port, entry] of [...everyday]) {
    everyday.delete(port);
    for (const s of [...entry.sessions.values()]) s._end();
    try { await entry.root?.close(); } catch (_) {}
  }
}

const accessEnded = () => fail(CODES.CHROME_UNREACHABLE, "The connection to the everyday browser has ended.",
  "The browser was closed, or the user stopped the debugging session from its banner. Call "
  + "devtools_connect(browser:'everyday') to ask for access again.");

function openEntry(port) {
  const entry = everyday.get(port);
  return entry?.open ? entry : accessEnded();
}

/** A socket-level failure, as opposed to the browser answering with an error. */
const isSocketError = e => /^E[A-Z]+$/.test(e?.code || "") || /^WebSocket /.test(e?.message || "");

/** A browser-level command. Says so plainly when the browser has just hung up. */
async function askBrowser(entry, method, params) {
  try { return await entry.root.send(method, params); }
  catch (e) {
    // The write can fail before the close event arrives, while `open` is still true.
    if (isSocketError(e)) accessEnded();
    throw e;
  }
}

// ── a session that looks like a chrome-remote-interface client ───────────────

// A tab's own session may not manage other targets, so these go to the browser.
const BROWSER_DOMAINS = new Set(["Target", "Browser"]);

class SessionClient {
  constructor(entry, sessionId) {
    this.entry = entry;
    this.sessionId = sessionId;                 // null: the browser itself
    this.key = sessionId || Symbol("browser");
    this.handlers = new Map();
    this.inFlight = new Set();
    this.ended = false;
    entry.sessions.set(this.key, this);
  }

  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
    return () => this.handlers.get(event)?.delete(fn);
  }

  _emit(event, params) {
    for (const fn of [...(this.handlers.get(event) || [])]) {
      try { Promise.resolve(fn(params)).catch(e => log.debug("transport", `${event} handler: ${e.message}`)); }
      catch (e) { log.debug("transport", `${event} handler: ${e.message}`); }
    }
  }

  send(method, params = {}) {
    // Worded as chrome-remote-interface words it: the dispatcher recognises a dropped
    // connection by this text.
    if (this.ended) return Promise.reject(new Error("WebSocket is not open: this session has ended"));
    const toBrowser = !this.sessionId || BROWSER_DOMAINS.has(method.split(".")[0]);
    return new Promise((resolve, reject) => {
      // Chrome never answers a command whose tab closed under it, so _end() has to.
      this.inFlight.add(reject);
      const done = settle => v => { this.inFlight.delete(reject); settle(v); };
      const sent = toBrowser
        ? this.entry.root.send(method, params)
        : this.entry.root.send(method, params, this.sessionId);
      // A write that loses the race with the hang-up fails with a raw socket error.
      sent.then(done(resolve), done(e => reject(isSocketError(e)
        ? new Error(`WebSocket is not open: ${e.message}`) : e)));
    });
  }

  _end() {
    if (this.ended) return;
    this.ended = true;
    this.entry.sessions.delete(this.key);
    for (const reject of this.inFlight) reject(new Error("WebSocket is not open: this session has ended"));
    this.inFlight.clear();
    this._emit("disconnect");
    this.handlers.clear();
  }

  async close() {
    if (this.ended) return;
    this.handlers.delete("disconnect");         // as in chrome-remote-interface: our own close is not a drop
    const { sessionId, entry } = this;
    this._end();
    if (sessionId && entry.open) {
      try { await entry.root.send("Target.detachFromTarget", { sessionId }); } catch (_) {}
    }
  }
}

/** Adds client.Domain.command(params) and client.Domain.event(handler). */
function withDomains(session) {
  const domains = new Map();
  return new Proxy(session, {
    get(target, prop) {
      if (typeof prop !== "string" || !/^[A-Z]/.test(prop)) {
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      }
      if (!domains.has(prop)) {
        domains.set(prop, new Proxy({}, {
          get: (_, name) => typeof name !== "string" ? undefined
            : arg => typeof arg === "function" ? target.on(`${prop}.${name}`, arg) : target.send(`${prop}.${name}`, arg),
        }));
      }
      return domains.get(prop);
    },
  });
}

// ── drop-in replacements for CDP(), CDP.List() and CDP.Version() ─────────────

export async function cdpConnect({ host, port, target }) {
  if (!isEveryday(port)) return CDP({ host, port, ...(target ? { target } : {}) });
  const entry = openEntry(port);
  if (!target) return withDomains(new SessionClient(entry, null));
  const { sessionId } = await askBrowser(entry, "Target.attachToTarget", { targetId: target, flatten: true });
  return withDomains(new SessionClient(entry, sessionId));
}

export async function cdpList({ host, port }) {
  if (!isEveryday(port)) return CDP.List({ host, port });
  const { targetInfos } = await askBrowser(openEntry(port), "Target.getTargets");
  return targetInfos.map(t => ({ id: t.targetId, type: t.type, url: t.url, title: t.title }));
}

export async function cdpVersion({ host, port }) {
  if (!isEveryday(port)) return CDP.Version({ host, port });
  const v = await askBrowser(openEntry(port), "Browser.getVersion");
  return { Browser: v.product, "Protocol-Version": v.protocolVersion };
}
