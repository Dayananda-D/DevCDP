// ─── Chrome launching ────────────────────────────────────────────────────────
// Used for browser:'new' — a session that wants a browser no one else has
// touched (F1). Each instance gets its own port and its own profile directory,
// so instances cannot share cookies, storage or a debugging socket.
//
// SEC-1: --disable-web-security is NOT passed by default. v4's launcher always
// set it, which silently made CORS bugs unreproducible in the one browser users
// were told to debug in.

import { spawn, execFileSync } from "child_process";
import fs   from "fs";
import path from "path";
import net  from "net";
import crypto from "crypto";
import CDP  from "chrome-remote-interface";
import os   from "os";
import { CODES, fail } from "../core/errors.js";
import { log } from "../core/log.js";

const CHROME_PATHS = {
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
};

// Edge is Chromium, so everything DevCDP does over the DevTools protocol works in it
// unchanged. It is a real candidate, not a curiosity: on plenty of corporate Windows
// machines it is the only browser installed.
const EDGE_PATHS = {
  win32: [
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
  darwin: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  linux: ["/usr/bin/microsoft-edge"],
};

/** The install candidates in preference order for one browser kind. Pure, for tests. */
export function browserCandidates(platform, kind = "chrome") {
  const chrome = CHROME_PATHS[platform] || [], edge = EDGE_PATHS[platform] || [];
  return kind === "edge" ? [...edge, ...chrome] : [...chrome, ...edge];
}

/**
 * Which browser the OS itself opens links in — "edge", "chrome", or null when it is
 * something else or cannot be read. Cached: the answer cannot change mid-process in
 * any way that should silently redirect where DevCDP launches.
 */
let _systemDefault;
export function systemDefaultBrowser() {
  if (_systemDefault !== undefined) return _systemDefault;
  _systemDefault = null;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("reg", [
        "query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
        "/v", "ProgId",
      ], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
      if (/MSEdgeHTM/i.test(out)) _systemDefault = "edge";
      else if (/ChromeHTML/i.test(out)) _systemDefault = "chrome";
    } else if (process.platform === "linux") {
      const out = execFileSync("xdg-settings", ["get", "default-web-browser"],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
      if (/edge/i.test(out)) _systemDefault = "edge";
      else if (/chrome|chromium/i.test(out)) _systemDefault = "chrome";
    }
    // darwin: reading LaunchServices reliably needs plist parsing; null means
    // Chrome-first, which was the behaviour before this knob existed.
  } catch (_) {}
  return _systemDefault;
}

/** "auto" resolves against the OS default; anything unrecognised means chrome-first. */
export function resolveBrowserKind(preferred = "auto") {
  if (preferred === "edge" || preferred === "chrome") return preferred;
  return systemDefaultBrowser() === "edge" ? "edge" : "chrome";
}

/**
 * Did the companion extension actually load?
 *
 * Asking is not the same as succeeding. This used to report `extensionLoaded: true`
 * whenever `--load-extension` was on the command line — but branded Google Chrome
 * ignores that switch, so the claim was false on the most common browser there is,
 * which is precisely the kind of unverified success this project exists to remove.
 *
 * Identified by manifest name: Chrome ships several bundled extensions of its own, so
 * counting `chrome-extension://` targets would say yes for any browser at all.
 */
/**
 * The id Chrome will give an unpacked extension loaded from `dir`.
 *
 * Deterministic, and worth having because the alternative was asking the extension its
 * own name — which means attaching to its service worker and evaluating inside it. A
 * manifest-v3 worker suspends when idle, so that question intermittently cannot be
 * answered at all, and "no answer" was being reported as "not loaded" and blamed on
 * branded Chrome. The id lets us recognise our extension from the target list alone.
 *
 * Chrome hashes the absolute path and maps each hex digit onto a-p. On Windows the
 * path is hashed as UTF-16, everywhere else as its UTF-8 bytes — verified against a
 * real browser rather than assumed.
 */
export function unpackedExtensionId(dir) {
  if (!dir) return null;
  const normalised = process.platform === "win32" ? path.win32.normalize(dir) : path.posix.normalize(dir);
  const bytes = process.platform === "win32" ? Buffer.from(normalised, "utf16le") : Buffer.from(normalised, "utf8");
  const hex = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);
  return [...hex].map(ch => String.fromCharCode(97 + parseInt(ch, 16))).join("");
}

/**
 * Did the companion extension actually load?
 *
 * 8s rather than 5s, because a service worker registers quickly on an idle machine and
 * not always quickly on a busy one, and the cost of guessing wrong is asymmetric:
 * success returns the instant it is seen, so a longer deadline costs nothing when the
 * extension is there.
 */
export async function verifyExtension(host, port, { expectedName = "DevCDP Session Marker", extensionDir = null, timeoutMs = 8000 } = {}) {
  const expectedId = unpackedExtensionId(extensionDir);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const found = await extensionTarget(host, port, expectedName, expectedId);
    if (found.loaded || Date.now() >= deadline) return found;
    await new Promise(r => setTimeout(r, 400));
  }
}

async function extensionTarget(host, port, expectedName, expectedId) {
  let targets = [];
  try { targets = await CDP.List({ host, port }); } catch (_) { return { loaded: false }; }

  const extensionTargets = targets.filter(t => /^chrome-extension:\/\//.test(t.url || ""));

  // The cheap, reliable answer first: is one of these targets ours? Identifying by id
  // rather than by counting keeps the original guarantee — Chrome ships bundled
  // extensions of its own, so any chrome-extension:// target would say yes for any
  // browser at all — while needing nothing from the extension itself.
  if (expectedId) {
    const mine = extensionTargets.find(t => t.url.startsWith(`chrome-extension://${expectedId}/`));
    if (mine) return { loaded: true, id: expectedId, identifiedBy: "path-derived id" };
  }

  // Fall back to asking it, for a packed install or a path we derived wrongly.
  for (const t of extensionTargets) {
    let c;
    try {
      c = await CDP({ host, port, target: t.id });
      const { result } = await c.Runtime.evaluate({
        returnByValue: true,
        expression: `(function(){ try { return JSON.stringify({ n: chrome.runtime.getManifest().name, i: chrome.runtime.id }); }
                                  catch (e) { return "{}"; } })()`,
      });
      let name = null, id = null;
      try { ({ n: name, i: id } = JSON.parse(result?.value || "{}")); } catch (_) {}
      if (name === expectedName) return { loaded: true, id, identifiedBy: "manifest name" };
    } catch (_) {
    } finally { try { if (c) await c.close(); } catch (_) {} }
  }
  return { loaded: false };
}

/** A browser that will load an unpacked extension from the command line, if one is here. */
export function findExtensionCapableChrome() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(local, "Google", "Chrome for Testing", "chrome.exe"),
    path.join(local, "ms-playwright"),                       // scanned below
    "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c)) continue;
      if (!fs.statSync(c).isDirectory()) return c;
      // Playwright keeps versioned chromium-<n> directories.
      for (const dir of fs.readdirSync(c).filter(d => /^chromium-\d+$/.test(d)).sort().reverse()) {
        for (const rel of [["chrome-win", "chrome.exe"], ["chrome-linux", "chrome"], ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"]]) {
          const exe = path.join(c, dir, ...rel);
          if (fs.existsSync(exe)) return exe;
        }
      }
    } catch (_) {}
  }
  return null;
}

export function findChrome(explicit, preferred = "auto") {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.DEVCDP_CHROME_PATH && fs.existsSync(process.env.DEVCDP_CHROME_PATH)) return process.env.DEVCDP_CHROME_PATH;
  for (const p of browserCandidates(process.platform, resolveBrowserKind(preferred))) {
    if (p && fs.existsSync(p)) return p;
  }
  fail(CODES.UNSUPPORTED, "Could not find a Chrome installation.",
    "Set DEVCDP_CHROME_PATH (or the chromePath setting) to the full path of chrome.exe — msedge.exe works too, Edge "
    + "is Chromium — or launch a browser yourself with --remote-debugging-port and use browser:'existing'.");
}

/** Is anything listening on this port? */
export function portOpen(host, port, timeout = 350) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    const done = result => { sock.destroy(); resolve(result); };
    sock.setTimeout(timeout);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error",   () => done(false));
    sock.connect(port, host);
  });
}

/**
 * Every port in the range with something listening on it — candidates for reuse.
 * Probed in parallel: the range is 21 ports and a serial scan at 350ms each would
 * add seven seconds to every connect that needs it.
 */
export async function findRunningBrowsers(host, [from, to]) {
  const ports = [];
  for (let p = from; p <= to; p++) ports.push(p);
  const open = await Promise.all(ports.map(p => portOpen(host, p)));
  return ports.filter((_, i) => open[i]);
}

/** First port in range that is neither listening nor claimed by another session. */
export async function findFreePort(host, [from, to], inUse = new Set()) {
  for (let port = from; port <= to; port++) {
    if (inUse.has(port)) continue;
    if (await portOpen(host, port)) continue;
    return port;
  }
  fail(CODES.NO_TARGET, `No free debugging port in range ${from}-${to}.`,
    "Close an unused debug Chrome window, or widen portRange in your settings file (devcdp_settings shows which one is in effect).");
}

async function waitForPort(host, port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portOpen(host, port)) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

// ─── profile cloning ─────────────────────────────────────────────────────────
// Chrome 136+ refuses remote debugging on the default profile outright, and the
// directory of a RUNNING browser cannot be handed to a second instance anyway — so
// "use my signed-in profile" has exactly one honest implementation: copy it and
// debug on the copy. Logins present at snapshot time carry over; nothing done in
// the debug browser ever flows back.

// Pure weight, no identity: caches, GPU shader blobs and crash telemetry are the
// bulk of a profile's size and carry none of its logins. Singleton* and lockfile
// name the RUNNING browser's process and must never travel into a copy.
const SNAPSHOT_SKIP = new Set([
  "Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", "DawnCache",
  "DawnGraphiteCache", "DawnWebGPUCache", "Service Worker", "Crashpad", "CrashpadMetrics",
  "Snapshots", "component_crx_cache", "Safe Browsing", "OptimizationGuide",
  "optimization_guide_model_store", "BrowserMetrics", "SingletonLock", "SingletonSocket",
  "SingletonCookie", "lockfile", "RunningChromeVersion",
]);

/**
 * Copy a user-data directory, skipping dead weight and tolerating locked files —
 * the point is to snapshot a profile WHILE the user's own browser has it open, and
 * that browser holds locks on a handful of databases. A skipped file costs a login
 * on one site; refusing the whole snapshot would cost all of them.
 */
export function snapshotProfile(src, dst, skip = SNAPSHOT_SKIP) {
  let copied = 0, skipped = 0;
  const walk = (s, d) => {
    let entries;
    try { entries = fs.readdirSync(s, { withFileTypes: true }); } catch (_) { skipped++; return; }
    fs.mkdirSync(d, { recursive: true });
    for (const e of entries) {
      if (skip.has(e.name)) { skipped++; continue; }
      const sp = path.join(s, e.name), dp = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(sp, dp);
        else if (e.isFile()) { fs.copyFileSync(sp, dp); copied++; }
        else skipped++;                            // symlinks, sockets
      } catch (_) { skipped++; }                   // locked by the running browser
    }
  };
  walk(src, dst);
  return { copied, skipped };
}

/** Where the everyday profile of this executable's browser lives, or null. */
export function defaultUserDataDir(exe = "") {
  const kind = /msedge|microsoft.edge/i.test(exe) ? "edge" : "chrome";
  const home = os.homedir();
  const candidates = {
    win32: path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
      kind === "edge" ? "Microsoft\\Edge\\User Data" : "Google\\Chrome\\User Data"),
    darwin: path.join(home, "Library", "Application Support",
      kind === "edge" ? "Microsoft Edge" : "Google/Chrome"),
    linux: path.join(home, ".config", kind === "edge" ? "microsoft-edge" : "google-chrome"),
  };
  const dir = candidates[process.platform];
  return dir && fs.existsSync(dir) ? dir : null;
}

/**
 * Launch an isolated Chrome. Detached so it outlives this MCP process — the user
 * keeps their browser if the agent goes away.
 */
export async function launchChrome({ port, cfg, url = "about:blank", host = "localhost", freshProfile = false }) {
  const exe = findChrome(cfg.chromePath, cfg.preferredBrowser);

  // chromeProfile: "isolated" (own directory per port), "clone" (a copy of your
  // everyday profile, so logins carry over), "default" (your everyday profile
  // itself — Chrome 136+ refuses this), or an explicit path. "Isolated" means
  // isolated from the user's Chrome — the directory is stable per port, so
  // localStorage, service workers and caches SURVIVE across sessions and
  // environments. freshProfile gives a directory nothing has ever touched — or,
  // in clone mode, a snapshot taken right now.
  const mode = cfg.chromeProfile || "isolated";
  const base = cfg.chromeProfileBase || path.join(os.tmpdir(), "devcdp-chrome");
  let profile = null, clone = null;
  if (mode === "clone") {
    profile = path.join(base, `clone-${port}`);
    const source = defaultUserDataDir(exe);
    const haveSnapshot = fs.existsSync(path.join(profile, "Local State"));
    if (!source) {
      log.warn("launch", "chromeProfile 'clone': no everyday profile found for this browser — launching on the empty per-port copy instead");
      clone = { source: null, snapshotted: false };
    } else if (!haveSnapshot || freshProfile) {
      const res = snapshotProfile(source, profile);
      clone = { source, snapshotted: true, ...res };
      log.info("launch", "snapshotted the everyday profile for debugging", { from: source, ...res });
    } else {
      clone = { source, snapshotted: false };      // reuse the earlier snapshot
    }
  } else if (freshProfile) {
    profile = path.join(base, `fresh-${port}-${Date.now().toString(36)}`);
  } else if (mode === "isolated") {
    profile = path.join(base, `port-${port}`);
  } else if (mode !== "default") {
    profile = path.resolve(mode);
  }
  if (profile) {
    fs.mkdirSync(profile, { recursive: true });
    // The save-password bubble is browser chrome: no CDP command can reach it, and
    // the command-line flag for it has come and gone across Chrome versions. The
    // profile preference is the documented, stable switch. Written only when the
    // profile has no Preferences yet — a cloned everyday profile, or one the user
    // has hand-tuned, is never clobbered.
    try {
      const prefFile = path.join(profile, "Default", "Preferences");
      if (!fs.existsSync(prefFile)) {
        fs.mkdirSync(path.dirname(prefFile), { recursive: true });
        fs.writeFileSync(prefFile, JSON.stringify({
          credentials_enable_service: false,
          profile: { password_manager_enabled: false },
        }));
      }
    } catch (_) {}
  }

  const args = [
    `--remote-debugging-port=${port}`,
    ...(profile ? [`--user-data-dir=${profile}`] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    // Without these, covering the browser window breaks DevCDP's clicks.
    //
    // Chrome detects when a window is fully occluded by other windows and treats its
    // tabs as hidden — and a hidden tab does not process synthesized input, so
    // Input.dispatchMouseEvent is accepted and silently does nothing. Measured: a
    // click on a full-viewport button registered zero hits with the window covered,
    // while the same element's own click() fired normally, and the page reported
    // visibilityState 'hidden'. Since the ordinary way to use this tool is to put your
    // editor in front of the browser, that made automated clicking unreliable exactly
    // when it looked like it should work.
    "--disable-backgrounding-occluded-windows",
    // ONE merged --disable-features: Chrome keeps only the last occurrence of this
    // switch, so a second --disable-features anywhere on the line silently cancels
    // the first. Translate kills the "Translate this page?" bar and
    // PasswordLeakDetection the "change your password" popup — browser chrome that
    // no CDP command can click, so the only fix is for it never to appear.
    "--disable-features=CalculateNativeWinOcclusion,Translate,PasswordLeakDetection",
    // The save-password bubble, same reason. Belt (the flag, honoured on some
    // versions) and braces (the profile preference written below, the stable switch).
    "--disable-save-password-bubble",
    // The occlusion flags stop input dying when the window is covered; these two stop
    // everything else dying when it is covered or minimised. Chrome throttles a
    // backgrounded renderer's timers and can suspend it outright, at which point every
    // CDP call hangs at 0% CPU with no timeout message — debugger_pause never pauses,
    // and the session ends in PAGE_UNRESPONSIVE until the window is raised.
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    // A debug browser must start empty.
    //
    // The isolated profile persists per port, so if the browser was killed rather than
    // closed — a test run, a machine restart, Task Manager — Chrome records a crash and
    // restores the previous session's tabs on the next launch. Two things go wrong:
    // the "Restore pages?" bubble sits over the app, and a restored tab arrives as a
    // newly created target with its opener relationship intact, so DevCDP adopted it as
    // a window the application had just opened. Observed as a phantom claim on a tab
    // that no longer had any reason to exist.
    "--no-restore-session-state",
    "--hide-crash-restore-bubble",
    "--disable-session-crashed-bubble",
    `--remote-allow-origins=http://${host}:${port}`,
  ];

  if (mode === "default") {
    log.warn("launch",
      "chromeProfile is 'default' — Chrome 136 and later refuse remote debugging on the default profile, so this may "
      + "not open. If it fails, use 'isolated' or give an explicit profile path.");
  }

  if (cfg.extensionDir && fs.existsSync(path.join(cfg.extensionDir, "manifest.json"))) {
    args.push(`--disable-extensions-except=${cfg.extensionDir}`, `--load-extension=${cfg.extensionDir}`);
  }
  if (cfg.disableWebSecurity) {
    args.push("--disable-web-security", "--disable-site-isolation-trials");
    log.warn("launch", "web security disabled by config — CORS bugs will NOT reproduce in this browser");
  }
  if (Array.isArray(cfg.chromeFlags) && cfg.chromeFlags.length) {
    args.push(...cfg.chromeFlags);
    log.info("launch", `extra flags from settings: ${cfg.chromeFlags.join(" ")}`);
  }
  args.push(url);

  log.info("launch", `starting Chrome on port ${port}`, { profile });
  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  child.unref();

  if (!await waitForPort(host, port)) {
    fail(CODES.CHROME_UNREACHABLE, `Launched Chrome but port ${port} never opened.`,
      "Another Chrome may already own this profile directory. Close all Chrome windows using it and retry.");
  }

  const requested = args.some(a => a.startsWith("--load-extension"));
  const extension = requested ? await verifyExtension(host, port, { extensionDir: cfg.extensionDir }) : { loaded: false };

  return {
    port, profile: profile || "(your default Chrome profile)",
    profileMode: mode === "clone" ? "clone" : (freshProfile ? "fresh" : mode),
    // "Isolated" was read as "fresh" in the field, and a reconnect to a new
    // environment quietly called the previous environment's API out of carried-over
    // localStorage. Say what the directory actually is.
    profilePersistent: !freshProfile,
    ...(mode === "isolated" && !freshProfile ? {
      profileNote: "This profile is persistent per port: localStorage, service workers and caches survive across "
                 + "sessions and environments. Pass fresh_profile:true to devtools_connect for one with none of that, "
                 + "or page_reload(clear_state:true) to reset the current origin.",
    } : {}),
    ...(clone ? {
      profileClone: {
        from: clone.source,
        snapshotted: clone.snapshotted,
        ...(clone.snapshotted ? { copied: clone.copied, skipped: clone.skipped } : {}),
        note: clone.source
          ? (clone.snapshotted
              ? "This browser runs on a COPY of the everyday profile, taken just now: logins present at snapshot time "
                + "carry over, nothing done here flows back, and files the running browser had locked were skipped — "
                + "some sites may still ask to sign in."
              : "This browser runs on a COPY of the everyday profile taken on an earlier launch. Pass "
                + "fresh_profile:true to devtools_connect to take a new snapshot with today's logins.")
          : "chromeProfile is 'clone' but no everyday profile was found for this browser, so the copy is empty.",
      },
    } : {}),
    executable: exe, pid: child.pid,
    extensionLoaded: extension.loaded,
    ...(requested && !extension.loaded
      ? { extensionNote: "Passed --load-extension and waited, but the extension never registered. Usually this is branded "
                       + "Google Chrome, which refuses the switch (\"not allowed in Google Chrome, ignoring\", from its own log) "
                       + "and does not expose Extensions.loadUnpacked over the debugging port. Install it once by hand from "
                       + "chrome://extensions (Developer mode → Load unpacked); this profile is persistent, so it stays. "
                       + "Chromium and Chrome for Testing load it automatically." }
      : {}),
    webSecurityDisabled: !!cfg.disableWebSecurity,
    extraFlags: cfg.chromeFlags?.length ? cfg.chromeFlags : undefined,
  };
}
