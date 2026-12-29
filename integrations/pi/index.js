// Copyright 2026 Industrial Algebra. Licensed under Apache-2.0.
//
// Ijima pi integration — thin TS shim that registers the Ijima memory service
// as pi tools. The wasm core (./pkg/ijima_pi.js) owns all type-safe
// request/response mapping; this file owns HTTP fetch + pi tool registration.
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build_search_request, parse_search_response, build_save_request as wasm_build_save_request, parse_save_response, build_check_duplicate_request, parse_check_duplicate_response, build_knowledge_add_request, parse_knowledge_add_response, parse_knowledge_query_response, parse_knowledge_timeline_response, } from "./pkg/ijima_pi.js";
// One multi-capability Schubert GrantToken (env `IJIMA_TOKEN`) admits
// every route below; the server's geometric `may()` checks containment
// per-request. See ijimaFetch().
/** URL-file candidates, first hit wins (sibling of the token file). */
const URL_FILES = [
    process.env.IJIMA_URL_FILE,
    "~/.config/ijima/url",
].filter((p) => Boolean(p));
/** Expand a leading `~` to the user's home directory
 *  (`IJIMA_HOME` overrides — for containers and tests). */
function expandHome(raw) {
    if (!raw.startsWith("~"))
        return raw;
    const home = (process.env.IJIMA_HOME || "").trim() || os.homedir();
    return home + raw.slice(1);
}
/**
 * Finds the nearest valid `.pi/ijima.json` walking up from the process cwd,
 * returning both its path and the normalized keys.
 */
function findProjectConfigFile() {
    let dir = process.cwd();
    for (;;) {
        const candidate = path.join(dir, ".pi", "ijima.json");
        try {
            const raw = fs.readFileSync(candidate, "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
                const o = parsed;
                const str = (k) => typeof o[k] === "string" ? o[k].trim() || undefined : undefined;
                const cfg = {};
                const ns = str("namespace");
                const url = str("url");
                const tf = str("token_file");
                if (ns)
                    cfg.namespace = ns;
                if (url)
                    cfg.url = url;
                if (tf)
                    cfg.token_file = tf;
                return { path: candidate, cfg };
            }
        }
        catch {
            // absent or invalid — keep walking
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
/**
 * Reads the nearest `.pi/ijima.json` walking up from the process cwd —
 * the repo declares which wall it belongs to, so an org repo cloned
 * anywhere lands in its namespace on first launch. Invalid JSON is
 * ignored silently (a broken config never breaks the session).
 */
export function resolveProjectConfig() {
    return findProjectConfigFile()?.cfg ?? {};
}
function readUrlFile() {
    for (const raw of URL_FILES) {
        try {
            const u = fs.readFileSync(expandHome(raw), "utf8").trim();
            if (u)
                return u.replace(/\/$/, "");
        }
        catch {
            // absent — next candidate
        }
    }
    return null;
}
/** Daemon URL: env → project file → well-known file → default. */
export function resolveIjimaUrl() {
    return ((process.env.IJIMA_URL ?? "").trim() ||
        resolveProjectConfig().url ||
        readUrlFile() ||
        "http://127.0.0.1:7373");
}
/** Token-file candidates, first hit wins (0600 files, user-owned). */
function tokenFileCandidates() {
    return [
        process.env.IJIMA_TOKEN_FILE,
        resolveProjectConfig().token_file,
        "~/.config/ijima/token",
    ].filter((p) => Boolean(p && p.trim()));
}
function readTokenFile() {
    for (const raw of tokenFileCandidates()) {
        try {
            const t = fs.readFileSync(expandHome(raw), "utf8").trim();
            if (t)
                return t;
        }
        catch {
            // absent/unreadable — next candidate
        }
    }
    return null;
}
/** Bearer token: env → file chain (env file → project file → well-known). */
export function resolveIjimaToken() {
    return (process.env.IJIMA_TOKEN ?? "").trim() || readTokenFile();
}
/** Per-session override set by `/ijima-namespace`, `ijima_namespace`, or
 * `--ijima-namespace`. `null` = no session override. Kept in memory (not in
 * `process.env`) so clearing it restores the env/file chain exactly. */
let sessionNamespace = null;
/** Set or clear the in-process session namespace override (blank clears). */
export function setSessionNamespace(ns) {
    const trimmed = typeof ns === "string" ? ns.trim() : "";
    sessionNamespace = trimmed ? trimmed : null;
}
/**
 * The agent's home namespace: session override → env `IJIMA_NAMESPACE` →
 * the project's `.pi/ijima.json` → "" (the caller's personal namespace,
 * server default). Resolved per call — never cached across cwd changes.
 */
export function homeNamespace() {
    return (sessionNamespace ||
        (process.env.IJIMA_NAMESPACE ?? "").trim() ||
        resolveProjectConfig().namespace ||
        "");
}
/** Home namespace plus where it came from (for status reports and diagnostics). */
export function homeNamespaceInfo() {
    if (sessionNamespace)
        return { namespace: sessionNamespace, source: "session" };
    const envNs = (process.env.IJIMA_NAMESPACE ?? "").trim();
    if (envNs)
        return { namespace: envNs, source: "env" };
    const found = findProjectConfigFile();
    if (found?.cfg.namespace) {
        return { namespace: found.cfg.namespace, source: "project", configPath: found.path };
    }
    return { namespace: "", source: "personal" };
}
/** Appends `?namespace=<ns>` for an explicit target namespace (e.g. probes). */
function withExplicitNs(p, ns) {
    return p + (p.includes("?") ? "&" : "?") + `namespace=${encodeURIComponent(ns)}`;
}
/** Appends `?namespace=` (or `&`) for a captured namespace (empty = raw). */
export function withNamespace(path, ns) {
    if (!ns)
        return path;
    return path + (path.includes("?") ? "&" : "?") + `namespace=${encodeURIComponent(ns)}`;
}
/** Appends `?namespace=` (or `&`) when a home namespace is configured. */
export function withHome(path) {
    return withNamespace(path, homeNamespace());
}
/** Deterministic content-derived memory id: same content -> same id. */
async function contentId(content) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
    const bytes = new Uint8Array(digest).slice(0, 8);
    let id = "";
    for (const b of bytes)
        id += b.toString(16).padStart(2, "0");
    return `mem_${id}`;
}
async function ijimaFetch(path, cap, init, signal) {
    // URL resolution: env → project file → well-known file — a configured
    // host needs no shell env at all.
    const ijimaUrl = resolveIjimaUrl();
    // Token resolution: env → file chain. The fallback kills the whole
    // "shell didn't export it" failure class — systemd units, cron, agent
    // tabs, non-login shells all just work.
    const token = resolveIjimaToken();
    if (!token) {
        return {
            ok: false,
            status: 0,
            text: `Error: IJIMA_TOKEN not set. Mint a grant token (route requires '${cap}') with: ijima token issue --principal <p> --capabilities memory:read,memory:write,knowledge:read,knowledge:write`,
        };
    }
    try {
        const response = await fetch(`${ijimaUrl}${path}`, {
            ...init,
            signal,
            headers: {
                ...(init?.body ? { "Content-Type": "application/json" } : {}),
                Authorization: `Bearer ${token}`,
                ...init?.headers,
            },
        });
        return {
            ok: response.ok,
            status: response.status,
            text: await response.text(),
        };
    }
    catch (err) {
        return {
            ok: false,
            status: 0,
            text: `Memory unavailable: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}
function errorContent(status, text) {
    return {
        content: [
            {
                type: "text",
                text: `Ijima error (${status}): ${text}`,
            },
        ],
        details: {},
    };
}
function parseError(msg) {
    return {
        content: [{ type: "text", text: `Parse error: ${msg}` }],
        details: {},
    };
}
// ---------------------------------------------------------------------------
// build_save_request — the wasm builder plus the v0.4.0 trust-machinery
// extras. Kept in TS because the wasm core's signature is frozen for this
// unit (no Rust edits): the extras are added to the parsed body ONLY when
// present, so absent params leave the server defaults (Interpreted, no
// citations, no supersede link) in place. Exported for the offline tests.
// ---------------------------------------------------------------------------
/**
 * Build the JSON body for `POST /memories`.
 *
 * @param extras v0.4.0 extras. Each key is written to the body only when
 *   it is not `undefined` — an absent `evidence`/`citations`/`supersedes`
 *   must not appear in the body at all.
 */
export function build_save_request(id, content, project, topic, importance, extras) {
    const body = JSON.parse(wasm_build_save_request(id, content, project, topic, importance));
    if (extras) {
        if (extras.evidence !== undefined)
            body.evidence = extras.evidence;
        if (extras.citations !== undefined)
            body.citations = extras.citations;
        if (extras.supersedes !== undefined)
            body.supersedes = extras.supersedes;
    }
    return JSON.stringify(body);
}
// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------
export default function (pi) {
    pi.registerFlag("ijima-namespace", {
        description: "Set the Ijima home namespace for this session (overrides IJIMA_NAMESPACE and .pi/ijima.json)",
        type: "string",
        default: "",
    });
    // ----- memory_search (POST /memories/search, memory:read) -----
    pi.registerTool({
        name: "memory_search",
        label: "Memory Search",
        description: "Search persistent agent memory across projects using semantic similarity." +
            " Finds past conversations, decisions, and context matching the query.",
        parameters: Type.Object({
            query: Type.String({
                description: "What to search for (natural language)",
            }),
            project: Type.Optional(Type.String({ description: "Filter to a specific project" })),
            topic: Type.Optional(Type.String({ description: "Filter to a specific topic" })),
            n_results: Type.Optional(Type.Number({ description: "Number of results (default: 5, max: 20)" })),
        }),
        async execute(_tid, params, signal) {
            const body = build_search_request(params.query, params.n_results ?? 5, undefined);
            const { ok, status, text } = await ijimaFetch("/memories/search", "memory:read", { method: "POST", body }, signal);
            if (!ok)
                return errorContent(status, text);
            const hits = JSON.parse(parse_search_response(text));
            if (hits && typeof hits === "object" && "error" in hits) {
                return parseError(hits.error);
            }
            if (!Array.isArray(hits)) {
                return {
                    content: [
                        { type: "text", text: "No memories found matching your query." },
                    ],
                    details: {},
                };
            }
            let matched = hits;
            if (params.project)
                matched = matched.filter((h) => h.project === params.project);
            if (params.topic)
                matched = matched.filter((h) => h.topic === params.topic);
            if (matched.length === 0) {
                return {
                    content: [
                        { type: "text", text: "No memories found matching your query." },
                    ],
                    details: {},
                };
            }
            const lines = matched.map((h, i) => `${i + 1}. [${(h.similarity * 100).toFixed(1)}%] ${h.text} (${h.project}/${h.topic}, ${h.timestamp})`);
            return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
        },
    });
    // ----- memory_save (POST /memories, memory:write) -----
    pi.registerTool({
        name: "memory_save",
        label: "Memory Save",
        description: "Explicitly save a piece of information to persistent memory." +
            " Use for important decisions, facts, or context to remember across sessions." +
            " Claims you directly observed should pass evidence: \"Observed\" with citations; corrections pass supersedes.",
        parameters: Type.Object({
            content: Type.String({
                description: "The information to remember (include context)",
            }),
            project: Type.Optional(Type.String({ description: "Project this belongs to" })),
            topic: Type.Optional(Type.String({
                description: "Topic category (e.g. 'auth', 'database', 'architecture')",
            })),
            importance: Type.Optional(Type.Number({
                description: "Importance weight 0.0-1.0 (default: 0.8 for manual saves). Higher = more likely to appear in wake-up.",
            })),
            evidence: Type.Optional(Type.Union([Type.Literal("Observed"), Type.Literal("Interpreted")], {
                description: "Evidence grade. Observed = you directly witnessed this " +
                    "(command output, file content, an event in this session) " +
                    "— requires >= 1 citation and the server rejects otherwise. " +
                    "Interpreted (default) = inference, judgment, or summary " +
                    "about artifacts.",
            })),
            citations: Type.Optional(Type.Array(Type.Object({
                kind: Type.Union([
                    Type.Literal("Commit"),
                    Type.Literal("Report"),
                    Type.Literal("Session"),
                    Type.Literal("File"),
                    Type.Literal("Url"),
                ], { description: "Artifact kind the locator points at" }),
                locator: Type.String({
                    description: "Opaque locator: commit sha, report path, session id, " +
                        "file path, or URL",
                }),
            }), {
                description: "Citations grounding an Observed grade " +
                    "(no citation, no observed claim)",
            })),
            supersedes: Type.Optional(Type.String({
                description: "Id of the memory this one corrects. Superseded memories " +
                    "drop out of wake-up/search/browse regardless of importance " +
                    "— the correction displaces its target. Chain by superseding " +
                    "the successor, not the already-superseded original.",
            })),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            const id = await contentId(params.content);
            const body = build_save_request(id, params.content, params.project ?? "general", params.topic ?? "general", params.importance, {
                evidence: params.evidence,
                citations: params.citations,
                supersedes: params.supersedes,
            });
            const { ok, status, text } = await ijimaFetch(withNamespace("/memories", ns), "memory:write", { method: "POST", body }, signal);
            if (!ok)
                return errorContent(status, text);
            const result = JSON.parse(parse_save_response(text));
            if (result.error)
                return parseError(result.error);
            return {
                content: [
                    { type: "text", text: `Saved memory: ${result.id}` },
                ],
                details: {},
            };
        },
    });
    // ----- memory_delete (DELETE /memories/{id}, memory:write) -----
    pi.registerTool({
        name: "memory_delete",
        label: "Memory Delete",
        description: "Delete a specific memory by ID. Irreversible.",
        parameters: Type.Object({
            id: Type.String({
                description: "The memory ID to delete (e.g. 'mem_abc123')",
            }),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            const { ok, status, text } = await ijimaFetch(withNamespace(`/memories/${encodeURIComponent(params.id)}`, ns), "memory:write", { method: "DELETE" }, signal);
            if (!ok)
                return errorContent(status, text);
            return {
                content: [
                    { type: "text", text: `Deleted memory: ${params.id}` },
                ],
                details: {},
            };
        },
    });
    // ----- memory_check_duplicate (POST /memories/check, memory:read) -----
    pi.registerTool({
        name: "memory_check_duplicate",
        label: "Memory Check Duplicate",
        description: "Check if content already exists in memory before storing." +
            " Returns the existing ID or null.",
        parameters: Type.Object({
            content: Type.String({ description: "Content to check for duplicates" }),
            threshold: Type.Optional(Type.Number({
                description: "Similarity threshold 0-1 (not used by Ijima — exact content-hash dedup)",
            })),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            const body = build_check_duplicate_request(params.content);
            const { ok, status, text } = await ijimaFetch(withNamespace("/memories/check", ns), "memory:read", { method: "POST", body }, signal);
            if (!ok)
                return errorContent(status, text);
            const result = JSON.parse(parse_check_duplicate_response(text));
            if (result.error)
                return parseError(result.error);
            if (result.duplicate) {
                return {
                    content: [
                        { type: "text", text: `Duplicate found: ${result.duplicate}` },
                    ],
                    details: {},
                };
            }
            return {
                content: [{ type: "text", text: "No duplicate found." }],
                details: {},
            };
        },
    });
    // ----- knowledge_add (POST /kg/triples, knowledge:write) -----
    pi.registerTool({
        name: "knowledge_add",
        label: "Knowledge Add",
        description: "Add a structured fact (triple) to the knowledge graph.",
        parameters: Type.Object({
            subject: Type.String({
                description: "The subject entity (e.g. 'myapp', 'Alice')",
            }),
            predicate: Type.String({
                description: "The relationship (e.g. 'uses', 'depends_on', 'decided')",
            }),
            object: Type.String({
                description: "The object entity (e.g. 'PostgreSQL', 'React')",
            }),
            valid_from: Type.Optional(Type.String({
                description: "When this fact became true (ISO date)",
            })),
            valid_to: Type.Optional(Type.String({
                description: "Ignored by Ijima — accepted for pi-mempalace compat",
            })),
            project: Type.Optional(Type.String({
                description: "Ignored by Ijima — KG is namespace-scoped server-side",
            })),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            const body = build_knowledge_add_request(params.subject, params.predicate, params.object, params.valid_from ?? null, null);
            const { ok, status, text } = await ijimaFetch(withNamespace("/kg/triples", ns), "knowledge:write", { method: "POST", body }, signal);
            if (!ok)
                return errorContent(status, text);
            const triple = JSON.parse(parse_knowledge_add_response(text));
            if (triple.error)
                return parseError(triple.error);
            return {
                content: [
                    {
                        type: "text",
                        text: `Added fact: ${triple.subject} ${triple.predicate} ${triple.object} (${triple.id})${triple.valid_from ? `, valid from ${triple.valid_from}` : ""}`,
                    },
                ],
                details: {},
            };
        },
    });
    // ----- knowledge_query (GET /kg/entities/{id}, knowledge:read) -----
    pi.registerTool({
        name: "knowledge_query",
        label: "Knowledge Query",
        description: "Query facts about an entity.",
        parameters: Type.Object({
            entity: Type.String({
                description: "The entity to query (e.g. 'myapp', 'PostgreSQL')",
            }),
            at_time: Type.Optional(Type.String({
                description: "Ignored by Ijima — accepted for pi-mempalace compat",
            })),
            project: Type.Optional(Type.String({
                description: "Ignored by Ijima — accepted for pi-mempalace compat",
            })),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            const { ok, status, text } = await ijimaFetch(withNamespace(`/kg/entities/${encodeURIComponent(params.entity)}`, ns), "knowledge:read", undefined, signal);
            if (!ok)
                return errorContent(status, text);
            const rec = JSON.parse(parse_knowledge_query_response(text));
            if (rec.error)
                return parseError(rec.error);
            const name = rec.entity_name ?? params.entity;
            const lines = [
                `Entity: ${name} (${rec.entity_type ?? "unknown"})`,
                `  Outgoing: ${rec.outgoing.length} triples`,
                `  Incoming: ${rec.incoming.length} triples`,
            ];
            for (const t of [...rec.outgoing, ...rec.incoming].slice(0, 15)) {
                const ts = t.valid_from ? ` (${t.valid_from})` : "";
                lines.push(`  ${t.subject} ${t.predicate} ${t.object}${ts}`);
            }
            return {
                content: [{ type: "text", text: lines.join("\n") }],
                details: {},
            };
        },
    });
    // ----- knowledge_status (GET /kg/stats, knowledge:read) -----
    pi.registerTool({
        name: "knowledge_status",
        label: "Knowledge Status",
        description: "Overview of the knowledge graph.",
        parameters: Type.Object({}),
        async execute(_tid, _params, signal) {
            const ns = homeNamespace();
            const { ok, status, text } = await ijimaFetch(withNamespace("/kg/stats", ns), "knowledge:read", undefined, signal);
            if (!ok)
                return errorContent(status, text);
            const stats = JSON.parse(text);
            return {
                content: [
                    {
                        type: "text",
                        text: `Knowledge graph: ${stats.entities} entities, ${stats.triples} triples`,
                    },
                ],
                details: {},
            };
        },
    });
    // ----- knowledge_invalidate (POST /kg/triples/{id}/invalidate, knowledge:write) -----
    // Two-step: find the triple by (subject,predicate,object), then invalidate it.
    pi.registerTool({
        name: "knowledge_invalidate",
        label: "Knowledge Invalidate",
        description: "Mark a knowledge graph fact as no longer true." +
            " Finds by subject/predicate/object, then invalidates by id.",
        parameters: Type.Object({
            subject: Type.String({
                description: "The subject entity",
            }),
            predicate: Type.String({
                description: "The relationship",
            }),
            object: Type.String({
                description: "The object entity",
            }),
            ended: Type.Optional(Type.String({
                description: "When it stopped being true (ignored by Ijima, accepts for compat)",
            })),
        }),
        async execute(_tid, params, signal) {
            const ns = homeNamespace();
            // Step 1: find the triple
            const qs = `subject=${encodeURIComponent(params.subject)}&predicate=${encodeURIComponent(params.predicate)}&object=${encodeURIComponent(params.object)}`;
            const find = await ijimaFetch(withNamespace(`/kg/triples?${qs}`, ns), "knowledge:read", undefined, signal);
            if (!find.ok)
                return errorContent(find.status, find.text);
            const triples = JSON.parse(find.text);
            if (!Array.isArray(triples) || triples.length === 0) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `No fact found matching: ${params.subject} ${params.predicate} ${params.object}`,
                        },
                    ],
                    details: {},
                };
            }
            // Step 2: invalidate the first match
            const tripleId = triples[0].id;
            const inv = await ijimaFetch(withNamespace(`/kg/triples/${encodeURIComponent(tripleId)}/invalidate`, ns), "knowledge:write", { method: "POST" }, signal);
            if (!inv.ok)
                return errorContent(inv.status, inv.text);
            return {
                content: [
                    {
                        type: "text",
                        text: `Invalidated fact: ${tripleId} (${params.subject} ${params.predicate} ${params.object})`,
                    },
                ],
                details: {},
            };
        },
    });
    // ----- knowledge_timeline (GET /kg/timeline, knowledge:read) -----
    pi.registerTool({
        name: "knowledge_timeline",
        label: "Knowledge Timeline",
        description: "Chronological timeline of facts in the knowledge graph.",
        parameters: Type.Object({
            entity: Type.Optional(Type.String({
                description: "Ignored by Ijima — accepts for pi-mempalace compat",
            })),
        }),
        async execute(_tid, _params, signal) {
            const ns = homeNamespace();
            const { ok, status, text } = await ijimaFetch(withNamespace("/kg/timeline", ns), "knowledge:read", undefined, signal);
            if (!ok)
                return errorContent(status, text);
            const triples = JSON.parse(parse_knowledge_timeline_response(text));
            if (triples.error)
                return parseError(triples.error);
            if (!Array.isArray(triples) || triples.length === 0) {
                return {
                    content: [
                        { type: "text", text: "Knowledge graph timeline is empty." },
                    ],
                    details: {},
                };
            }
            const lines = triples.map((t) => {
                const from = t.valid_from ? ` (${t.valid_from})` : "";
                const to = t.valid_to ? ` → ${t.valid_to}` : "";
                return `${t.subject} ${t.predicate} ${t.object}${from}${to}`;
            });
            return {
                content: [{ type: "text", text: lines.join("\n") }],
                details: {},
            };
        },
    });
    // ---------------------------------------------------------------------
    // Auto-capture + wake-up (pi-mempalace parity) — the loop-closers.
    // Without these the tools exist but nothing reminds the agent they're
    // there, and conversations evaporate unless saved by hand.
    // ---------------------------------------------------------------------
    let wakeUpText = null;
    let knownPrincipal = null;
    const refreshWakeUp = async () => {
        const ns = homeNamespace();
        const { ok, text } = await ijimaFetch(withNamespace("/wakeup", ns), "memory:read", {
            method: "GET",
        });
        if (homeNamespace() !== ns)
            return;
        if (!ok) {
            wakeUpText = null;
            return;
        }
        try {
            const w = JSON.parse(text);
            if (typeof w.identity?.principal === "string" && w.identity.principal) {
                knownPrincipal = w.identity.principal;
            }
            const parts = [];
            if (Array.isArray(w.personal_essentials) && w.personal_essentials.length) {
                parts.push("### Essentials (from your memory)\n" +
                    w.personal_essentials
                        .slice(0, 20)
                        .map((m) => `- ${(m.content ?? "").slice(0, 200)}`)
                        .join("\n"));
            }
            if (Array.isArray(w.doctrine) && w.doctrine.length) {
                parts.push("### Doctrine\n" +
                    w.doctrine
                        .slice(0, 20)
                        .map((m) => `- ${(m.content ?? "").slice(0, 200)}`)
                        .join("\n"));
            }
            wakeUpText = parts.length ? parts.join("\n\n") : null;
        }
        catch {
            wakeUpText = null;
        }
    };
    // ---------------------------------------------------------------------
    // Home namespace control: `/ijima-namespace` command, `ijima_namespace`
    // tool, `--ijima-namespace` flag, `appendEntry` persistence per session.
    // ---------------------------------------------------------------------
    const NAMESPACE_ENTRY_TYPE = "ijima-home-namespace";
    const deriveNamespaceOverride = (branch) => {
        try {
            if (!branch || typeof branch.length !== "number") {
                return null;
            }
            const list = branch;
            for (let i = list.length - 1; i >= 0; i--) {
                const e = list[i];
                if (e?.type === "custom" && e?.customType === NAMESPACE_ENTRY_TYPE) {
                    const v = e?.data?.namespace;
                    return typeof v === "string" && v.trim() ? v.trim() : null;
                }
            }
        }
        catch {
            return null;
        }
        return null;
    };
    const restoreNamespaceFromBranch = (ctx) => {
        let branch = null;
        try {
            branch = ctx?.sessionManager?.getBranch?.();
        }
        catch {
            branch = null;
        }
        setSessionNamespace(deriveNamespaceOverride(branch));
    };
    const updateNamespaceStatus = (ctx) => {
        try {
            if (ctx?.hasUI && typeof ctx.ui?.setStatus === "function") {
                const ns = homeNamespace();
                ctx.ui.setStatus("ijima-home", ns ? `ijima:${ns}` : undefined);
            }
        }
        catch {
            // footer status is best-effort
        }
    };
    const refresh = async (ctx) => {
        await refreshWakeUp();
        updateNamespaceStatus(ctx);
    };
    const standingNamespaceInfo = () => {
        const envNs = (process.env.IJIMA_NAMESPACE ?? "").trim();
        if (envNs)
            return { namespace: envNs, source: "env" };
        const found = findProjectConfigFile();
        if (found?.cfg.namespace) {
            return { namespace: found.cfg.namespace, source: "project", configPath: found.path };
        }
        return { namespace: "", source: "none" };
    };
    const namespaceStatusText = () => {
        const info = homeNamespaceInfo();
        const standing = standingNamespaceInfo();
        const defaultText = standing.source === "none"
            ? "personal (source: none)"
            : `${standing.namespace} (source: ${standing.source})`;
        if (info.source === "personal") {
            return ("Ijima home namespace: personal (server default ns_<principal>_private; " +
                "no session override, IJIMA_NAMESPACE unset, no .pi/ijima.json namespace). " +
                `Default: ${defaultText}.`);
        }
        const where = info.source === "session"
            ? "session override (/ijima-namespace or --ijima-namespace)"
            : info.source === "env"
                ? "IJIMA_NAMESPACE environment variable"
                : `.pi/ijima.json (${info.configPath})`;
        const suffix = info.source === "session"
            ? ` Default (clears session override): ${defaultText}.`
            : ` Default (no session override): ${defaultText}.`;
        return `Ijima home namespace: ${info.namespace} (source: ${where}).${suffix}`;
    };
    const validNamespaceToken = (ns) => typeof ns === "string" && ns.trim().length > 0 && !/\s/.test(ns.trim());
    const grantCommand = (ns, who) => `curl -X POST "$IJIMA_URL/namespaces/grant" -H "Authorization: Bearer $IJIMA_ADMIN_TOKEN" ` +
        `-H 'Content-Type: application/json' ` +
        `-d '{"namespace":"${ns}","principal":"${who}"}'`;
    const probeNamespace = async (ns) => {
        const res = await ijimaFetch(withExplicitNs("/memories?limit=1", ns), "memory:read", {
            method: "GET",
        });
        if (res.ok)
            return { ok: true, message: "" };
        if (res.status === 403) {
            let principal = knownPrincipal;
            if (!principal) {
                const w = await ijimaFetch("/wakeup", "memory:read", { method: "GET" });
                if (w.ok) {
                    try {
                        const p = JSON.parse(w.text)?.identity?.principal;
                        if (typeof p === "string" && p) {
                            principal = p;
                            knownPrincipal = p;
                        }
                    }
                    catch {
                        // leave principal unknown
                    }
                }
            }
            const who = principal ?? "<principal>";
            return {
                ok: false,
                message: `REFUSED: namespace "${ns}" returned HTTP 403 for principal ${who}. ` +
                    "Shared walls are membership-gated and the name must be exact " +
                    "(e.g. ns_kellas_shared, ns_orthant_shared). An admin can grant access: " +
                    grantCommand(ns, who) + " . Or pass 'force' to set it without checking.",
            };
        }
        if (res.status === 0) {
            const url = resolveIjimaUrl();
            return {
                ok: false,
                message: `REFUSED: could not verify namespace "${ns}" — daemon unreachable at ${url}. ` +
                    "The principal cannot be determined while offline. " +
                    "An admin can grant access once the daemon is reachable: " +
                    grantCommand(ns, "<principal>") + " . Pass 'force' to set it anyway.",
            };
        }
        return {
            ok: false,
            message: `REFUSED: could not verify namespace "${ns}" (HTTP ${res.status}): ${res.text.slice(0, 200)}. Pass 'force' to set it anyway.`,
        };
    };
    const applySetNamespace = async (ns, force, persist, ctx) => {
        if (!validNamespaceToken(ns)) {
            return { ok: false, text: `REFUSED: "${ns}" is not a valid namespace name (one non-space token required).` };
        }
        const clean = ns.trim();
        if (!force) {
            const probe = await probeNamespace(clean);
            if (!probe.ok)
                return { ok: false, text: probe.message };
        }
        setSessionNamespace(clean);
        if (persist)
            pi.appendEntry(NAMESPACE_ENTRY_TYPE, { namespace: sessionNamespace });
        await refresh(ctx);
        return {
            ok: true,
            text: namespaceStatusText() +
                ". Saves, auto-captures, knowledge_* and wake-up now use it; memory_search stays scope=visible.",
        };
    };
    const applyClearNamespace = async (persist, ctx) => {
        setSessionNamespace(null);
        if (persist)
            pi.appendEntry(NAMESPACE_ENTRY_TYPE, { namespace: null });
        await refresh(ctx);
        return namespaceStatusText() + ". Session override cleared.";
    };
    /** Sort project-useful walls first: own private, shared, global, then imports. */
    const namespaceRank = (kind) => kind === "private" ? 0 : kind === "shared" ? 1 : kind === "global" ? 2 : kind === "import" ? 3 : 4;
    const fetchNamespaces = async () => {
        const res = await ijimaFetch("/namespaces", "memory:read", { method: "GET" });
        if (!res.ok) {
            return {
                ok: false,
                text: `Could not list namespaces from GET /namespaces (HTTP ${res.status}): ${res.text.slice(0, 200)}`,
            };
        }
        try {
            const parsed = JSON.parse(res.text);
            if (!Array.isArray(parsed)) {
                return { ok: false, text: "Unexpected response from GET /namespaces (expected a list)." };
            }
            const list = [];
            for (const raw of parsed) {
                const e = raw;
                if (!e || typeof e.namespace !== "string" || !e.namespace)
                    continue;
                list.push({
                    namespace: e.namespace,
                    kind: typeof e.kind === "string" ? e.kind : "wall",
                    memories: typeof e.memories === "number" ? e.memories : 0,
                    ...(typeof e.description === "string" && e.description ? { description: e.description } : {}),
                });
            }
            list.sort((a, b) => namespaceRank(a.kind) - namespaceRank(b.kind) || a.namespace.localeCompare(b.namespace));
            return { ok: true, list };
        }
        catch (err) {
            return { ok: false, text: `Could not parse GET /namespaces response: ${err instanceof Error ? err.message : String(err)}` };
        }
    };
    const formatNamespaceEntry = (e, current) => {
        const count = `${e.memories} ${e.memories === 1 ? "memory" : "memories"}`;
        const desc = e.description ? ` — ${e.description}` : "";
        const cur = e.namespace === current ? " (current home)" : "";
        return `${e.namespace}  [${e.kind}, ${count}]${desc}${cur}`;
    };
    const fallbackLabel = () => {
        const envNs = (process.env.IJIMA_NAMESPACE ?? "").trim();
        if (envNs)
            return `${envNs} (IJIMA_NAMESPACE)`;
        const f = findProjectConfigFile();
        if (f?.cfg.namespace)
            return `${f.cfg.namespace} (.pi/ijima.json)`;
        return "personal (ns_<principal>_private)";
    };
    const listNamespacesResult = async () => {
        const r = await fetchNamespaces();
        if (r.ok === false)
            return { ok: false, text: `${r.text}. Current home: ${homeNamespace() || "personal"}.` };
        const current = homeNamespace();
        const lines = r.list.map((e) => `  ${formatNamespaceEntry(e, current)}`);
        return {
            ok: true,
            text: `Accessible Ijima namespaces (GET /namespaces, ${r.list.length} walls):\n` +
                (lines.length ? lines.join("\n") : "  (none returned)") +
                `\nCurrent home: ${current || "personal (ns_<principal>_private)"}. Switch with /ijima-namespace <ns> or ijima_namespace action='set'.`,
        };
    };
    const openNamespaceMenu = async (ctx) => {
        const r = await fetchNamespaces();
        if (r.ok === false) {
            ctx.ui.notify(`${r.text}. Use /ijima-namespace <ns> to set one directly.`, "error");
            return;
        }
        const current = homeNamespace();
        const DEFAULT_LABEL = `default (clear session override → ${fallbackLabel()})`;
        const OTHER_LABEL = "other… (type a namespace name not listed)";
        const labels = [
            ...r.list.map((e) => formatNamespaceEntry(e, current)),
            DEFAULT_LABEL,
            OTHER_LABEL,
        ];
        const title = `Ijima home namespace — current: ${current || "personal"} — select a wall`;
        const picked = await ctx.ui.select(title, labels);
        if (typeof picked !== "string" || !labels.includes(picked)) {
            ctx.ui.notify("No namespace selected.", "info");
            return;
        }
        let out;
        if (picked === DEFAULT_LABEL) {
            out = { ok: true, text: await applyClearNamespace(true, ctx) };
        }
        else if (picked === OTHER_LABEL) {
            const typed = typeof ctx.ui.input === "function" ? await ctx.ui.input("Ijima home namespace", "ns_...") : undefined;
            if (!typed || !typed.trim()) {
                ctx.ui.notify("No namespace selected.", "info");
                return;
            }
            out = await applySetNamespace(typed.trim(), false, true, ctx);
        }
        else {
            const row = r.list[labels.indexOf(picked)];
            if (!row) {
                ctx.ui.notify("No namespace selected.", "info");
                return;
            }
            out = await applySetNamespace(row.namespace, false, true, ctx);
        }
        ctx.ui.notify(out.text, out.ok ? "info" : "error");
    };
    const USAGE = "Usage: /ijima-namespace [menu] | status | list | <namespace> [force] | default " +
        "(aliases: reset, clear, off)";
    pi.registerCommand("ijima-namespace", {
        description: "Show, pick, or set this session's Ijima home namespace (/ijima-namespace opens a menu; or <ns> | list | default)",
        getArgumentCompletions: (prefix) => {
            const items = ["menu", "status", "list", "default"]
                .filter((v) => v.startsWith(prefix))
                .map((v) => ({ value: v, label: v }));
            return items.length ? items : null;
        },
        handler: async (args, ctx) => {
            const raw = (args ?? "").trim();
            const tokens = raw ? raw.split(/\s+/) : [];
            const forceIdx = tokens.indexOf("force");
            const force = forceIdx >= 0;
            if (forceIdx >= 0)
                tokens.splice(forceIdx, 1);
            if (tokens.length === 1 && tokens[0] === "status") {
                ctx.ui.notify(namespaceStatusText(), "info");
                return;
            }
            if (tokens.length === 1 && tokens[0] === "list") {
                const res = await listNamespacesResult();
                ctx.ui.notify(res.text, res.ok ? "info" : "error");
                return;
            }
            if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === "menu")) {
                if (ctx.hasUI === false) {
                    const content = namespaceStatusText() +
                        " Non-interactive session: use the ijima_namespace tool (action status | set | default | list).";
                    if (typeof pi.sendMessage === "function") {
                        pi.sendMessage({ customType: "ijima-namespace-status", content, display: true }, { triggerTurn: false, deliverAs: "nextTurn" });
                    }
                    else {
                        ctx.ui.notify(content, "info");
                    }
                }
                else if (typeof ctx.ui.select === "function") {
                    await openNamespaceMenu(ctx);
                }
                else {
                    ctx.ui.notify(namespaceStatusText() +
                        " (non-interactive mode — use /ijima-namespace list to list accessible walls or pass a namespace name)", "info");
                }
                return;
            }
            if (tokens.length === 1 && ["default", "reset", "clear", "off"].includes(tokens[0])) {
                const text = await applyClearNamespace(true, ctx);
                ctx.ui.notify(text, "info");
                return;
            }
            if (tokens.length !== 1) {
                ctx.ui.notify(USAGE, "error");
                return;
            }
            const res = await applySetNamespace(tokens[0], force, true, ctx);
            ctx.ui.notify(res.text, res.ok ? "info" : "error");
        },
    });
    pi.registerTool({
        name: "ijima_namespace",
        label: "Ijima Namespace",
        executionMode: "sequential",
        description: "Show or change this session's Ijima home namespace (saves, auto-captures, knowledge_*, wake-up). " +
            "action='status' reports the namespace and its source; 'list' returns the namespaces this token can access " +
            "(from GET /namespaces); 'set' points this session at `namespace` " +
            "(verified on the daemon unless force=true; survives session resume); 'default' (alias 'clear') removes " +
            "the session override. memory_search always stays scope=visible.",
        parameters: Type.Object({
            action: Type.Union([
                Type.Literal("status"),
                Type.Literal("list"),
                Type.Literal("set"),
                Type.Literal("default"),
                Type.Literal("clear"),
            ]),
            namespace: Type.Optional(Type.String({
                description: "Exact namespace name, e.g. ns_kellas_shared or ns_orthant_shared (required for set)",
            })),
            force: Type.Optional(Type.Boolean({
                description: "Skip the daemon access check for set (default false)",
            })),
        }),
        async execute(_tid, params, _signal, _onUpdate, ctx) {
            const force = params.force ?? false;
            let out;
            if (params.action === "status") {
                out = { ok: true, text: namespaceStatusText() };
            }
            else if (params.action === "list") {
                out = await listNamespacesResult();
            }
            else if (params.action === "default" || params.action === "clear") {
                out = { ok: true, text: await applyClearNamespace(true, ctx) };
            }
            else if (params.action === "set") {
                out = params.namespace
                    ? await applySetNamespace(params.namespace, force, true, ctx)
                    : { ok: false, text: "REFUSED: namespace is required for action='set'." };
            }
            else {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Error: unknown action "${String(params?.action)}". Valid actions: status | list | set | default.`,
                        },
                    ],
                    details: { ok: false },
                };
            }
            const info = homeNamespaceInfo();
            return {
                content: [{ type: "text", text: out.text }],
                details: { ok: out.ok, namespace: info.namespace, source: info.source },
            };
        },
    });
    pi.on("session_start", async (event, ctx) => {
        const reason = event?.reason;
        if (reason === "startup" || reason === "new") {
            const rawFlag = pi.getFlag("ijima-namespace");
            const flagNs = typeof rawFlag === "string" ? rawFlag.trim() : "";
            if (flagNs) {
                let branchNs = null;
                try {
                    branchNs = deriveNamespaceOverride(ctx?.sessionManager?.getBranch?.());
                }
                catch {
                    branchNs = null;
                }
                if (branchNs !== flagNs) {
                    pi.appendEntry(NAMESPACE_ENTRY_TYPE, { namespace: flagNs });
                }
            }
        }
        // The active branch is the single source of the override on every
        // reason (startup/new included: the flag was appended above).
        restoreNamespaceFromBranch(ctx);
        await refresh(ctx);
    });
    pi.on("session_tree", async (_event, ctx) => {
        restoreNamespaceFromBranch(ctx);
        await refresh(ctx);
    });
    // Auto-capture: after each assistant turn, store the exchange. The
    // extension does the remembering — the agent never has to remember to.
    // Gates mirror pi-mempalace: min lengths, 2000-char truncation, silent
    // failure (capture must never interrupt a session). Lands as
    // AutoCapture provenance server-side; dedup handles repeats.
    pi.on("turn_end", async (event, ctx) => {
        const ns = homeNamespace();
        if (event?.message?.role !== "assistant")
            return;
        const assistantText = extractText(event?.message?.content);
        if (!assistantText || assistantText.length < 20)
            return;
        let userText = "";
        try {
            const branch = ctx?.sessionManager?.getBranch?.() ?? [];
            for (let i = branch.length - 1; i >= 0; i--) {
                const entry = branch[i];
                if (entry?.type === "message" && entry?.message?.role === "user") {
                    userText = extractText(entry.message.content);
                    break;
                }
            }
        }
        catch {
            // branch introspection is best-effort
        }
        if (!userText || userText.length < 10)
            return;
        let exchange = `> ${userText}\n\n${assistantText}`;
        if (exchange.length > 2000)
            exchange = exchange.slice(0, 2000) + "\n[truncated]";
        const project = currentProjectName(ctx);
        const sessionId = ctx?.sessionManager?.getSessionId?.() ??
            `sess_${Date.now()}`;
        const id = await contentId(exchange);
        // build_save_request hardcodes Explicit/0.8 (manual-save shape);
        // auto-capture rewrites the two fields the tiers care about.
        const body = JSON.parse(build_save_request(id, exchange, project, "general", 0.5));
        body.source = "AutoCapture";
        body.session_id = sessionId;
        body.created_at = new Date().toISOString();
        try {
            await ijimaFetch(withNamespace("/memories", ns), "memory:write", {
                method: "POST",
                body: JSON.stringify(body),
            });
        }
        catch {
            // silently fail — never interrupt the session
        }
    });
    // Wake-up + tool reminder, injected into every system prompt.
    pi.on("before_agent_start", async (event) => {
        // The reminder is unconditional — it matters MOST for fresh principals
        // (no history yet, nothing to recall). Wake-up context appends when
        // present; the field-reported 0.2.3 flaw skipped the whole injection
        // when wake-up was empty, so cold principals never saw the reminder.
        const reminder = "\n\n## Agent Memory (ACTIVE)\n" +
            "You have persistent memory across sessions, backed by the Ijima memory service.\n" +
            "Use `memory_search` to find past context (try it before concluding anything is new or unknown).\n" +
            "Use `memory_save` to explicitly remember important decisions, facts, or context.\n" +
            "Use `knowledge_add` for structured facts (X predicate Y) and `knowledge_query` to query them.\n" +
            "Conversations are auto-captured at low trust; `memory_save` marks what deserves attention.\n\n" +
            "### Memory model\n" +
            "- Memories live in **namespaces**: your personal one starts empty by design; bulk legacy\n" +
            "  corpora live in `ns_import_*` staging; org walls need membership. An \"empty\" result is\n" +
            "  usually correct scoping — never conclude the store is broken or misrouted from probes.\n" +
            "- `memory_search` spans everything you can read. Use it before concluding anything is new.\n" +
            "- Wake-up context self-primes: auto-captured exchanges surface as essentials next session.\n" +
            "- Home namespace for saves, auto-captures, knowledge_* and wake-up: `" +
            (homeNamespace() || "personal") +
            "` (personal = principal's private wall). Switch with `ijima_namespace` action='set' or the user's /ijima-namespace; `project` arg is only a tag.";
        return {
            systemPrompt: event.systemPrompt + reminder + (wakeUpText ? "\n\n" + wakeUpText : ""),
        };
    });
}
function extractText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => typeof part === "string" ? part : (part?.text ?? ""))
            .filter((s) => typeof s === "string")
            .join(" ")
            .trim();
    }
    return "";
}
function currentProjectName(ctx) {
    try {
        const cwd = ctx?.cwd ?? process.cwd();
        const base = String(cwd).split("/").filter(Boolean).pop();
        return base ? base.toLowerCase().slice(0, 60) : "general";
    }
    catch {
        return "general";
    }
}
