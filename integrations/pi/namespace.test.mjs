// Offline unit tests for runtime home-namespace switching:
// /ijima-namespace command, ijima_namespace tool, --ijima-namespace flag,
// session persistence via appendEntry, pin to .pi/ijima.json, and home
// scoping of memory_delete + knowledge_* calls. Mocked fetch — no daemon.
// Run: node namespace.test.mjs  (after tsc build)

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const mod = await import("./index.js");
const {
  homeNamespace,
  homeNamespaceInfo,
  setSessionNamespace,
  withHome,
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

/** Minimal fake pi + ctx capturing registrations, entries and notifications. */
function makePi({ cwd = root, branch = [], flag = undefined } = {}) {
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  const entries = [...branch];
  const appended = [];
  const notifications = [];
  const statuses = [];
  const flags = new Map();
  const cliFlags = new Map();
  if (flag !== undefined) cliFlags.set("ijima-namespace", flag);

  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    registerFlag(name, def) { flags.set(name, def.default); },
    getFlag(name) { return cliFlags.has(name) ? cliFlags.get(name) : flags.get(name); },
    on(name, fn) { events.set(name, fn); },
    appendEntry(customType, data) {
      const e = { type: "custom", customType, data };
      entries.push(e);
      appended.push(e);
    },
  };
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      notify(msg, level) { notifications.push({ msg: String(msg), level }); },
      setStatus(key, text) { statuses.push({ key, text }); },
    },
    sessionManager: {
      getBranch() { return entries; },
      getEntries() { return entries; },
      getSessionId() { return "sess_test"; },
    },
  };
  return { pi, ctx, tools, commands, events, entries, appended, notifications, statuses, flags };
}

/** Route-table mock for globalThis.fetch. Records every URL. */
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET" });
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

function jsonFile(dir, obj) {
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  const p = path.join(dir, ".pi", "ijima.json");
  fs.writeFileSync(p, JSON.stringify(obj));
  return p;
}

try {
  delete process.env.IJIMA_NAMESPACE;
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
  check("n3c info names session source", homeNamespaceInfo().source === "session" && homeNamespaceInfo().namespace === "ns_sess_shared");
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

  // ── 2. Tool and command surface, mocked network ───────────────────────
  process.chdir(bare);
  setSessionNamespace(null);
  const env = makePi({ cwd: bare });
  mod.default(env.pi);
  check("n8 /ijima-namespace command registered", env.commands.has("ijima-namespace"));
  check("n9 ijima_namespace tool registered", env.tools.has("ijima_namespace"));
  check("n10 --ijima-namespace flag registered", env.flags.has("ijima-namespace"));

  const cmd = env.commands.get("ijima-namespace");
  const tool = env.tools.get("ijima_namespace");

  // explicit status: no network calls
  let calls = mockFetch(() => { throw new Error("network not allowed for status"); });
  await cmd.handler("status", env.ctx);
  check("n11 status subcommand notifies and makes no requests", env.notifications.length === 1 && calls.length === 0);
  check("n12 status reports personal when nothing set", env.notifications.at(-1).msg.includes("personal"));

  // set -> 200 probes namespace directly, refreshes wake-up from new wall, persists entry
  setSessionNamespace(null);
  calls = mockFetch((u) => {
    if (u.includes("/wakeup")) return { body: { identity: { principal: "pi-test" }, personal_essentials: [] } };
    if (u.includes("namespace=ns_kellas_shared") && u.includes("/memories")) return { body: [] };
    return { status: 500, body: "unexpected: " + u };
  });
  await cmd.handler("ns_kellas_shared", env.ctx);
  check("n13 set switches home namespace", homeNamespace() === "ns_kellas_shared");
  check("n14 set probes target wall not current home", calls.some((c) => c.url.includes("/memories") && c.url.includes("namespace=ns_kellas_shared")));
  check("n15 set refreshes wake-up from the new wall", calls.some((c) => c.url.includes("/wakeup") && c.url.includes("namespace=ns_kellas_shared")));
  check("n16 set persists custom entry", env.appended.some((e) => e.customType === "ijima-home-namespace" && e.data?.namespace === "ns_kellas_shared"));
  check("n17 set updates footer status", env.statuses.some((s) => s.key === "ijima-home" && s.text === "ijima:ns_kellas_shared"));

  // resume from session entries in a fresh extension instance
  setSessionNamespace(null);
  const env2 = makePi({ cwd: bare, branch: env.entries });
  mod.default(env2.pi);
  await env2.events.get("session_start")({ reason: "resume" }, env2.ctx);
  check("n18 resume restores session override from branch entries", homeNamespace() === "ns_kellas_shared");

  // branch navigation: branch without the override resets to null
  setSessionNamespace("ns_kellas_shared");
  const env3 = makePi({ cwd: bare, branch: [{ type: "custom", customType: "ijima-home-namespace", data: { namespace: "ns_first_shared" } }, { type: "custom", customType: "ijima-home-namespace", data: { namespace: null } }] });
  mod.default(env3.pi);
  await env3.events.get("session_start")({ reason: "fork" }, env3.ctx);
  check("n19 last entry on branch wins, including explicit null (reset)", homeNamespace() === "");

  // CLI flag beats saved session entry
  setSessionNamespace(null);
  const envFlag = makePi({ cwd: bare, branch: env.entries, flag: "ns_orthant_shared" });
  mod.default(envFlag.pi);
  await envFlag.events.get("session_start")({ reason: "startup" }, envFlag.ctx);
  check("n20 --ijima-namespace flag beats saved session override", homeNamespace() === "ns_orthant_shared");

  // 403 refusal leaves home untouched and gives a membership remedy
  setSessionNamespace(null);
  const env403 = makePi({ cwd: bare });
  mod.default(env403.pi);
  const cmd403 = env403.commands.get("ijima-namespace");
  mockFetch((u) => {
    if (u.includes("/wakeup")) return { body: { identity: { principal: "pi-norma-wall" } } };
    return { status: 403, body: "forbidden" };
  });
  await cmd403.handler("ns_not_a_member_shared", env403.ctx);
  check("n21 403 refuses and leaves namespace unchanged", homeNamespace() === "");
  check("n22 403 message names principal and grant endpoint", env403.notifications.at(-1).level === "error" && env403.notifications.at(-1).msg.includes("pi-norma-wall") && env403.notifications.at(-1).msg.includes("/namespaces/grant"), env403.notifications.at(-1)?.msg);

  // unreachable daemon refuses unless force
  globalThis.fetch = async () => { throw new Error("connect ECONNREFUSED"); };
  env.notifications.length = 0;
  await cmd.handler("ns_offline_shared", env.ctx);
  check("n23 unreachable daemon refuses by default", homeNamespace() === "");
  calls = mockFetch(() => { throw new Error("connect ECONNREFUSED"); });
  await cmd.handler("force ns_offline_shared", env.ctx);
  check("n24 force sets override without requiring a reachable daemon", homeNamespace() === "ns_offline_shared");

  // reset via command restores project/env/personal and clears status
  await cmd.handler("default", env.ctx);
  check("n25 'default' clears session override", homeNamespace() === "" && env.statuses.at(-1).text === undefined);

  // pin writes .pi/ijima.json preserving url/token_file, probes first
  const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-ns-pin-"));
  jsonFile(pinDir, { url: "http://kept:7373", token_file: "~/.config/ijima/keep" });
  const pinCtx = { ...env.ctx, cwd: pinDir };
  calls = mockFetch((u) => {
    if (u.includes("/wakeup")) return { body: { identity: { principal: "pi-test" }, personal_essentials: [] } };
    return { body: [] };
  });
  env.notifications.length = 0;
  await cmd.handler("pin ns_orthant_shared", pinCtx);
  const written = JSON.parse(fs.readFileSync(path.join(pinDir, ".pi", "ijima.json"), "utf8"));
  process.chdir(pinDir);
  check("n26 pin writes namespace and preserves url/token_file", written.namespace === "ns_orthant_shared" && written.url === "http://kept:7373" && written.token_file === "~/.config/ijima/keep");
  check("n27 pin applies via project file when no session override is set", homeNamespace() === "ns_orthant_shared" && homeNamespaceInfo().source === "project");
  process.chdir(bare);

  // pin refuses on unparseable existing config rather than clobbering
  const badPin = fs.mkdtempSync(path.join(os.tmpdir(), "ijima-ns-badpin-"));
  fs.mkdirSync(path.join(badPin, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(badPin, ".pi", "ijima.json"), "{ broken");
  setSessionNamespace(null);
  env.notifications.length = 0;
  await cmd.handler("pin ns_kellas_shared", { ...env.ctx, cwd: badPin });
  check("n28 pin refuses to overwrite invalid existing JSON", fs.readFileSync(path.join(badPin, ".pi", "ijima.json"), "utf8") === "{ broken" && env.notifications.at(-1).level === "error");

  // tool surface
  setSessionNamespace(null);
  let res = await tool.execute("t1", { action: "set", namespace: "ns_kellas_shared" }, undefined);
  check("n29 tool set switches namespace and returns text", homeNamespace() === "ns_kellas_shared" && res.content[0].text.includes("ns_kellas_shared"));
  res = await tool.execute("t2", { action: "status" }, undefined);
  check("n30 tool status reports namespace and source", res.content[0].text.includes("ns_kellas_shared") && res.content[0].text.includes("session"));
  res = await tool.execute("t3", { action: "clear" }, undefined);
  check("n31 tool clear resets session override", homeNamespace() === "");

  // memory_delete + KG follow home namespace now
  setSessionNamespace("ns_kg_shared");
  calls = mockFetch(() => ({ body: { entities: 3, triples: 4 } }));
  await env.tools.get("memory_delete").execute("d1", { id: "mem_abc" }, undefined);
  check("n32 memory_delete sends namespace", calls[0].url === "http://test-daemon:7373/memories/mem_abc?namespace=ns_kg_shared", calls[0]?.url);
  await env.tools.get("knowledge_status").execute("k1", {}, undefined);
  check("n33 knowledge_status sends namespace", calls[1].url === "http://test-daemon:7373/kg/stats?namespace=ns_kg_shared", calls[1]?.url);
  const fetchUrlOf = async (fn) => {
    const n0 = calls.length;
    try { await fn(); } catch { /* wasm parser shape is irrelevant to URL check */ }
    return calls[n0]?.url ?? "";
  };
  check("n34 knowledge_add sends namespace", (await fetchUrlOf(() => env.tools.get("knowledge_add").execute("k2", { subject: "a", predicate: "b", object: "c" }, undefined))).includes("/kg/triples?namespace=ns_kg_shared"));
  check("n35 knowledge_query sends namespace", (await fetchUrlOf(() => env.tools.get("knowledge_query").execute("k3", { entity: "a" }, undefined))).includes("/kg/entities/a?namespace=ns_kg_shared"));
  check("n36 knowledge_timeline sends namespace", (await fetchUrlOf(() => env.tools.get("knowledge_timeline").execute("k4", {}, undefined))).includes("/kg/timeline?namespace=ns_kg_shared"));
  const invCalls = mockFetch((u) => ({ body: u.includes("/invalidate") ? {} : [{ id: "t1" }] }));
  try { await env.tools.get("knowledge_invalidate").execute("k5", { subject: "a", predicate: "b", object: "c" }, undefined); } catch { /* parser shape irrelevant */ }
  check("n37 knowledge_invalidate sends namespace on BOTH find and invalidate requests", invCalls.length === 2 && invCalls.every((c) => c.url.includes("namespace=ns_kg_shared")), JSON.stringify(invCalls.map((c) => c.url)));
  // ── 3. Listing accessible namespaces and interactive menu ─────────────
  setSessionNamespace(null);
  const NS_PAYLOAD = [
    { namespace: "ns_import_alpha", kind: "import", memories: 120, description: null },
    { namespace: "global", kind: "global", memories: 0, description: null },
    { namespace: "ns_orthant_shared", kind: "shared", memories: 2, description: "Studio Orthant" },
    { namespace: "ns_kellas_shared", kind: "shared", memories: 1, description: null },
    { namespace: "ns_pi-test_private", kind: "private", memories: 9, description: null },
  ];
  const nsListMock = () => mockFetch((u) => {
    if (u.includes("/namespaces")) return { body: NS_PAYLOAD };
    if (u.includes("/wakeup")) return { body: { identity: { principal: "pi-test" }, personal_essentials: [] } };
    return { body: [] };
  });

  // n38: bare command in non-UI mode does not open a dialog or fetch
  setSessionNamespace(null);
  const envNoUi = makePi({ cwd: bare });
  mod.default(envNoUi.pi);
  envNoUi.ctx.hasUI = false;
  let selectCalled = 0;
  envNoUi.ctx.ui.select = async () => { selectCalled++; return undefined; };
  calls = mockFetch(() => { throw new Error("no network expected"); });
  await envNoUi.commands.get("ijima-namespace").handler("", envNoUi.ctx);
  check("n38 bare command without UI falls back to status without select or network", selectCalled === 0 && calls.length === 0 && envNoUi.notifications.length === 1);

  // n39: tool action 'list' fetches GET /namespaces (never ?all=true) and lists walls
  const envL = makePi({ cwd: bare });
  mod.default(envL.pi);
  calls = nsListMock();
  const listRes = await envL.tools.get("ijima_namespace").execute("l1", { action: "list" }, undefined);
  check("n39 tool list queries GET /namespaces without all=true", calls.some((c) => c.url === "http://test-daemon:7373/namespaces" && !c.url.includes("all=")), JSON.stringify(calls.map((c) => c.url)));
  check("n39b tool list text contains all namespaces and kinds", NS_PAYLOAD.every((e) => listRes.content[0].text.includes(e.namespace)) && listRes.content[0].text.includes("shared") && listRes.details.ok === true);
  globalThis.fetch = async () => ({ ok: false, status: 403, text: async () => "forbidden" });
  const listDenied = await envL.tools.get("ijima_namespace").execute("l2", { action: "list" }, undefined);
  check("n39c tool list reports server refusal with ok=false in details", listDenied.details.ok === false && listDenied.content[0].text.includes("403"));

  // n40: bare command with UI opens select; picking a wall switches and persists
  setSessionNamespace(null);
  const envM = makePi({ cwd: bare });
  mod.default(envM.pi);
  let seenTitle = ""; let seenOptions = [];
  envM.ctx.ui.select = async (title, options) => { seenTitle = title; seenOptions = options; return options.find((o) => o.includes("ns_kellas_shared")); };
  envM.ctx.ui.input = async () => { throw new Error("input should not be called for a listed wall"); };
  nsListMock();
  await envM.commands.get("ijima-namespace").handler("", envM.ctx);
  check("n40 bare command in UI calls select once and switches to chosen namespace", homeNamespace() === "ns_kellas_shared" && envM.appended.at(-1)?.data?.namespace === "ns_kellas_shared");
  check("n41 menu lists personal before shared and import last", seenOptions.findIndex((o) => o.includes("ns_pi-test_private")) < seenOptions.findIndex((o) => o.includes("ns_orthant_shared")) && seenOptions.findIndex((o) => o.includes("ns_orthant_shared")) < seenOptions.findIndex((o) => o.includes("ns_import_alpha")), JSON.stringify(seenOptions));
  check("n41b menu shows description when server provides one", seenOptions.some((o) => o.includes("ns_orthant_shared") && o.includes("Studio Orthant")));
  check("n41c title names current home namespace", seenTitle.includes("personal") || seenTitle.includes("ns_"));

  // n42: Esc (select resolves undefined) leaves namespace unchanged and appends nothing
  setSessionNamespace("ns_before_shared");
  const beforeEntries = envM.appended.length;
  envM.ctx.ui.select = async () => undefined;
  nsListMock();
  await envM.commands.get("ijima-namespace").handler("", envM.ctx);
  check("n42 cancelling menu changes nothing and persists nothing", homeNamespace() === "ns_before_shared" && envM.appended.length === beforeEntries);

  // n43: choosing default row clears session override
  setSessionNamespace("ns_before_shared");
  envM.ctx.ui.select = async (_t, options) => options.find((o) => o.startsWith("default"));
  nsListMock();
  await envM.commands.get("ijima-namespace").handler("", envM.ctx);
  check("n43 choosing default in menu clears session override", homeNamespace() === "");

  // n44: choosing the 'other' row prompts via input and applies typed namespace
  envM.ctx.ui.select = async (_t, options) => options.find((o) => o.startsWith("other"));
  envM.ctx.ui.input = async () => "ns_typed_wall_shared";
  nsListMock();
  await envM.commands.get("ijima-namespace").handler("", envM.ctx);
  check("n44 'other' row prompts and sets the typed namespace", homeNamespace() === "ns_typed_wall_shared");

  // n45: explicit 'list' subcommand prints accessible walls via notify
  setSessionNamespace(null);
  envM.notifications.length = 0;
  nsListMock();
  await envM.commands.get("ijima-namespace").handler("list", envM.ctx);
  check("n45 'list' subcommand notifies with namespace list", envM.notifications.length === 1 && envM.notifications[0].msg.includes("ns_kellas_shared") && envM.notifications[0].msg.includes("ns_import_alpha"));

} finally {
  setSessionNamespace(null);
  globalThis.fetch = savedFetch;
  process.chdir(savedCwd);
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
