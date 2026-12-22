// ─── Connection tools ────────────────────────────────────────────────────────

import { defineTool, listTools } from "../core/tools.js";
import { listPageTargets, probeVisibility, browserVersion } from "../cdp/targets.js";
import { liveClaims, liveBrowsers, portsInUse } from "../cdp/registry.js";
import { launchChrome, findFreePort, findRunningBrowsers, portOpen, findExtensionCapableChrome } from "../cdp/launch.js";
import { connectEveryday, closeEveryday, findEveryday, isEveryday, isEverydayOpen, APPROVAL_TIMEOUT_MS } from "../cdp/transport.js";
import { CODES, fail } from "../core/errors.js";

/**
 * Pages where Chrome does not allow extension content scripts, so the marker cannot be
 * read and grouping is impossible by design rather than by fault.
 */
const cannotRunExtensions = url =>
  !url || /^(about:|chrome:|chrome-extension:|devtools:|edge:|view-source:)/i.test(String(url));

// Scanning the disk on every status call would be wasteful, and the answer cannot
// change while the process lives.
let _capable;
const extensionCapableChrome = () => {
  if (_capable === undefined) { try { _capable = findExtensionCapableChrome(); } catch (_) { _capable = null; } }
  return _capable;
};

defineTool({
  name: "devtools_connect",
  destructive: false, openWorld: true,
  description:
    "Attach to a Chrome tab over the DevTools Protocol and start observing it (console, network, DOM, debugger). "
    + "Claims the tab so no other DevCDP session can drive it, marks it visibly in the browser, and reports what "
    + "was loaded before we attached. Call this once at the start of a debugging session. "
    + "ALWAYS pass session_name (your conversation title, e.g. 'Fix login bug') and goal (what the user asked you to do) "
    + "so the activity panel shows the right context immediately — the user is watching it. "
    + "When the user wants their own, signed-in browser, pass browser:'everyday'.",
  needsClient: false,
  // Has to outlast a person finding and clicking the browser's permission prompt.
  deadlineFor: (args, ctx) => args.browser === "everyday"
    ? APPROVAL_TIMEOUT_MS + ctx.cfg.toolTimeoutMs : ctx.cfg.toolTimeoutMs,
  args: {
    host:   { type: "string",  description: "Chrome host.", default: "localhost" },
    port:   { type: "number",  description:
      "Chrome remote-debugging port. Omitted, it reuses this session's last port, else the port setting (9222) — "
      + "and if that is dead it attaches to any debug browser already running in portRange rather than failing "
      + "(reuseExistingBrowser setting). On a machine running several debug Chromes, pass it explicitly." },
    target: { type: "string",  description:
      "'visible' (the tab on screen) | 'url-match:<substring>' | 'index:<n>' from list_tabs | 'new' | a URL substring. "
      + "Default 'visible' — except in the everyday browser, where it is 'new' so the user's own tabs are left alone." },
    browser: { type: "string", description:
      "'new' gives this session a browser of its own: an idle debug browser left by an earlier session is adopted "
      + "when one is running (reuseExistingBrowser setting, on by default), otherwise a separate isolated Chrome is "
      + "launched on the next free port. Pass fresh_profile:true when it must be a pristine, newly launched browser. "
      + "'everyday' is the browser the user normally uses, with their real logins: use it only when they ask for it. "
      + "It needs Chrome 144+ with remote debugging allowed at chrome://inspect/#remote-debugging, and the user must "
      + "click Allow — tell them before calling. Actions there are real.",
      enum: ["existing", "new", "everyday"], default: "existing" },
    fresh_profile: { type: "boolean", description:
      "With browser:'new': use a brand-new empty profile instead of the persistent per-port one — no carried-over "
      + "localStorage, service workers or caches from previous runs.", default: false },
    allow_new_tab: { type: "boolean", description:
      "If every tab is already claimed by another session, open a new one instead of failing.", default: true },
    window: { type: "string", description:
      "'new' gives this session its own browser window — the fallback when Chrome tab groups are unavailable.",
      enum: ["current", "new"], default: "current" },
    session_name: { type: "string", description:
      "REQUIRED in practice: your conversation or session title (e.g. 'Fix login bug'). "
      + "Shown as the session name in the activity panel the user is watching. Always pass this." },
    session_topic: { type: "string", description:
      "One sentence describing what you are doing right now. Shown below the session name." },
    goal: { type: "string", description:
      "REQUIRED in practice: what the user asked you to do, verbatim or summarised. "
      + "Shown in the Goal section of the panel. Always pass this." },
  },
  async handler(args, ctx) {
    const host = args.host;
    // No silent 9222: an omitted port reuses this session's last one, and the reply
    // below always says which browser was actually attached.
    const lastPort = isEveryday(ctx.conn.port) && !isEverydayOpen(ctx.conn.port) ? null : ctx.conn.port;
    let port = args.port ?? lastPort ?? ctx.cfg.port ?? 9222;
    const portDefaulted = args.port == null && args.browser === "existing";
    let launched = null, adopted = null, reusedFrom = null;

    // A second connect displaces whatever this session already holds. That is how one
    // agent silently voids another's work when several share this MCP session.
    const previous = ctx.conn.targetId
      ? { targetId: ctx.conn.targetId, port: ctx.conn.port || undefined }
      : null;

    if (args.browser === "everyday") {
      if (args.port != null || args.fresh_profile) {
        fail(CODES.BAD_ARGS, "browser:'everyday' finds the running browser itself; port and fresh_profile do not apply.",
          "Drop them, or use browser:'new' for a separate browser.");
      }
      ({ port } = await connectEveryday(ctx.cfg));
    } else if (args.browser === "new") {
      // "A browser of this session's own" does not have to mean "a new process". A
      // debug browser left behind by an ended session is already running, costs
      // nothing to adopt, and was the reason machines accumulated one Chrome per
      // conversation. fresh_profile is an explicit ask for a pristine browser, so it
      // always launches; reuseExistingBrowser:false restores always-launch.
      if (ctx.cfg.reuseExistingBrowser && !args.fresh_profile) {
        const inUse = portsInUse();     // live sessions' claims and launches — not ours to take
        for (const p of await findRunningBrowsers(host, ctx.cfg.portRange)) {
          if (inUse.has(p)) continue;
          const reachable = await listPageTargets(host, p).then(() => true, () => false);
          if (reachable) { adopted = p; break; }
        }
      }
      if (adopted != null) {
        port = adopted;
        ctx.registry.registerBrowser(port, { adopted: true });
      } else {
        port = await findFreePort(host, ctx.cfg.portRange, portsInUse());
        launched = await launchChrome({ port, cfg: ctx.cfg, freshProfile: args.fresh_profile });
        // Recorded so sessions_list can attribute it and so no other session picks this
        // port while Chrome is still starting. Released, never closed, when we exit.
        ctx.registry.registerBrowser(port, {
          pid: launched.pid, executable: launched.executable, profile: launched.profile,
        });
      }
    } else if (args.fresh_profile) {
      fail(CODES.BAD_ARGS, "fresh_profile only applies with browser:'new'.",
        "An existing browser already has its profile; pass browser:'new' to launch one on a fresh profile.");
    } else if (portDefaulted && ctx.cfg.reuseExistingBrowser && !isEveryday(port)
        && (!(await portOpen(host, port)) || (await findEveryday(ctx.cfg)).some(b => b.port === port))) {
      // (An everyday browser on the default port counts as dead: it was not asked for.)
      // The defaulted port is dead, but another debug browser may well be running —
      // the restart-heavy workflow this serves: the editor reloads, the old Chrome
      // stays open, and failing with CHROME_UNREACHABLE while it sits there is what
      // made every reconnect launch yet another browser. An explicitly passed port is
      // never second-guessed.
      const claims = liveClaims();
      let withFreeTab = null, anyReachable = null;
      for (const p of await findRunningBrowsers(host, ctx.cfg.portRange)) {
        const tabs = await listPageTargets(host, p).catch(() => null);
        if (!tabs || !tabs.length) continue;
        anyReachable ??= p;
        const claimed = new Set(claims.filter(cl => cl.port === p).map(cl => cl.targetId));
        if (tabs.some(t => !claimed.has(t.id))) { withFreeTab = p; break; }
      }
      const chosen = withFreeTab ?? anyReachable;
      if (chosen != null) { reusedFrom = port; port = chosen; }
      // Nothing running anywhere: fall through, and attach() reports CHROME_UNREACHABLE
      // with its usual hints (browser:'new', debug-chrome.bat).
    }

    const everyday = isEveryday(port);
    const info = await ctx.conn.attach({
      host, port,
      target: args.target ?? (everyday ? "new" : "visible"),
      allowNewTab: args.allow_new_tab,
      newWindow: args.window === "new",
    });

    // Moved on to another browser: give up access to the user's own.
    if (!everyday) await closeEveryday();

    // Reset session and pre-populate the panel in one pass. Caller identity is
    // preserved — it comes from the MCP client and doesn't change between tabs.
    Object.assign(ctx.session, {
      active: true,
      sessionName: args.session_name?.trim() || ctx.caller.displayName || ctx.caller.name || null,
      topic:       args.session_topic?.trim() || ctx.caller.topic || ctx.caller.displayName || null,
      goal:        args.goal?.trim() || (info.title ? `Connected to: ${info.title}` : (info.url ? `Connected to: ${info.url}` : null)),
      expectation: null, sessionId: null, steps: [], currentStepIdx: -1, pendingAsk: null, tools: [],
    });
    await ctx.conn.setBadge(ctx.session.sessionName || "DevCDP", null).catch(() => {});

    // attach() escalates on its own when every tab is claimed, and rung 2 of that
    // ladder launches a browser — so the browser we end up in is not necessarily the
    // one we were asked for.
    const escalated = !launched && ctx.conn.launchedBrowser;

    // Say which browser answered — on a machine running several debug Chromes, a
    // defaulted port attaches somewhere and looks completely healthy.
    const version = await browserVersion(host, ctx.conn.port || port);
    const otherPorts = [...portsInUse()].filter(p => p !== (ctx.conn.port || port));

    // A page already controlled by a service worker can boot happily on yesterday's
    // bundle and read as a valid PASS — worth one line at the moment of attach.
    const swControlled = (await ctx.conn.evalQuiet(
      "String(!!(navigator.serviceWorker && navigator.serviceWorker.controller))", 1500).catch(() => null)) === "true";

    return {
      connected: true,
      ...info,
      attachedBrowser: { host, port: ctx.conn.port || port, ...(version?.product ? { product: version.product } : {}) },
      ...(everyday ? {
        everydayBrowser: {
          realProfile: true,
          note: "This is the user's own browser with their real accounts, so anything you submit, buy, send or delete is "
              + "real. Stay in this tab, confirm before anything irreversible, and call devtools_disconnect when done — "
              + "that ends the access, and the next connect asks the user again.",
        },
      } : {}),
      ...(portDefaulted && otherPorts.length ? {
        portNote: `No port was given, so ${ctx.conn.port || port} was used — but other DevCDP sessions hold browsers on `
                + `port(s) ${otherPorts.join(", ")}. Pass port: explicitly if you meant one of those.`,
      } : {}),
      ...(previous && previous.targetId !== ctx.conn.targetId ? {
        switchedFrom: previous,
        warning: "This session was already attached to another tab — that claim was just released. If a second agent "
               + "shares this MCP session, its work on the previous tab is now void: run parallel agents against "
               + "separate MCP server instances, or coordinate with the session_agent_* lease tools.",
      } : {}),
      ...(swControlled ? {
        serviceWorker: {
          controlsPage: true,
          note: "A service worker controls this page, so what loaded may be served from its cache rather than the "
              + "network — a redeploy can leave this page on a stale bundle that looks healthy. If freshness matters, "
              + "page_reload(clear_state:true) unregisters it and clears the origin's caches first.",
        },
      } : {}),
      ...(launched || escalated ? { launchedBrowser: launched || ctx.conn.launchedBrowser } : {}),
      ...(adopted != null ? {
        adoptedBrowser: {
          port: adopted,
          note: "An idle debug browser left by an earlier session was adopted instead of launching a new one "
              + "(reuseExistingBrowser). Pass fresh_profile:true for a pristine browser, or set "
              + "reuseExistingBrowser:false in settings to always launch.",
        },
      } : {}),
      ...(reusedFrom != null ? {
        reusedBrowser: {
          port: ctx.conn.port || port,
          insteadOf: reusedFrom,
          note: `Port ${reusedFrom} was not reachable, so the already-running debug browser on port `
              + `${ctx.conn.port || port} was attached instead (reuseExistingBrowser). Pass port: explicitly to pin `
              + "one, or set reuseExistingBrowser:false in settings to fail fast instead.",
        },
      } : {}),
      ...(escalated ? { note: `Every tab on port ${port} was claimed, so this session launched its own browser on `
                            + `port ${ctx.conn.port}.` } : {}),
      next: (args.session_name && args.goal)
        ? "Panel is populated. Call session_start when you have an ordered investigation plan with steps."
        : "Call session_identify NOW with your conversation title (session_name) and goal — no steps required. "
        + "This fills the DevCDP activity panel the user is watching. "
        + "Then continue your work. Call session_start later when you have an ordered investigation plan with steps.",
    };
  },
});

defineTool({
  name: "devtools_status",
  readOnly: true, openWorld: true,
  description:
    "Connection health and buffer accounting: which tab is attached, how many console/network/script entries are "
    + "held, whether the debugger is paused, and whether anything has been evicted from the buffers.",
  needsClient: false,
  async handler(_args, ctx) {
    const conn = ctx.conn;
    if (!conn.connected) {
      return {
        connected: false,
        lastTarget: conn.targetId || null,
        hint: "Call devtools_connect. Chrome must be running with --remote-debugging-port=9222.",
      };
    }

    // Bounded, and a stall is reported rather than hanging devtools_status —
    // which is the one tool you reach for when things are wrong. Crucially the
    // page probe is NOT auto-recovered: this tool's job is to tell you the truth
    // about the page, not to change it. And once one probe stalls, the rest are
    // skipped — three sequential timeouts made the diagnostic tool take 8.5s.
    let page = {}, pageStalled = false;
    try {
      const res = await conn.eval(
        `JSON.stringify({url:location.href,title:document.title,readyState:document.readyState,
                         sw:!!(navigator.serviceWorker&&navigator.serviceWorker.controller)})`,
        { timeoutMs: 2500, recover: false, label: "status probe" });
      page = JSON.parse(res?.result?.value || "{}");
    } catch (_) { pageStalled = true; }

    const groupingProbe = (async () => {
      // F2 — the companion extension writes the group id back into the DOM, so we
      // can report whether the tab really is grouped rather than assuming it.
      let grouping = { grouped: false, unknown: pageStalled || undefined };
      if (pageStalled) return grouping;
      try {
      const gRaw = await conn.evalQuiet(
        `JSON.stringify({g:document.documentElement.getAttribute('data-devcdp-group'),
                         c:document.documentElement.getAttribute('data-devcdp-group-color'),
                         e:document.documentElement.getAttribute('data-devcdp-group-error'),
                         m:document.documentElement.getAttribute('data-devcdp-session')})`, 3000);
      const g = JSON.parse(gRaw || "{}");
      grouping = {
        grouped: g.g != null,
        groupId: g.g != null ? Number(g.g) : null,
        color: g.c || null,
        markerPresent: !!g.m,
        // Three different reasons a tab is not grouped, which used to produce one
        // message — and usually the wrong one. A page that cannot run a content script
        // at all is the first thing to rule out: extensions are not permitted on
        // about:blank or chrome:// pages, so nothing can read the marker there.
        ...(g.m && g.g == null && cannotRunExtensions(page.url)
          ? { note: `This page (${page.url}) cannot run an extension content script, so it cannot be grouped.`,
              fix: "Nothing to fix — the tab joins a group by itself as soon as it loads a real page." }
          : {}),

        // An installed extension that failed is a different problem from no extension,
        // and telling them apart is the difference between a useful message and a
        // confident wrong one.
        ...(g.m && g.g == null && g.e && !cannotRunExtensions(page.url)
          ? { note: "The companion extension IS installed and tried to group this tab, but Chrome refused.",
              extensionError: g.e,
              fix: "This is a fault in the extension or a Chrome restriction, not a missing install. Reload it at "
                 + "chrome://extensions and check its service-worker console for the full error." }
          : {}),
        ...(g.m && g.g == null && !g.e && !cannotRunExtensions(page.url)
          ? { note: "Tab is marked but not grouped — the companion extension is not installed in this Chrome profile.",
              why: "Branded Google Chrome refuses --load-extension and does not expose Extensions.loadUnpacked over the "
                 + "debugging port, so an extension cannot be installed programmatically. Its own log says "
                 + "\"not allowed in Google Chrome, ignoring\".",
              fix: `One time, in this browser: chrome://extensions → Developer mode → Load unpacked → select ${ctx.cfg.extensionDir || "<install>/extension"}. `
                 + "The debug profile is persistent, so it stays installed after that — and both debug-chrome.bat and "
                 + "DevCDP's own launcher use the same profile, so it applies to both.",
              ...(extensionCapableChrome()
                ? { alternative: `No manual step at all: set chromePath to ${extensionCapableChrome()} in your settings. `
                               + "That build allows the switch, so the extension loads on its own and grouping just works." }
                : { alternative: "Chromium and Chrome for Testing allow the switch, so the extension loads on its own there." }),
              meanwhile: "Grouping is the only thing missing. The edge border, the identity chip and window:'new' all work without it." }
          : {}),
      };
      } catch (_) {}
      return grouping;
    })();
    const [agent, grouping] = await Promise.all([
      pageStalled ? Promise.resolve(null) : conn.agentReport(),
      groupingProbe,
    ]);

    return {
      connected: true,
      ...(pageStalled
        ? { pageResponsive: false,
            warning: "The page did not answer a trivial evaluation in 2.5s — its main thread is blocked, most likely an "
                   + "infinite loop or a long synchronous task. Console, network, sources and the debugger all still "
                   + "work. Call page_interrupt to abort the running script; reloading will not free it." }
        : { pageResponsive: true }),
      tabGrouping: grouping,
      ...(page.sw ? {
        serviceWorker: {
          controlsPage: true,
          note: "A service worker controls this page — content may come from its cache, not the network. "
              + "page_reload(clear_state:true) resets it when freshness matters.",
        },
      } : {}),
      target: { id: conn.targetId, url: page.url, title: page.title, readyState: page.readyState },
      attachedAt: conn.attachedAt,
      ...(conn.followed?.size
        ? { tabsAppOpened: conn.followedTabs(),
            note: "The app opened these tabs. They are marked and held for this session; switch with devtools_connect to debug inside one." }
        : {}),
      session: { id: ctx.sessionId, number: ctx.registry.sessionNumber, label: conn.agentCfg?.label || null },
      buffers: {
        console: ctx.consoleBuf().stats(),
        network: ctx.network.stats(),
        mutations: ctx.mutations.stats(),
        scripts: { count: ctx.scripts.size, withSourceMaps: [...ctx.scripts.values()].filter(s => s.hasSourceMap).length },
      },
      debugger: {
        paused: ctx.pause.active,
        breakpoints: ctx.desired.breakpoints.size,
        unbound: [...ctx.desired.breakpoints.values()].filter(b => !b.bound).length,
      },
      inPageAgent: agent
        ? { installed: Object.values(agent.installed || {}).every(Boolean) ? "all features" : agent.installed }
        : { installed: false, warning: "Not reporting — mutations, dialog events and the indicator are unavailable." },
    };
  },
});

defineTool({
  name: "devtools_disconnect",
  destructive: false, idempotent: true, openWorld: true,
  description:
    "Detach cleanly: resume the page if it is paused at a breakpoint, remove every breakpoint we set, remove the "
    + "in-page badge, and release the tab claim so another session can use it. Always call this when you are done.",
  needsClient: false,
  async handler(_args, ctx) {
    if (!ctx.conn.connected && !ctx.conn.targetId) return { disconnected: false, note: "Nothing was attached." };
    const target = ctx.conn.targetId;
    await ctx.conn.detach({ release: true });
    const cleanup = ctx.conn.lastTeardown;
    const wasEveryday = ctx.conn.everyday;
    if (wasEveryday) { await closeEveryday(); ctx.conn.port = ctx.cfg.port; }
    return {
      disconnected: true,
      ...(wasEveryday ? { everydayAccessEnded: true } : {}),
      releasedTab: target,
      inPageCleanup: cleanup
        ? { indicatorRemoved: cleanup.hostGone === true, markersRemoved: cleanup.markerGone === true, agent: cleanup.agent }
        : { indicatorRemoved: null, note: "The page did not confirm cleanup — it may have navigated or closed already." },
      note: "Page resumed, breakpoints removed, indicator removed, tab released.",
    };
  },
});

defineTool({
  name: "list_tabs",
  readOnly: true, openWorld: true,
  description:
    "List the debuggable tabs in Chrome with their index, title, URL, whether each is the visible one, and which "
    + "DevCDP session (if any) currently owns it. Use the index with target:'index:<n>' in devtools_connect.",
  needsClient: false,
  args: {
    host:  { type: "string",  description: "Chrome host.", default: "localhost" },
    port:  { type: "number",  description: "Chrome remote-debugging port. Omitted, it reuses this session's last port, else 9222." },
    probe: { type: "boolean", description: "Check which tab is really visible (one extra round trip).", default: true },
  },
  async handler(args, ctx) {
    const port   = args.port ?? ctx.conn.port ?? 9222;
    const pages  = await listPageTargets(args.host, port);
    const claims = liveClaims().filter(c => c.port === port);
    const byTarget = new Map(claims.map(c => [c.targetId, c]));

    const vis = args.probe && pages.length ? await probeVisibility(args.host, port, pages) : new Map();

    // TOOL-1 lived here: v4's lean() stripped any key named `tabs`, and quiet
    // defaulted to true, so this tool returned {count:N} and nothing else.
    const tabs = pages.map((t, index) => {
      const claim = byTarget.get(t.id);
      return {
        index,
        id: t.id,
        title: t.title,
        url: t.url,
        visible: vis.get(t.id)?.visible ?? null,
        focused: vis.get(t.id)?.focused ?? null,
        claimedBy: claim
          ? (claim.sessionId === ctx.sessionId ? "this session" : claim.label)
          : null,
        available: !claim || claim.sessionId === ctx.sessionId,
      };
    });

    return {
      count: tabs.length,
      port,
      tabs,
      available: tabs.filter(t => t.available).length,
      claimedByOthers: tabs.filter(t => t.claimedBy && t.claimedBy !== "this session").length,
    };
  },
});

defineTool({
  name: "sessions_list",
  readOnly: true, openWorld: true,
  description:
    "Show every DevCDP session currently running on this machine and the tabs each one holds. Use it to understand "
    + "why a tab is unavailable, or to confirm two agents are not fighting over the same page.",
  needsClient: false,
  async handler(_args, ctx) {
    const claims   = liveClaims();
    const browsers = liveBrowsers();
    const bySession = new Map();

    const entry = c => {
      if (!bySession.has(c.sessionId)) {
        bySession.set(c.sessionId, {
          label: c.label, sessionNumber: c.sessionNumber, pid: c.pid,
          isThisSession: c.sessionId === ctx.sessionId, tabs: [], browsersLaunched: [],
        });
      }
      return bySession.get(c.sessionId);
    };

    for (const c of claims) {
      entry(c).tabs.push({ port: c.port, targetId: c.targetId, url: c.url, title: c.title, claimedAt: c.claimedAt });
    }
    for (const b of browsers) {
      entry(b).browsersLaunched.push({ port: b.port, profile: b.profile, browserPid: b.browserPid, launchedAt: b.launchedAt });
    }

    const sessions = [...bySession.values()].sort((a, b) => (a.sessionNumber || 0) - (b.sessionNumber || 0));
    return {
      count: sessions.length,
      thisSession: { id: ctx.sessionId, number: ctx.registry.sessionNumber, label: ctx.conn.agentCfg?.label || null },
      sessions,
      portsInUse: [...portsInUse()],
      note: browsers.length
        ? "A launched browser stays open after its session ends — only the record is released, so the next session can "
          + "adopt it or take a free port."
        : undefined,
    };
  },
});

defineTool({
  name: "page_navigate",
  description:
    "Navigate the attached tab to a URL. Returns as soon as the navigation is committed, not when loading finishes — "
    + "wait for a specific request with network_wait_for_request, or for text with Playwright, before asserting.",
  args: {
    url: { type: "string", description: "Absolute URL to open.", required: true },
  },
  async handler(args, ctx) {
    const res = await ctx.conn.client.Page.navigate({ url: args.url });
    if (res.errorText) {
      fail(CODES.EVAL_FAILED, `Navigation to ${args.url} failed: ${res.errorText}`,
        "Check the URL is reachable from the debug browser.");
    }
    ctx.conn.setBadge(`navigating`, "busy");
    return { navigating: args.url, frameId: res.frameId, note: "Returns immediately; load is still in progress." };
  },
});

defineTool({
  name: "page_interrupt",
  description:
    "Abort the JavaScript the page is currently running. Use it when a tool reports PAGE_UNRESPONSIVE — an infinite "
    + "loop or a long synchronous task has blocked the main thread. This is the only thing that frees it: reloading and "
    + "navigating do not, because the blocked thread never processes them. The page keeps its DOM and state; only the "
    + "in-flight script is killed.",
  async handler(_args, ctx) {
    const before = await ctx.conn.evalQuiet("1", 1200);
    if (before !== null) {
      return { interrupted: false, note: "The page is already responsive — nothing needed interrupting." };
    }

    const ok = await ctx.conn.terminateScript();
    const after = ok ? await ctx.conn.evalQuiet("1", 2000) : null;

    if (!ok) {
      fail(CODES.PAGE_UNRESPONSIVE, "Could not abort the page's running script.",
        "The renderer may be beyond recovery. Attach to a different tab with devtools_connect(target:'new'), or restart the browser.");
    }
    return {
      interrupted: true,
      responsiveAgain: after !== null,
      note: after !== null
        ? "The running script was aborted and the page is answering again. Whatever it was doing did not finish — check console_get_logs."
        : "The script was aborted but the page is still not answering; something may be re-entering the loop. Consider devtools_connect(target:'new').",
    };
  },
});

defineTool({
  name: "page_reload",
  description:
    "Reload the attached tab. Useful right after attaching, because console history and network traffic from before "
    + "the attach cannot be recovered — a reload replays everything with DevCDP watching.",
  args: {
    bypass_cache: { type: "boolean", description: "Ignore the HTTP cache (hard reload).", default: false },
    clear_state: { type: "boolean", description:
      "Before reloading: unregister this origin's service workers and clear its Cache Storage, localStorage, "
      + "IndexedDB and WebSQL, then reload bypassing the HTTP cache. The one reliable fix for a page serving a "
      + "stale bundle after a redeploy. Cookies are kept, so logins survive.", default: false },
  },
  async handler(args, ctx) {
    let cleared = null;
    if (args.clear_state && ctx.conn.everyday) {
      fail(CODES.UNSUPPORTED, "clear_state is refused in the user's everyday browser: it would erase this site's real data.",
        "Use bypass_cache:true, or reproduce in a separate browser with devtools_connect(browser:'new').");
    }
    if (args.clear_state) {
      const origin = await ctx.conn.evalQuiet("location.origin", 2000);
      if (!origin || !/^https?:\/\//.test(String(origin))) {
        fail(CODES.BAD_ARGS, `clear_state needs an http(s) page; this one is at ${origin || "an unknown origin"}.`,
          "Navigate to the application first, then reload with clear_state.");
      }
      // One compound clear: any single mechanism (SW alone, caches alone) left the
      // stale-bundle symptom reproducible in the field; the combination did not.
      const types = "service_workers,cache_storage,local_storage,indexeddb,websql";
      await ctx.conn.client.Storage.clearDataForOrigin({ origin: String(origin), storageTypes: types });
      cleared = { origin: String(origin), types: types.split(",") };
    }

    ctx.network.clear();
    ctx.consoleBuf().clear();
    await ctx.conn.client.Page.reload({ ignoreCache: args.bypass_cache || args.clear_state });
    ctx.conn.setBadge("reloading", "busy");
    return {
      reloaded: true,
      bypassedCache: args.bypass_cache || args.clear_state,
      ...(cleared ? {
        clearedState: cleared,
        stateNote: "Service workers unregistered and origin storage cleared, HTTP cache bypassed — this load cannot "
                 + "come from a stale bundle. Cookies were kept.",
      } : {}),
      note: "Console and network buffers were cleared so what you read next belongs to this load.",
    };
  },
});

// ─── Workflow guide ───────────────────────────────────────────────────────────

defineTool({
  name: "workflow_guide",
  readOnly: true,
  description:
    "How to use DevCDP effectively: the observe/act division of labour, the fastest path from a bug report to an exact "
    + "line, and the traps worth knowing. Call it once at the start of a debugging session.",
  needsClient: false,
  async handler(_args, ctx) {
    return {
      principle: "DevCDP observes and drives the debugger. It does not click — use your host's automation tool for that.",

      fastPath: [
        "devtools_connect",
        "source_search('<function or message>') to locate the code",
        "debugger_set_breakpoint(url, line) — check bound:true",
        "trigger the action",
        "debugger_get_capture — scope, console and network in one call",
        "report the observed value and line, not a hypothesis",
      ],

      traps: [
        "Console and network start at attach. For anything earlier: page_reload, or reproduce it.",
        "An unbound breakpoint never fires — check bound in the reply.",
        "A capture stays readable after resume; check live before treating it as current.",
        "Selector found nothing? The content may be in an iframe: dom_query(frame:'all').",
        "Page stopped answering? Its main thread is blocked — page_interrupt, not reload.",
      ],

      whenStuck: [
        "memory_get('<what failed>') — a previous session may have solved this already",
        "session_ask_user(instruction) — shows the request on the page with a confirmation button",
        "session_get_user_actions() — read what the user did, whether or not you asked",
        "memory_record(...) after any human-assisted recovery, so it is not needed twice",
      ],

      workingWithTheUser: [
        "The user may act at any time; it is recorded whether or not you asked. Read it with session_get_user_actions.",
        "For a step you cannot do, session_ask_user shows the request on the page with a confirmation button.",
        "Ctrl+Shift+D lets the user take control and starts capturing the values they type.",
        "After they help: session_get_state to see what changed, then memory_record.",
      ],

      understandingAnUnfamiliarApp: [
        "app_discover — frameworks, routing, buttons, fields, grids, tabs, with working selectors",
        "api_discover — the backend surface from real traffic, plus an OpenAPI spec if published",
        "docs_outline / docs_search — the project's own documentation for domain vocabulary",
      ],

      multiSession: "Each session claims its own tab. sessions_list shows who holds what; "
        + "devtools_connect(browser:'new') gives you a separate browser.",

      etiquette: [
        "notify_user before anything slow — the only channel the human sees.",
        "devtools_disconnect when done: resumes the page, clears breakpoints, releases the tab.",
      ],

      toolCount: listTools().length,
    };
  },
});

// ─── Triage ───────────────────────────────────────────────────────────────────

function recentConsoleErrors(ctx) {
  return ctx.consoleBuf().all()
    .filter(e => e.source !== "devcdp-agent" && (e.level === "error" || e.level === "uncaughtException"))
    .slice(-5)
    .map(e => ({ level: e.level, text: String(e.text || e.message || "").slice(0, 240), url: e.url || undefined, line: e.line ?? undefined }));
}

function failedRequests(ctx) {
  return ctx.network.all()
    .filter(r => r.error || (r.status != null && r.status >= 400))
    .slice(-5)
    .map(r => ({ method: r.method, url: String(r.url || "").slice(0, 300), status: r.status ?? undefined, error: r.error || undefined }));
}

defineTool({
  name: "devcdp_triage",
  readOnly: true,
  description:
    "Return a compact, low-token diagnosis of the attached page and the next best debugging action. "
    + "Use this first after connecting or after a reproduction instead of calling status, console and network tools separately. "
    + "It never includes full logs, DOM, headers, or response bodies; use the suggested follow-up tool for detail.",
  args: {
    include_recent: { type: "boolean", description: "Include up to five recent app console errors and failed requests.", default: true },
  },
  async handler(args, ctx) {
    const conn = ctx.conn;
    let page = {}, pageResponsive = true;
    try {
      const probe = await conn.eval(
        "JSON.stringify({url:location.href,title:document.title,readyState:document.readyState})",
        { timeoutMs: 1500, recover: false, label: "triage probe" },
      );
      page = JSON.parse(probe?.result?.value || "{}");
    } catch (_) { pageResponsive = false; }

    const allConsoleErrors = recentConsoleErrors(ctx);
    const allFailedRequests = failedRequests(ctx);
    const unbound = [...ctx.desired.breakpoints.values()].filter(b => !b.bound).length;
    const findings = [], nextActions = [];

    if (!pageResponsive) {
      findings.push({ severity: "critical", code: "page_unresponsive", message: "The page did not answer a quick probe." });
      nextActions.push({ tool: "page_interrupt", why: "Abort a runaway script without reloading and losing page state." });
    }
    if (allConsoleErrors.length) {
      findings.push({ severity: "error", code: "console_errors", count: allConsoleErrors.length, message: "Recent application errors are captured." });
      nextActions.push({ tool: "console_get_logs", args: { level: "error", limit: 20 }, why: "Read the full stack and source location." });
    }
    if (allFailedRequests.length) {
      findings.push({ severity: "error", code: "failed_requests", count: allFailedRequests.length, message: "Recent network failures or HTTP 4xx/5xx responses are captured." });
      nextActions.push({ tool: "network_list_requests", args: { failed_only: true, limit: 20 }, why: "Inspect the failing request, status and initiator." });
    }
    if (ctx.pause.active) {
      findings.push({ severity: "warning", code: "debugger_paused", message: "Execution is currently paused at a breakpoint." });
      nextActions.push({ tool: "debugger_get_capture", why: "Read the paused call stack and captured locals." });
    }
    if (unbound) {
      findings.push({ severity: "warning", code: "unbound_breakpoints", count: unbound, message: "Some requested breakpoints are not bound to executable code." });
      nextActions.push({ tool: "debugger_list_breakpoints", why: "Check the source URL and line where each breakpoint was requested." });
    }
    if (!findings.length) {
      findings.push({ severity: "ok", code: "no_observed_failure", message: "No console, network, or liveness failure is currently observed." });
      nextActions.push({ tool: "app_discover", why: "Map the page's real interactive surface before guessing selectors." });
    }
    if (!ctx.conn.preAttach) {
      nextActions.push({ tool: "page_reload", why: "Capture failures that happened before DevCDP attached." });
    }

    return {
      health: findings.some(f => f.severity === "critical") ? "blocked"
        : findings.some(f => f.severity === "error") ? "errors-observed" : "ready",
      pageResponsive,
      target: { url: page.url || conn.targetUrl || null, title: page.title || conn.targetTitle || null, readyState: page.readyState || null },
      observed: {
        consoleErrors: ctx.consoleBuf().stats().count,
        failedRequests: ctx.network.all().filter(r => r.error || (r.status != null && r.status >= 400)).length,
        bufferedRequests: ctx.network.stats().count,
        paused: ctx.pause.active,
        breakpoints: ctx.desired.breakpoints.size,
        unboundBreakpoints: unbound,
      },
      findings,
      ...(args.include_recent ? { recentConsoleErrors: allConsoleErrors, recentFailedRequests: allFailedRequests } : {}),
      nextActions,
      note: "This is a compact triage summary. Follow the suggested tool for full evidence; no response bodies or DOM were fetched.",
    };
  },
});
