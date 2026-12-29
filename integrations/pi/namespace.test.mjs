// Offline unit tests for runtime home-namespace switching:
// /ijima-namespace command, ijima_namespace tool, --ijima-namespace flag,
// session lifecycle (startup/new/reload/resume/fork/session_tree),
// concurrency, picker, refusals, status/default resolution, and exact
// method/URL/body routing for every tool + auto-capture. Mocked fetch — no daemon.
// Run: node namespace.test.mjs  (after tsc build)

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const mod = await import("./index.js");
const {
  homeNamespace,
  homeNamespaceInfo,
  resolveIjimaUrl,
  resolveProjectConfig,
  setSessionNamespace,
  withHome,
  withNamespace,
} = mod;

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ok  ${name}`);
  } else {
    fail++;
    console.error(`FAIL  ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const savedEnv = {
  IJIMA_NAMESPACE: process.env.IJIMA_NAMESPACE,
  IJIMA_URL: process.env.IJIMA_URL,
  IJIMA_TOKEN: process.env.IJIMA_TOKEN,
  IJIMA_URL_FILE: process.env.IJIMA_URL_FILE,
  IJIMA_TOKEN_FILE: process.env.IJIMA_TOKEN_FILE,
  IJIMA_HOME: process.env.IJIMA_HOME,
};
const savedFetch = globalThis.fetch;
const savedCwd = process.cwd();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-ns-"));

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const ENTRY_TYPE = "ijima-home-namespace";

/** Minimal fake pi + ctx capturing registrations, entries and notifications. */
function makePi({ cwd = root, branch = [], flag = undefined, getBranch = undefined } = {}) {
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  let active = Array.isArray(branch) ? [...branch] : branch;
  const appended = [];
  const notifications = [];
  const statuses = [];
  const sentMessages = [];
  const flags = new Map();
  const cliFlags = new Map();
  if (flag !== undefined) cliFlags.set("ijima-namespace", flag);
  const abandoned = { type: "custom", customType: ENTRY_TYPE, data: { namespace: "ns_abandoned" } };

  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    registerFlag(name, def) { flags.set(name, def.default); },
    getFlag(name) { return cliFlags.has(name) ? cliFlags.get(name) : flags.get(name); },
    on(name, fn) { events.set(name, fn); },
    appendEntry(customType, data) {
      const e = { type: "custom", customType, data };
      appended.push(e);
      if (Array.isArray(active)) active.push(e);
    },
    sendMessage(msg, options) { sentMessages.push({ msg, options }); },
  };
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      notify(msg, level) { notifications.push({ msg: String(msg), level }); },
      setStatus(key, text) { statuses.push({ key, text }); },
    },
    sessionManager: {
      getBranch() {
        if (typeof getBranch === "function") return getBranch();
        return active;
      },
      getEntries() {
        // Full history includes an abandoned branch entry that is not on the
        // active branch: any code reading getEntries() will pick the wrong wall.
        return Array.isArray(active) ? [...active, abandoned] : [abandoned];
      },
      getSessionId() { return "sess_test"; },
    },
  };
  return {
    pi, ctx, tools, commands, events, appended, notifications, statuses,
    sentMessages, flags,
    getActive: () => active,
    setBranch(next) { active = Array.isArray(next) ? [...next] : next; },
  };
}

/** Route-table mock for globalThis.fetch. Records every method/url/body. */
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({
      url: u,
      method: init.method ?? "GET",
      body: init.body,
      headers: init.headers ?? {},
    });
    const res = await handler(u, init);
    const status = res.status ?? 200;
    const body = typeof res.body === "string" ? res.body : JSON.stringify(res.body ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
    };
  };
  return calls;
}

function parsedCall(c) {
  const u = new URL(c.url);
  let body;
  if (typeof c.body === "string") {
    try { body = JSON.parse(c.body); } catch { body = c.body; }
  }
  return {
    method: c.method,
    origin: u.origin,
    path: u.pathname,
    query: u.search,
    params: Object.fromEntries(u.searchParams),
    body,
  };
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function jsonFile(dir, obj) {
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  const p = path.join(dir, ".pi", "ijima.json");
  fs.writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj));
  return p;
}

function entry(namespace) {
  return { type: "custom", customType: ENTRY_TYPE, data: { namespace } };
}

async function wakePrompt(env) {
  const handler = env.events.get("before_agent_start");
  const r = await handler({ systemPrompt: "" });
  return r.systemPrompt;
}

const goodWake = (u) => {
  const ns = new URL(u).searchParams.get("namespace") || "personal";
  return { body: { identity: { principal: "pi-test" }, personal_essentials: [{ content: `wake:${ns}` }] } };
};

try {
  delete process.env.IJIMA_NAMESPACE;
  delete process.env.IJIMA_URL_FILE;
  delete process.env.IJIMA_TOKEN_FILE;
  delete process.env.IJIMA_HOME;
  process.env.IJIMA_URL = "http://test-daemon:7373";
  process.env.IJIMA_TOKEN = "test-token";
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-ns-bare-"));
  process.chdir(bare);

  // ── 1. Pure precedence ────────────────────────────────────────────────
  setSessionNamespace(null);
  check("n1 personal default", homeNamespace() === "");
  process.env.IJIMA_NAMESPACE = "ns_env_shared";
  check("n2 env applies when no session override", homeNamespace() === "ns_env_shared");
  setSessionNamespace("ns_sess_shared");
  check("n3 session override beats env", homeNamespace() === "ns_sess_shared");
  check("n3b withHome uses session override", withHome("/memories") === "/memories?namespace=ns_sess_shared");
  check("n3c withNamespace encodes captured wall", withNamespace("/memories", "ns_?& #") === "/memories?namespace=ns_%3F%26%20%23");
  check("n3d info names session source", homeNamespaceInfo().source === "session" && homeNamespaceInfo().namespace === "ns_sess_shared");
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-ns-proj-"));
  jsonFile(proj, { namespace: "ns_file_shared" });
  process.chdir(proj);
  check("n4 session still beats project file", homeNamespace() === "ns_sess_shared");
  setSessionNamespace(null);
  check("n5 clear restores env over project file", homeNamespace() === "ns_env_shared" && homeNamespaceInfo().source === "env");
  delete process.env.IJIMA_NAMESPACE;
  check("n6 clear with no env falls to project file", homeNamespace() === "ns_file_shared" && homeNamespaceInfo().source === "project");
  setSessionNamespace("   ");
  check("n7 blank session namespace clears rather than masks", homeNamespace() === "ns_file_shared");

  // ── 1b. Array-valued child config keeps the pre-existing boundary ─────
  {
    setSessionNamespace(null);
    delete process.env.IJIMA_URL;
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-arr-parent-"));
    jsonFile(parent, { namespace: "ns_parent", url: "http://project.invalid", token_file: parent + "/tok" });
    const child = path.join(parent, "child");
    jsonFile(child, []);
    setSessionNamespace(null);
    process.chdir(child);
    check("n7a array child config does not walk to ancestor namespace", homeNamespace() === "", homeNamespace());
    check("n7b array child config stops ancestor project resolution", same(resolveProjectConfig(), {}), JSON.stringify(resolveProjectConfig()));
    check("n7c array child config does not activate ancestor url", resolveIjimaUrl() !== "http://project.invalid", resolveIjimaUrl());
    process.env.IJIMA_URL = "http://test-daemon:7373";
    process.chdir(bare);
  }

  // ── 2. Tool and command surface, mocked network ───────────────────────
  process.chdir(bare);
  setSessionNamespace(null);
  const env = makePi({ cwd: bare });
  mod.default(env.pi);
  check("n8 /ijima-namespace command registered", env.commands.has("ijima-namespace"));
  check("n9 ijima_namespace tool registered", env.tools.has("ijima_namespace"));
  check("n10 --ijima-namespace flag registered", env.flags.has("ijima-namespace"));
  check("n10b ijima_namespace tool is executionMode sequential", env.tools.get("ijima_namespace").executionMode === "sequential");

  const cmd = env.commands.get("ijima-namespace");
  const tool = env.tools.get("ijima_namespace");

  // explicit status: no network calls
  let calls = mockFetch(() => { throw new Error("network not allowed for status"); });
  env.notifications.length = 0;
  await cmd.handler("status", env.ctx);
  check("n11 status subcommand notifies and makes no requests", env.notifications.length === 1 && calls.length === 0);
  check("n12 status reports personal when nothing set", env.notifications.at(-1).msg.includes("personal"));
  check("n12b personal status names default source none", env.notifications.at(-1).msg.includes("source: none"));

  // status reports what default would resolve to, per source
  process.env.IJIMA_NAMESPACE = "ns_env_shared";
  setSessionNamespace("ns_sess_shared");
  env.notifications.length = 0;
  calls = mockFetch(() => { throw new Error("no network"); });
  await cmd.handler("status", env.ctx);
  check("n12c status with session override states default env source",
    env.notifications.at(-1).msg.includes("ns_sess_shared") &&
    env.notifications.at(-1).msg.includes("Default") &&
    env.notifications.at(-1).msg.includes("ns_env_shared") &&
    env.notifications.at(-1).msg.includes("source: env"),
    env.notifications.at(-1)?.msg);
  delete process.env.IJIMA_NAMESPACE;
  process.chdir(proj);
  env.notifications.length = 0;
  await cmd.handler("status", env.ctx);
  check("n12d session status states default project source",
    env.notifications.at(-1).msg.includes("ns_file_shared") && env.notifications.at(-1).msg.includes("source: project"),
    env.notifications.at(-1)?.msg);
  process.chdir(bare);
  setSessionNamespace(null);

  // set -> probes exact URL, refreshes wake-up from new wall, persists entry
  calls = mockFetch((u) => {
    if (u.includes("/wakeup")) return goodWake(u);
    return { body: [] };
  });
  env.appended.length = 0;
  env.statuses.length = 0;
  env.notifications.length = 0;
  await cmd.handler("ns_kellas_shared", env.ctx);
  {
    const pc = calls.map(parsedCall);
    const probe = pc.find((c) => c.path === "/memories");
    const wake = pc.find((c) => c.path === "/wakeup");
    check("n13 set switches home namespace", homeNamespace() === "ns_kellas_shared");
    check("n14 set probes GET /memories?limit=1&namespace=target",
      !!probe && probe.method === "GET" && probe.query === "?limit=1&namespace=ns_kellas_shared",
      JSON.stringify(probe));
    check("n15 set refreshes wake-up from the new wall",
      !!wake && wake.method === "GET" && wake.path === "/wakeup" &&
      wake.query === "?namespace=ns_kellas_shared" && wake.body === undefined &&
      (await wakePrompt(env)).includes("wake:ns_kellas_shared"),
      JSON.stringify(wake));
    check("n16 set persists exact custom entry",
      env.appended.length === 1 && env.appended[0].customType === ENTRY_TYPE &&
      env.appended[0].data?.namespace === "ns_kellas_shared",
      JSON.stringify(env.appended));
    check("n17 set updates footer status", env.statuses.some((s) => s.key === "ijima-home" && s.text === "ijima:ns_kellas_shared"));
  }

  // resume from session entries in a fresh extension instance
  setSessionNamespace(null);
  const env2 = makePi({ cwd: bare, branch: env.getActive() });
  mod.default(env2.pi);
  mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
  await env2.events.get("session_start")({ reason: "resume" }, env2.ctx);
  check("n18 resume restores session override from branch entries", homeNamespace() === "ns_kellas_shared");

  // branch navigation: latest entry on branch wins, including explicit null
  setSessionNamespace("ns_kellas_shared");
  const env3 = makePi({ cwd: bare, branch: [entry("ns_first_shared"), entry(null)] });
  mod.default(env3.pi);
  mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
  await env3.events.get("session_start")({ reason: "fork" }, env3.ctx);
  check("n19 last entry on branch wins, including explicit null (reset)", homeNamespace() === "");

  // CLI flag on startup beats saved entry and appends exactly one entry
  setSessionNamespace(null);
  const envFlag = makePi({ cwd: bare, branch: [entry("ns_saved_shared")], flag: "ns_orthant_shared" });
  mod.default(envFlag.pi);
  mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
  await envFlag.events.get("session_start")({ reason: "startup" }, envFlag.ctx);
  check("n20 --ijima-namespace flag beats saved session override", homeNamespace() === "ns_orthant_shared");
  check("n20b startup flag appends exactly one entry",
    envFlag.appended.length === 1 && envFlag.appended[0].data?.namespace === "ns_orthant_shared",
    JSON.stringify(envFlag.appended));
  // reload ignores the carried flag and appends nothing
  await envFlag.events.get("session_start")({ reason: "reload" }, envFlag.ctx);
  check("n20c reload does not replay the launch flag or append",
    homeNamespace() === "ns_orthant_shared" && envFlag.appended.length === 1,
    JSON.stringify({ home: homeNamespace(), appended: envFlag.appended }));

  // ── 2b. Refusal, probe and force behavior from a nonempty saved wall ──
  {
    setSessionNamespace(null);
    const rEnv = makePi({ cwd: bare, branch: [entry("ns_saved_shared")], flag: undefined });
    mod.default(rEnv.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await rEnv.events.get("session_start")({ reason: "resume" }, rEnv.ctx);

    // 403 refusal leaves wall, entry, footer untouched
    rEnv.appended.length = 0;
    rEnv.notifications.length = 0;
    rEnv.statuses.length = 0;
    calls = mockFetch((u) => {
      if (u.includes("/memories") && u.includes("limit=1")) return { status: 403, body: "forbidden" };
      if (u.includes("/wakeup")) return { body: { identity: { principal: "pi-norma-wall" } } };
      return { body: [] };
    });
    await rEnv.commands.get("ijima-namespace").handler("ns_not_a_member_shared", rEnv.ctx);
    {
      const pc = calls.map(parsedCall);
      check("n21 403 refuses and leaves namespace unchanged", homeNamespace() === "ns_saved_shared");
      check("n21b 403 refuses without appending an entry or changing footer",
        rEnv.appended.length === 0 && rEnv.statuses.length === 0 &&
        rEnv.getActive().filter((e) => e.customType === ENTRY_TYPE).at(-1)?.data?.namespace === "ns_saved_shared",
        JSON.stringify({ appended: rEnv.appended, statuses: rEnv.statuses }));
      check("n21c refused probe uses exact GET /memories?limit=1&namespace=target",
        pc[0] && pc[0].method === "GET" && pc[0].path === "/memories" &&
        pc[0].query === "?limit=1&namespace=ns_not_a_member_shared",
        JSON.stringify(pc[0]));
      check("n22 403 message names principal and grant endpoint",
        rEnv.notifications.at(-1).level === "error" &&
        rEnv.notifications.at(-1).msg.includes("pi-test") &&
        rEnv.notifications.at(-1).msg.includes("/namespaces/grant"),
        rEnv.notifications.at(-1)?.msg);
    }

    // offline refusal names URL + offline principal + same grant command
    rEnv.appended.length = 0;
    rEnv.notifications.length = 0;
    rEnv.statuses.length = 0;
    calls = mockFetch(() => { throw new Error("connect ECONNREFUSED"); });
    await rEnv.commands.get("ijima-namespace").handler("ns_offline_shared", rEnv.ctx);
    {
      const msg = rEnv.notifications.at(-1)?.msg ?? "";
      check("n23 unreachable daemon refuses by default", homeNamespace() === "ns_saved_shared" && rEnv.appended.length === 0);
      check("n23b offline refusal names the daemon URL", msg.includes("http://test-daemon:7373"), msg);
      check("n23c offline refusal states principal cannot be determined while offline",
        msg.includes("principal cannot be determined while offline"), msg);
      check("n23d offline refusal prints grant command with literal <principal> placeholder",
        msg.includes("/namespaces/grant") && msg.includes('"principal":"<principal>"'), msg);
      check("n23e offline refusal probe was exact limit=1 GET",
        same(calls.map((c) => parsedCall(c)).map((c) => [c.method, c.path, c.query]),
          [["GET", "/memories", "?limit=1&namespace=ns_offline_shared"]]),
        JSON.stringify(calls.map(parsedCall)));
    }

    // force bypasses probe and applies
    rEnv.appended.length = 0;
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await rEnv.commands.get("ijima-namespace").handler("force ns_forced_shared", rEnv.ctx);
    check("n24 force sets override without probing",
      homeNamespace() === "ns_forced_shared" &&
      calls.every((c) => !c.url.includes("limit=1")) &&
      rEnv.appended.at(-1)?.data?.namespace === "ns_forced_shared",
      JSON.stringify(calls.map((c) => c.url)));

    // tool action set with force on 403 also skips probe
    rEnv.appended.length = 0;
    calls = mockFetch((u) => {
      if (u.includes("limit=1")) return { status: 403, body: "forbidden" };
      if (u.includes("/wakeup")) return goodWake(u);
      return { body: [] };
    });
    const toolRes = await rEnv.tools.get("ijima_namespace").execute(
      "t-force", { action: "set", namespace: "ns_tool_forced_shared", force: true },
      undefined, undefined, rEnv.ctx,
    );
    check("n24b tool set force skips probe and applies",
      homeNamespace() === "ns_tool_forced_shared" && toolRes.details.ok === true &&
      calls.every((c) => !c.url.includes("limit=1")) &&
      rEnv.appended.at(-1)?.data?.namespace === "ns_tool_forced_shared",
      JSON.stringify({ calls: calls.map((c) => c.url), details: toolRes.details }));
  }

  // default/clear persists null and refreshes wake-up + footer
  {
    setSessionNamespace(null);
    const cEnv = makePi({ cwd: bare, branch: [entry("ns_before_shared")] });
    mod.default(cEnv.pi);
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await cEnv.events.get("session_start")({ reason: "resume" }, cEnv.ctx);
    await cEnv.commands.get("ijima-namespace").handler("default", cEnv.ctx);
    {
      const pc = calls.map(parsedCall);
      const wake = pc.filter((c) => c.path === "/wakeup").at(-1);
      check("n25 'default' clears session override", homeNamespace() === "");
      check("n25b 'default' persists explicit null entry",
        cEnv.appended.length === 1 && cEnv.appended[0].data?.namespace === null,
        JSON.stringify(cEnv.appended));
      check("n25c 'default' refreshes wake-up from standing default",
        !!wake && wake.method === "GET" && wake.query === "" &&
        (await wakePrompt(cEnv)).includes("wake:personal") &&
        !(await wakePrompt(cEnv)).includes("wake:ns_before_shared"),
        JSON.stringify(wake));
      check("n25d 'default' clears footer status", cEnv.statuses.at(-1)?.key === "ijima-home" && cEnv.statuses.at(-1)?.text === undefined);
    }
    // default with env set resolves env and refreshes env wall
    process.env.IJIMA_NAMESPACE = "ns_env_shared";
    cEnv.setBranch([entry("ns_before_shared")]);
    await cEnv.events.get("session_start")({ reason: "fork" }, cEnv.ctx);
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    cEnv.appended.length = 0;
    await cEnv.commands.get("ijima-namespace").handler("default", cEnv.ctx);
    {
      const wake = calls.map(parsedCall).find((c) => c.path === "/wakeup");
      check("n25e default under env refreshes to env wall and names source",
        homeNamespace() === "ns_env_shared" &&
        wake?.query === "?namespace=ns_env_shared" &&
        (await wakePrompt(cEnv)).includes("wake:ns_env_shared") &&
        cEnv.notifications.at(-1).msg.includes("source: IJIMA_NAMESPACE"),
        cEnv.notifications.at(-1)?.msg);
    }
    delete process.env.IJIMA_NAMESPACE;
  }

  // ── 2c. Lifecycle: branch derivation, tree, reload/resume/fork/new ────
  {
    // getBranch not getEntries: abandoned entry in history must be ignored.
    setSessionNamespace("stale");
    const tEnv = makePi({ cwd: bare, branch: [entry("ns_active_shared")] });
    mod.default(tEnv.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await tEnv.events.get("session_start")({ reason: "resume" }, tEnv.ctx);
    check("life1 prefers getBranch over getEntries", homeNamespace() === "ns_active_shared", homeNamespace());

    // session_tree derives from new branch, refreshes, appends nothing.
    tEnv.appended.length = 0;
    tEnv.statuses.length = 0;
    tEnv.setBranch([entry("ns_tree_shared")]);
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await tEnv.events.get("session_tree")({}, tEnv.ctx);
    {
      const wake = calls.map(parsedCall).find((c) => c.path === "/wakeup");
      check("life2 session_tree switches to new branch wall",
        homeNamespace() === "ns_tree_shared" && tEnv.appended.length === 0,
        homeNamespace());
      check("life2b session_tree refreshes wake-up and footer",
        wake?.query === "?namespace=ns_tree_shared" &&
        (await wakePrompt(tEnv)).includes("wake:ns_tree_shared") &&
        tEnv.statuses.at(-1)?.text === "ijima:ns_tree_shared",
        JSON.stringify({ wake, prompt: await wakePrompt(tEnv), statuses: tEnv.statuses }));
    }

    // malformed branch inputs fall back to standing chain, never throw.
    setSessionNamespace("stale");
    const throwEnv = makePi({ cwd: bare, getBranch: () => { throw new Error("no branch"); } });
    mod.default(throwEnv.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    let threw = false;
    try { await throwEnv.events.get("session_start")({ reason: "resume" }, throwEnv.ctx); } catch { threw = true; }
    check("life3 thrown getBranch falls back without throwing", !threw && homeNamespace() === "");

    const nonArrEnv = makePi({ cwd: bare, getBranch: () => ({ not: "array" }) });
    mod.default(nonArrEnv.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await nonArrEnv.events.get("session_start")({ reason: "resume" }, nonArrEnv.ctx);
    check("life4 non-array branch falls back to standing chain", homeNamespace() === "", homeNamespace());

    // reload / resume / fork ignore the flag and derive from branch.
    for (const reason of ["reload", "resume", "fork"]) {
      setSessionNamespace(null);
      const e = makePi({ cwd: bare, branch: [entry("ns_saved_shared")], flag: "ns_cli_shared" });
      mod.default(e.pi);
      calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
      await e.events.get("session_start")({ reason }, e.ctx);
      const wake = calls.map(parsedCall).find((c) => c.path === "/wakeup");
      check(`life5 ${reason} ignores carried flag, appends nothing, derives branch`,
        homeNamespace() === "ns_saved_shared" && e.appended.length === 0 &&
        wake?.query === "?namespace=ns_saved_shared" &&
        e.statuses.at(-1)?.text === "ijima:ns_saved_shared",
        JSON.stringify({ home: homeNamespace(), appended: e.appended, wake, statuses: e.statuses }));
    }

    // reload after a later set keeps the user's choice.
    setSessionNamespace(null);
    const rEnv = makePi({ cwd: bare, branch: [entry("ns_cli_shared"), entry("ns_user_shared")], flag: "ns_cli_shared" });
    mod.default(rEnv.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await rEnv.events.get("session_start")({ reason: "reload" }, rEnv.ctx);
    check("life6 reload after later set keeps user choice",
      homeNamespace() === "ns_user_shared" && rEnv.appended.length === 0,
      JSON.stringify({ home: homeNamespace(), appended: rEnv.appended }));

    // reload after default stays on standing default.
    const dReload = makePi({ cwd: bare, branch: [entry("ns_cli_shared"), entry(null)], flag: "ns_cli_shared" });
    setSessionNamespace(null);
    mod.default(dReload.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await dReload.events.get("session_start")({ reason: "reload" }, dReload.ctx);
    check("life7 reload after default stays on standing default",
      homeNamespace() === "" && dReload.appended.length === 0 && dReload.statuses.at(-1)?.text === undefined,
      JSON.stringify({ home: homeNamespace(), appended: dReload.appended, statuses: dReload.statuses }));

    // /new resets stale state, clears footer, refreshes wake-up.
    setSessionNamespace("ns_stale_shared");
    const nEnv = makePi({ cwd: bare, branch: [] });
    mod.default(nEnv.pi);
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await nEnv.events.get("session_start")({ reason: "new" }, nEnv.ctx);
    {
      const wake = calls.map(parsedCall).find((c) => c.path === "/wakeup");
      check("life8 /new clears stale session override and footer",
        homeNamespace() === "" && nEnv.appended.length === 0 &&
        nEnv.statuses.at(-1)?.key === "ijima-home" && nEnv.statuses.at(-1)?.text === undefined,
        JSON.stringify({ home: homeNamespace(), appended: nEnv.appended, statuses: nEnv.statuses }));
      check("life8b /new refreshes wake-up from standing default",
        wake?.query === "" && (await wakePrompt(nEnv)).includes("wake:personal"),
        JSON.stringify({ wake, prompt: await wakePrompt(nEnv) }));
    }

    // new with flag appends flag and applies.
    setSessionNamespace("ns_stale_shared");
    const nFlag = makePi({ cwd: bare, branch: [], flag: "ns_new_flag_shared" });
    mod.default(nFlag.pi);
    mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await nFlag.events.get("session_start")({ reason: "new" }, nFlag.ctx);
    check("life9 /new with flag appends one entry and applies",
      homeNamespace() === "ns_new_flag_shared" && nFlag.appended.length === 1 &&
      nFlag.appended[0].data?.namespace === "ns_new_flag_shared",
      JSON.stringify({ home: homeNamespace(), appended: nFlag.appended }));
  }

  // ── 2d. Tool surface and unknown action ───────────────────────────────
  {
    setSessionNamespace(null);
    const toolEnv = makePi({ cwd: bare });
    mod.default(toolEnv.pi);
    calls = mockFetch((u) => {
      if (u.includes("/wakeup")) return goodWake(u);
      return { body: [] };
    });
    const t = toolEnv.tools.get("ijima_namespace");
    let res = await t.execute("t1", { action: "status" }, undefined, undefined, toolEnv.ctx);
    check("t1 tool status reports namespace and source without network",
      res.content[0].text.includes("personal") && res.content[0].text.includes("source") && calls.length === 0);
    res = await t.execute("t1b", { action: "set", namespace: "ns_kellas_shared" }, undefined, undefined, toolEnv.ctx);
    check("t2 tool set switches namespace and returns text",
      homeNamespace() === "ns_kellas_shared" && res.content[0].text.includes("ns_kellas_shared") &&
      res.details.ok === true && toolEnv.appended.at(-1)?.data?.namespace === "ns_kellas_shared");
    res = await t.execute("t3", { action: "status" }, undefined, undefined, toolEnv.ctx);
    check("t3 tool status reports namespace and session source",
      res.content[0].text.includes("ns_kellas_shared") && res.content[0].text.includes("session"));
    res = await t.execute("t4", { action: "default" }, undefined, undefined, toolEnv.ctx);
    check("t4 tool action default clears and persists null",
      homeNamespace() === "" && res.details.ok === true &&
      toolEnv.appended.at(-1)?.data?.namespace === null);
    res = await t.execute("t5", { action: "clear" }, undefined, undefined, toolEnv.ctx);
    check("t5 tool action clear alias clears and persists null",
      homeNamespace() === "" && res.details.ok === true &&
      toolEnv.appended.at(-1)?.data?.namespace === null);

    // unknown action: no side effects, names action, lists valid actions.
    setSessionNamespace("ns_saved_shared");
    calls = mockFetch(() => { throw new Error("no network expected"); });
    toolEnv.appended.length = 0;
    toolEnv.statuses.length = 0;
    const before = homeNamespace();
    res = await t.execute("t6", { action: "typo", namespace: "ns_surprise" }, undefined, undefined, toolEnv.ctx);
    check("t6 unknown action returns error result naming action and valid list",
      res.details.ok === false &&
      res.content[0].text.includes("typo") &&
      res.content[0].text.includes("status | list | set | default"),
      res.content[0].text);
    check("t6b unknown action has no side effects",
      homeNamespace() === before && calls.length === 0 &&
      toolEnv.appended.length === 0 && toolEnv.statuses.length === 0);
    res = await t.execute("t7", { action: "pin", namespace: "ns_surprise" }, undefined, undefined, toolEnv.ctx);
    check("t7 pin action is gone and rejected without side effects",
      res.details.ok === false && res.content[0].text.includes("pin") &&
      res.content[0].text.includes("status | list | set | default") &&
      calls.length === 0 && toolEnv.appended.length === 0);
  }

  // ── 3. Picker ──────────────────────────────────────────────────────────
  {
    setSessionNamespace(null);
    const NS_PAYLOAD = [
      { namespace: "ns_import_alpha", kind: "import", memories: 120, description: null },
      { namespace: "global", kind: "global", memories: 0, description: null },
      { namespace: "ns_orthant_shared", kind: "shared", memories: 2, description: "Studio Orthant" },
      { namespace: "ns_kellas_shared", kind: "shared", memories: 1, description: null },
      { namespace: "ns_pi-test_private", kind: "private", memories: 9, description: null },
    ];
    const EXPECTED_OPTIONS = [
      "ns_pi-test_private  [private, 9 memories]",
      "ns_kellas_shared  [shared, 1 memory]",
      "ns_orthant_shared  [shared, 2 memories] — Studio Orthant",
      "global  [global, 0 memories]",
      "ns_import_alpha  [import, 120 memories]",
      "default (clear session override → personal (ns_<principal>_private))",
      "other… (type a namespace name not listed)",
    ];
    const nsListMock = () => mockFetch((u) => {
      if (u.includes("/namespaces")) return { body: NS_PAYLOAD };
      if (u.includes("/wakeup")) return goodWake(u);
      return { body: [] };
    });
    const freshPickerEnv = async (home = "ns_before_shared") => {
      setSessionNamespace(null);
      const e = makePi({ cwd: bare, branch: [entry(home)] });
      mod.default(e.pi);
      mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
      await e.events.get("session_start")({ reason: "resume" }, e.ctx);
      e.notifications.length = 0;
      e.statuses.length = 0;
      e.appended.length = 0;
      return e;
    };

    // exact labels, title, method, single select, index mapping
    {
      const e = await freshPickerEnv();
      let seenTitle = "";
      let seenOptions = [];
      let selectCalls = 0;
      e.ctx.ui.select = async (title, options) => {
        selectCalls++;
        seenTitle = title;
        seenOptions = options;
        return options[2];
      };
      calls = nsListMock();
      await e.commands.get("ijima-namespace").handler("menu", e.ctx);
      check("p1 picker GETs /namespaces exactly once with GET",
        same(calls.map((c) => parsedCall(c)).filter((c) => c.path === "/namespaces")
          .map((c) => [c.method, c.path, c.query]),
          [["GET", "/namespaces", ""]]),
        JSON.stringify(calls.map((c) => c.url)));
      check("p2 picker calls select exactly once", selectCalls === 1);
      check("p3 picker title names current home", seenTitle === "Ijima home namespace — current: ns_before_shared — select a wall", seenTitle);
      check("p4 picker labels exact ordered set (rows, kinds, counts, desc, default, other)",
        same(seenOptions, EXPECTED_OPTIONS), JSON.stringify(seenOptions));
      check("p5 picker index maps to exact wall and persists",
        homeNamespace() === "ns_orthant_shared" &&
        e.appended.length === 1 && e.appended[0].data?.namespace === "ns_orthant_shared",
        JSON.stringify({ home: homeNamespace(), appended: e.appended }));
    }

    // cancel and invalid/non-strict responses: inert + exact status text
    {
      const e = await freshPickerEnv();
      const badPicks = [undefined, null, 42, {}, "ns_kellas_shared not listed", "ns_kellas", "not listed"];
      let ok = true;
      const details = [];
      for (const pick of badPicks) {
        e.setBranch([entry("ns_before_shared")]);
        setSessionNamespace(null);
        mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
        await e.events.get("session_start")({ reason: "fork" }, e.ctx);
        e.appended.length = 0;
        e.notifications.length = 0;
        let threw = false;
        e.ctx.ui.select = async () => {
          if (pick === undefined) return undefined;
          return pick;
        };
        calls = nsListMock();
        try {
          await e.commands.get("ijima-namespace").handler("", e.ctx);
        } catch {
          threw = true;
        }
        const pass =
          !threw && homeNamespace() === "ns_before_shared" &&
          e.appended.length === 0 &&
          e.notifications.length === 1 &&
          e.notifications[0].msg === "No namespace selected." &&
          e.notifications[0].level === "info";
        if (!pass) {
          ok = false;
          details.push({ pick, threw, home: homeNamespace(), appended: e.appended, notifications: e.notifications });
        }
      }
      check("p6 cancel/null/non-string/unlisted/substring picker responses are inert with exact status text", ok, JSON.stringify(details));
    }

    // default row clears and refreshes
    {
      const e = await freshPickerEnv();
      e.ctx.ui.select = async (_t, options) => options.find((o) => o.startsWith("default ("));
      calls = nsListMock();
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      const wake = calls.map(parsedCall).filter((c) => c.path === "/wakeup").at(-1);
      check("p7 default row clears override and refreshes standing default",
        homeNamespace() === "" && e.appended.at(-1)?.data?.namespace === null &&
        wake?.query === "" && (await wakePrompt(e)).includes("wake:personal") &&
        e.statuses.at(-1)?.text === undefined,
        JSON.stringify({ home: homeNamespace(), appended: e.appended, wake, statuses: e.statuses }));
    }

    // other row: blank/whitespace inert; interior whitespace refused; valid typed applies
    {
      const e = await freshPickerEnv();
      e.ctx.ui.select = async (_t, options) => options.find((o) => o.startsWith("other"));
      let typed = undefined;
      e.ctx.ui.input = async () => typed;
      for (const bad of [undefined, "", "   "]) {
        typed = bad;
        e.appended.length = 0;
        e.notifications.length = 0;
        calls = nsListMock();
        await e.commands.get("ijima-namespace").handler("", e.ctx);
        check(`p8 other row blank (${JSON.stringify(bad)}) is inert`,
          homeNamespace() === "ns_before_shared" && e.appended.length === 0 &&
          e.notifications.length === 1 && e.notifications[0].msg === "No namespace selected.",
          JSON.stringify({ home: homeNamespace(), notes: e.notifications }));
      }
      typed = "a b";
      e.appended.length = 0;
      e.notifications.length = 0;
      calls = nsListMock();
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      check("p9 other row internal whitespace refused",
        homeNamespace() === "ns_before_shared" && e.appended.length === 0 &&
        e.notifications.at(-1).level === "error" &&
        e.notifications.at(-1).msg.includes("not a valid namespace"),
        JSON.stringify(e.notifications));
      typed = " ns_typed ";
      e.appended.length = 0;
      e.notifications.length = 0;
      calls = nsListMock();
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      check("p10 other row typed namespace trims, probes, applies and persists",
        homeNamespace() === "ns_typed" &&
        e.appended.at(-1)?.data?.namespace === "ns_typed" &&
        calls.some((c) => c.url.includes("/memories") && c.url.includes("limit=1&namespace=ns_typed")),
        JSON.stringify({ home: homeNamespace(), appended: e.appended, calls: calls.map((c) => c.url) }));
    }

    // malformed / failed / empty list shapes
    {
      const e = await freshPickerEnv();
      const payloads = [{ bad: true }, "not-json", [null, {}, 7], []];
      let ok = true;
      const detail = [];
      for (const payload of payloads) {
        e.setBranch([entry("ns_before_shared")]);
        setSessionNamespace(null);
        mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
        await e.events.get("session_start")({ reason: "fork" }, e.ctx);
        e.appended.length = 0;
        e.notifications.length = 0;
        let labels = null;
        e.ctx.ui.select = async (_t, opts) => { labels = opts; return undefined; };
        globalThis.fetch = async (url) => {
          const u = String(url);
          if (u.includes("/namespaces")) {
            return { ok: true, status: 200, text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ identity: { principal: "pi-test" } }) };
        };
        let threw = false;
        try { await e.commands.get("ijima-namespace").handler("", e.ctx); } catch { threw = true; }
        const pass = !threw && homeNamespace() === "ns_before_shared" && e.appended.length === 0 &&
          e.notifications.length === 1 &&
          (Array.isArray(payload)
            ? e.notifications[0].msg === "No namespace selected."
            : (e.notifications[0].level === "error" &&
              (e.notifications[0].msg.includes("Unexpected response") || e.notifications[0].msg.includes("Could not parse") ||
               e.notifications[0].msg.includes("Could not list"))));
        if (!pass) { ok = false; detail.push({ payload, threw, home: homeNamespace(), notes: e.notifications, labels }); }
      }
      check("p11 malformed/failed/empty /namespaces responses handled without mutation or throw", ok, JSON.stringify(detail));
    }

    // failed fetch for menu
    {
      const e = await freshPickerEnv();
      e.ctx.ui.select = async () => { throw new Error("select must not be called when list fails"); };
      e.notifications.length = 0;
      calls = mockFetch(() => { throw new Error("offline"); });
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      check("p12 failed menu fetch reports error, no select, no mutation",
        homeNamespace() === "ns_before_shared" && e.appended.length === 0 &&
        e.notifications.length === 1 && e.notifications[0].level === "error" &&
        e.notifications[0].msg.includes("Could not list namespaces"),
        JSON.stringify(e.notifications));
    }

    // hasUI false: never select, emits exactly one sendMessage with status + hint
    {
      setSessionNamespace(null);
      const e = makePi({ cwd: bare });
      mod.default(e.pi);
      e.ctx.hasUI = false;
      let selectCalls = 0;
      e.ctx.ui.select = async () => { selectCalls++; return undefined; };
      calls = mockFetch(() => { throw new Error("no network expected"); });
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      const m = e.sentMessages.at(-1);
      check("p13 non-interactive bare command never calls select or network",
        selectCalls === 0 && calls.length === 0);
      check("p14 non-interactive bare command emits exactly one transcript message with status + tool hint",
        e.sentMessages.length === 1 && !!m &&
        m.msg.content.includes("Ijima home namespace: personal") &&
        m.msg.content.includes("Non-interactive session: use the ijima_namespace tool (action status | set | default | list).") &&
        m.options?.triggerTurn === false,
        JSON.stringify(e.sentMessages));
      e.sentMessages.length = 0;
      await e.commands.get("ijima-namespace").handler("menu", e.ctx);
      check("p15 explicit menu under hasUI false emits one message and no select",
        selectCalls === 0 && e.sentMessages.length === 1);
    }

    // hasUI true but select missing -> notify fallback
    {
      setSessionNamespace(null);
      const e = makePi({ cwd: bare });
      mod.default(e.pi);
      delete e.ctx.ui.select;
      calls = mockFetch(() => { throw new Error("no network expected"); });
      await e.commands.get("ijima-namespace").handler("", e.ctx);
      check("p16 missing select falls back to status notification without network",
        calls.length === 0 && e.notifications.length === 1 &&
        e.notifications[0].msg.includes("non-interactive mode") &&
        e.sentMessages.length === 0);
    }

    // list surface
    {
      const e = await freshPickerEnv();
      calls = nsListMock();
      let res = await e.tools.get("ijima_namespace").execute("l1", { action: "list" }, undefined, undefined, e.ctx);
      const listCalls = calls.map(parsedCall).filter((c) => c.path === "/namespaces");
      check("p17 tool list GETs /namespaces without all=true",
        same(listCalls.map((c) => [c.method, c.path, c.query]), [["GET", "/namespaces", ""]]),
        JSON.stringify(listCalls));
      check("p18 tool list text contains all namespaces, kinds and counts",
        NS_PAYLOAD.every((x) => res.content[0].text.includes(x.namespace)) &&
        res.content[0].text.includes("shared") && res.content[0].text.includes("memories") &&
        res.content[0].text.includes("1100") === false &&
        res.details.ok === true,
        res.content[0].text);
      globalThis.fetch = async () => ({ ok: false, status: 403, text: async () => "forbidden" });
      const denied = await e.tools.get("ijima_namespace").execute("l2", { action: "list" }, undefined, undefined, e.ctx);
      check("p19 tool list reports server refusal with ok=false and 403",
        denied.details.ok === false && denied.content[0].text.includes("403"));
      e.notifications.length = 0;
      calls = nsListMock();
      await e.commands.get("ijima-namespace").handler("list", e.ctx);
      check("p20 'list' subcommand notifies accessible walls",
        e.notifications.length === 1 &&
        e.notifications[0].msg.includes("ns_kellas_shared") &&
        e.notifications[0].msg.includes("ns_import_alpha"));
    }
  }

  // ── 4. Exact method + parsed URL + body routing ───────────────────────
  {
    const routeEnv = makePi({
      cwd: bare,
      branch: [{ type: "message", message: { role: "user", content: "A user message that is long enough" } }],
    });
    mod.default(routeEnv.pi);
    const handler = (u) => {
      const p = new URL(u).pathname;
      if (p === "/memories/search") return { body: [] };
      if (p === "/memories/check") return { body: { duplicate: null } };
      if (p === "/kg/triples" && u.includes("subject=")) return { body: [{ id: "a:b:c" }] };
      if (p === "/kg/entities/a") return { body: { entity_name: "a", entity_type: "entity", outgoing: [], incoming: [] } };
      if (p === "/kg/stats") return { body: { entities: 3, triples: 4 } };
      if (p === "/kg/timeline") return { body: [] };
      if (p === "/wakeup") return goodWake(u);
      return { body: { id: "mem_test", subject: "a", predicate: "b", object: "c" } };
    };
    setSessionNamespace("ns_?& #");
    const routeCalls = mockFetch(handler);
    const run = async (name, params) => {
      const start = routeCalls.length;
      try {
        await routeEnv.tools.get(name).execute("id", params, undefined, undefined, routeEnv.ctx);
      } catch {
        // parser shape is irrelevant to the routing table
      }
      return routeCalls.slice(start).map(parsedCall);
    };
    const encQuery = "?namespace=ns_%3F%26%20%23";
    const nsParam = "ns_?& #";

    let cs = await run("memory_search", { query: "example" });
    check("p21 memory_search stays raw scope=visible POST /memories/search",
      cs.length === 1 && cs[0].method === "POST" && cs[0].path === "/memories/search" &&
      cs[0].query === "" && cs[0].params.namespace === undefined &&
      cs[0].body.scope === "visible" && cs[0].body.text === "example" && cs[0].body.limit === 5,
      JSON.stringify(cs));

    cs = await run("memory_save", { content: "test" });
    check("p22 memory_save POST /memories?namespace=... with content body",
      cs.length === 1 && cs[0].method === "POST" && cs[0].path === "/memories" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam &&
      cs[0].body.content === "test" && cs[0].body.project === "general" &&
      cs[0].body.topic === "general" && String(cs[0].body.id).startsWith("mem_"),
      JSON.stringify(cs));

    cs = await run("memory_check_duplicate", { content: "test" });
    check("p23 memory_check_duplicate POST /memories/check?namespace=... with content body",
      cs.length === 1 && cs[0].method === "POST" && cs[0].path === "/memories/check" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam &&
      cs[0].body.content === "test",
      JSON.stringify(cs));

    cs = await run("memory_delete", { id: "mem_abc" });
    check("p24 memory_delete DELETE /memories/mem_abc?namespace=... no body",
      cs.length === 1 && cs[0].method === "DELETE" && cs[0].path === "/memories/mem_abc" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam && cs[0].body === undefined,
      JSON.stringify(cs));

    cs = await run("knowledge_add", { subject: "a", predicate: "b", object: "c" });
    check("p25 knowledge_add POST /kg/triples?namespace=... with triple body",
      cs.length === 1 && cs[0].method === "POST" && cs[0].path === "/kg/triples" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam &&
      cs[0].body.subject === "a" && cs[0].body.predicate === "b" && cs[0].body.object === "c",
      JSON.stringify(cs));

    cs = await run("knowledge_query", { entity: "a" });
    check("p26 knowledge_query GET /kg/entities/a?namespace=...",
      cs.length === 1 && cs[0].method === "GET" && cs[0].path === "/kg/entities/a" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam && cs[0].body === undefined,
      JSON.stringify(cs));

    cs = await run("knowledge_status", {});
    check("p27 knowledge_status GET /kg/stats?namespace=...",
      cs.length === 1 && cs[0].method === "GET" && cs[0].path === "/kg/stats" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam,
      JSON.stringify(cs));

    cs = await run("knowledge_invalidate", { subject: "a", predicate: "b", object: "c" });
    check("p28 knowledge_invalidate GET find then POST invalidate, both same captured wall",
      cs.length === 2 &&
      cs[0].method === "GET" && cs[0].path === "/kg/triples" &&
      cs[0].params.subject === "a" && cs[0].params.predicate === "b" &&
      cs[0].params.object === "c" && cs[0].params.namespace === nsParam &&
      cs[1].method === "POST" && cs[1].path === "/kg/triples/a%3Ab%3Ac/invalidate" &&
      cs[1].query === encQuery && cs[1].params.namespace === nsParam && cs[1].body === undefined,
      JSON.stringify(cs));

    cs = await run("knowledge_timeline", {});
    check("p29 knowledge_timeline GET /kg/timeline?namespace=...",
      cs.length === 1 && cs[0].method === "GET" && cs[0].path === "/kg/timeline" &&
      cs[0].query === encQuery && cs[0].params.namespace === nsParam,
      JSON.stringify(cs));

    // turn_end auto-capture
    {
      const start = routeCalls.length;
      await routeEnv.events.get("turn_end")(
        { message: { role: "assistant", content: "An assistant message that is long enough" } },
        routeEnv.ctx,
      );
      cs = routeCalls.slice(start).map(parsedCall);
      check("p30 auto-capture POST /memories?namespace=... with AutoCapture body",
        cs.length === 1 && cs[0].method === "POST" && cs[0].path === "/memories" &&
        cs[0].query === encQuery && cs[0].params.namespace === nsParam &&
        cs[0].body.source === "AutoCapture" && cs[0].body.session_id === "sess_test" &&
        String(cs[0].body.content).includes("An assistant message that is long enough"),
        JSON.stringify(cs));
    }

    // D8: path segments encoded, parsed pathname + query asserted together
    {
      setSessionNamespace("ns_work_shared");
      const pcalls = mockFetch((u) => {
        const p = new URL(u).pathname;
        if (p === "/kg/triples" && u.includes("subject=")) return { body: [{ id: "C#:is:language" }] };
        if (p === "/kg/entities/C%23") return { body: { entity_name: "C#", entity_type: "entity", outgoing: [], incoming: [] } };
        if (p === "/memories/issue%2342") return { body: {} };
        return { body: {} };
      });
      const run2 = async (name, params) => {
        const start = pcalls.length;
        try {
          await routeEnv.tools.get(name).execute("id", params, undefined, undefined, routeEnv.ctx);
        } catch {}
        return pcalls.slice(start).map(parsedCall);
      };
      cs = await run2("memory_delete", { id: "issue#42" });
      check("p31 memory_delete encodes issue#42 into pathname with query intact",
        cs.length === 1 && cs[0].method === "DELETE" &&
        cs[0].path === "/memories/issue%2342" && cs[0].query === "?namespace=ns_work_shared",
        JSON.stringify(cs));
      cs = await run2("knowledge_query", { entity: "C#" });
      check("p32 knowledge_query encodes C# into pathname with query intact",
        cs.length === 1 && cs[0].method === "GET" &&
        cs[0].path === "/kg/entities/C%23" && cs[0].query === "?namespace=ns_work_shared",
        JSON.stringify(cs));
      cs = await run2("knowledge_invalidate", { subject: "C#", predicate: "is", object: "language" });
      check("p33 knowledge_invalidate encodes C#:is:language pathname and query together",
        cs.length === 2 &&
        cs[0].method === "GET" && cs[0].path === "/kg/triples" &&
        cs[0].query === "?subject=C%23&predicate=is&object=language&namespace=ns_work_shared" &&
        cs[1].method === "POST" &&
        cs[1].path === "/kg/triples/C%23%3Ais%3Alanguage/invalidate" &&
        cs[1].query === "?namespace=ns_work_shared",
        JSON.stringify(cs));
    }
  }

  // ── 5. Concurrency: captured wall + stale wake-up discard ─────────────
  {
    // Stale wake-up response must not overwrite the newer wall's prompt.
    setSessionNamespace("ns_A_shared");
    const cEnv = makePi({ cwd: bare });
    mod.default(cEnv.pi);
    let releaseSlow;
    const slowGate = new Promise((r) => { releaseSlow = r; });
    let slowStartedResolve;
    const slowStarted = new Promise((r) => { slowStartedResolve = r; });
    const ccalls = mockFetch(async (u) => {
      const p = new URL(u);
      const ns = p.searchParams.get("namespace") || "personal";
      if (p.pathname === "/wakeup" && ns === "ns_slow_shared") {
        slowStartedResolve();
        await slowGate;
      }
      if (p.pathname === "/wakeup") return goodWake(u);
      return { body: [] };
    });
    const ct = cEnv.tools.get("ijima_namespace");
    const pSlow = ct.execute("c1", { action: "set", namespace: "ns_slow_shared" }, undefined, undefined, cEnv.ctx);
    await slowStarted;
    const pFast = ct.execute("c2", { action: "set", namespace: "ns_fast_shared" }, undefined, undefined, cEnv.ctx);
    await pFast;
    releaseSlow();
    await pSlow;
    {
      const prompt = await wakePrompt(cEnv);
      check("c1 overlapping sets keep final wall and latest wake-up",
        homeNamespace() === "ns_fast_shared" &&
        prompt.includes("wake:ns_fast_shared") &&
        !prompt.includes("wake:ns_slow_shared"),
        JSON.stringify({ home: homeNamespace(), prompt }));
    }

    // A tool captures its wall once: both legs of knowledge_invalidate use it
    // even when the home changes during the first request.
    setSessionNamespace("ns_A_shared");
    const kEnv = makePi({ cwd: bare });
    mod.default(kEnv.pi);
    let releaseFind;
    const findGate = new Promise((r) => { releaseFind = r; });
    let findStartedResolve;
    const findStarted = new Promise((r) => { findStartedResolve = r; });
    const kcalls = mockFetch(async (u) => {
      const p = new URL(u);
      if (p.pathname === "/kg/triples" && p.searchParams.has("subject")) {
        findStartedResolve();
        await findGate;
        return { body: [{ id: "t:1" }] };
      }
      return { body: {} };
    });
    const kp = kEnv.tools.get("knowledge_invalidate").execute(
      "i1", { subject: "a", predicate: "b", object: "c" }, undefined, undefined, kEnv.ctx,
    );
    await findStarted;
    setSessionNamespace("ns_B_shared");
    releaseFind();
    await kp;
    {
      const pc = kcalls.map(parsedCall);
      check("c2 knowledge_invalidate uses one captured wall for both requests",
        pc.length === 2 &&
        pc[0].params.namespace === "ns_A_shared" &&
        pc[1].params.namespace === "ns_A_shared" &&
        pc.every((c) => c.params.namespace !== "ns_B_shared"),
        JSON.stringify(pc));
    }

    // Concurrent delete after a wall switch captures entry wall, not later.
    setSessionNamespace("ns_A_shared");
    const dEnv = makePi({ cwd: bare });
    mod.default(dEnv.pi);
    const dcalls = mockFetch(async () => ({ body: {} }));
    await dEnv.tools.get("memory_delete").execute("d1", { id: "mem_abc" }, undefined, undefined, dEnv.ctx);
    setSessionNamespace("ns_B_shared");
    check("c3 completed operation used the entry-time wall only",
      dcalls.length === 1 &&
      parsedCall(dcalls[0]).query === "?namespace=ns_A_shared",
      JSON.stringify(dcalls.map(parsedCall)));
  }

  // ── 6. Explicit command aliases ────────────────────────────────────────
  {
    setSessionNamespace(null);
    const aEnv = makePi({ cwd: bare });
    mod.default(aEnv.pi);
    calls = mockFetch((u) => (u.includes("/wakeup") ? goodWake(u) : { body: [] }));
    await aEnv.events.get("session_start")({ reason: "resume" }, aEnv.ctx);
    for (const alias of ["default", "reset", "clear", "off"]) {
      aEnv.appended.length = 0;
      setSessionNamespace("ns_x_shared");
      await aEnv.commands.get("ijima-namespace").handler(alias, aEnv.ctx);
      check(`cmd-${alias} clears and persists null`,
        homeNamespace() === "" && aEnv.appended.at(-1)?.data?.namespace === null);
    }
  }
} finally {
  setSessionNamespace(null);
  globalThis.fetch = savedFetch;
  process.chdir(savedCwd);
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
