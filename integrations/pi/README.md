# @industrialalgebra/ijima-pi

[Ijima](https://ijima.industrialalgebra.com) memory tools for
[pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — the
Anima ecosystem's centralized agent memory service.

Registers nine memory/knowledge tools backed by a wasm-mapped client core,
plus one namespace-control tool:

- `memory_search`, `memory_save`, `memory_delete`, `memory_check_duplicate`
- `knowledge_add`, `knowledge_query`, `knowledge_status`,
  `knowledge_invalidate`, `knowledge_timeline`
- `ijima_namespace` — inspect or switch the session's home namespace

## Per-project configuration (`.pi/ijima.json`)

A repo can declare which memory wall it belongs to — the declarative form
of org scoping. Put a config at the project root:

```json
{ "namespace": "ns_orthant_shared" }
```

Optional keys `url` and `token_file` fix the daemon and credentials the
same way. Resolution walks up from the process cwd (nearest file wins).
For `namespace`, precedence is **session override → environment variable →
project file → personal**; for `url` and `token_file` it is **environment
variable → project file → default**. Invalid JSON is ignored silently — a
broken config never breaks a session.

> **Worktrees.** The walk starts at `process.cwd()` and stops at the
> nearest `.pi/ijima.json`. A worktree checked out outside the main
> checkout's directory tree (e.g. `~/worktrees/<repo>/<branch>` next to
> `~/worktrees` rather than inside the repo) never passes through the
> main checkout's `.pi/ijima.json` and lands in your personal namespace
> unless you set the namespace in that session or export
> `IJIMA_NAMESPACE`.

### Environment variables

| Variable | Meaning | Fallback / default |
|---|---|---|
| `IJIMA_TOKEN` | Multi-capability grant | `IJIMA_TOKEN_FILE` → `token_file` (project) → `~/.config/ijima/token` |
| `IJIMA_URL` | Daemon base URL | `IJIMA_URL_FILE` → `url` (project) → `~/.config/ijima/url` → `http://127.0.0.1:7373` |
| `IJIMA_NAMESPACE` | Home namespace | `namespace` (project) → personal (session override beats both) |
| `IJIMA_HOME` | Overrides `~` expansion (containers, tests) | real home directory |

## Switching namespace from inside a session (`/ijima-namespace`)

Point a running session at a wall without restarting pi or editing shell
environment:

```
/ijima-namespace                      # interactive picker menu (non-interactive: shows status)
/ijima-namespace status               # show current wall and where it came from (no fetch)
/ijima-namespace list                 # list walls this token can access (GET /namespaces)
/ijima-namespace ns_kellas_shared     # switch this session to the Kellas Cat wall
/ijima-namespace ns_orthant_shared    # switch to the Studio Orthant wall
/ijima-namespace default              # clear session override (aliases: reset, clear, off)
```

- **Interactive picker (`/ijima-namespace` or `/ijima-namespace menu`).**
  Queries `GET /namespaces` (requires only `memory:read` — not admin) and
  opens `ui.select` with the walls this token can access, ordered for
  project work: your personal wall, `shared` walls, `global`, then
  `ns_import_*` staging walls. Each row shows kind, memory count, and the
  server's wall description when configured. Two extra rows sit at the
  bottom: `default` (clears the session override, showing what it falls
  back to) and `other…` (prompts for a namespace name not listed, then
  runs the same access check). Only an exact offered row value is
  accepted; Esc, invalid, or unlisted responses leave state unchanged and
  show "No namespace selected." Selecting a wall switches and persists it
  just like typing its name. Without an interactive UI (`ctx.hasUI ===
  false`), bare `/ijima-namespace` never opens the picker and emits one
  session transcript message with the status text plus `Non-interactive
  session: use the ijima_namespace tool (action status | set | default |
  list).`
- **Accessible set vs personal home.** `GET /namespaces` (without
  `?all=true`, which is admin-only) returns the caller's personal wall,
  `global`, walls they are a member of, and `ns_import_*` staging walls —
  every one of which the server's `resolve_ns` allows for `?namespace=`
  reads and writes. Older servers without `GET /namespaces` return 404;
  the menu and `list` report that and you can still pass a wall name
  directly.

- **Session scope and persistence.** A session override is the latest
  `ijima-home-namespace` entry on the active session branch and beats
  `IJIMA_NAMESPACE` and `.pi/ijima.json`. It is stored in the session file
  via `pi.appendEntry` and derived from the active branch
  (`getBranch()`) on startup, `/new`, reload, resume, fork and `/tree`
  (`session_tree`); reload/resume/fork never append or replay a carried
  launch flag, and tree navigation restores the wall that branch was using.
  It does not mutate `process.env`. `status` also reports what `default`
  would resolve to next (namespace or personal, and source `env` /
  `project` / `none`).
- **Checked before switching.** `set` first probes
  `GET /memories?namespace=<ns>&limit=1`, then refreshes `/wakeup` from
  the new wall on success. The two refusal cases are distinct:
  - **HTTP 403** (misspelled wall name or principal not yet granted
    membership): the switch is **refused** and the message names the
    principal and prints an admin `/namespaces/grant` command
    (`<principal>` as a placeholder when identity is unknown).
  - **Unreachable daemon**: the switch is **refused**; the message names
    the daemon URL, states that the principal cannot be determined while
    offline, and prints the same admin `/namespaces/grant` command with
    `<principal>` as a literal placeholder.

  Pass `force` (or `force=true` on the tool) to switch anyway.
- **At launch:** `pi --ijima-namespace ns_orthant_shared`. The flag is a
  launch choice: at `startup` and `/new` it appends a session entry for
  that namespace; reload, resume and fork derive from the active branch
  and never replay the carried flag over a later choice.
- **From the agent:** the `ijima_namespace` tool takes
  `action: "status" | "list" | "set" | "default" | "clear"` (with
  `default`/`clear` aliases), plus optional `namespace` and `force`. An
  unknown action returns an error naming the action and the valid list
  with no side effects. `list` returns the accessible walls from
  `GET /namespaces` as text (the tool never opens a modal dialog). The current wall is also shown in the footer status line
  (`ijima:<ns>` when a home namespace is set) and in the system-prompt
  memory reminder.
- **What follows the home namespace.** `memory_save`, auto-capture,
  `memory_check_duplicate`, wake-up, **`memory_delete` and all
  `knowledge_*` calls** go to the home namespace (when set).
  **`memory_search` stays `scope=visible`** on purpose, so you can still
  recall across walls. The `project` argument to `memory_save` is metadata
  only — it never selects a namespace. Home namespace affects where new
  writes land, not where older memories in other walls live.

## Setup

In `~/.pi/agent/settings.json`:

```json
{ "packages": ["npm:@industrialalgebra/ijima-pi"] }
```

Point it at your daemon with one multi-capability grant:

```bash
IJIMA_URL=http://your-ijima-host:7373
IJIMA_TOKEN=<grant from: ijima token issue --principal <name> \
  --capabilities memory:read,memory:write,knowledge:read,knowledge:write>
```

Both may also live in your shell environment. The grant needs one
capability per tool family; a missing capability surfaces in the tool
error with the exact `ijima token issue` invocation to fix it.

## Building from source

```bash
npm run build   # wasm-pack (the ijima-pi crate) + tsc shim
```

## Auto-capture and wake-up (the loop-closers)

The extension closes the memory loop without agent diligence:

- **Auto-capture** — after each assistant turn, the exchange is stored
  at the `AutoCapture` trust tier (importance 0.5, length-gated,
  truncated at 2000 chars, silent failure — capture never interrupts a
  session).
- **Wake-up injection** — every system prompt gains an `## Agent Memory
  (ACTIVE)` block: a tool reminder plus your wake-up essentials and
  doctrine (`GET /wakeup`), refreshed per session.
- **Token fallback** — `IJIMA_TOKEN` env, then `~/.config/ijima/token`
  (or `$IJIMA_TOKEN_FILE`), so shells that didn't source the env still
  work. `IJIMA_URL` falls back to `~/.config/ijima/url` the same way.
- **Home namespace** — set `IJIMA_NAMESPACE=ns_<org>_shared` and captures,
  saves, and wake-up operate in that wall instead of the personal
  namespace: shared knowledge stays shared (and other orgs stay walled).
  Requires daemon ≥ 0.2.5 for namespaced wake-up; captures work on 0.2.2+.
- **Content-derived ids** — memories are id'd by content hash
  (`mem_<hash16>`): same content, same id, meaningful in transcripts.

`memory_save` remains the deliberate path: explicit saves land at the
`Explicit` tier with higher importance — auto-capture is the floor,
not the ceiling. An E2E harness (`e2e.mjs`, run against a live daemon)
proves the full cycle: capture → wake-up → injection.

## The bundled skill

The package ships a `ijima` skill (auto-registered by pi alongside the
tools): the namespace mental model, why "empty" results are usually
scoping rather than missing data, a diagnostics ladder, and
memory-saving conventions. If an agent reports the brain looks empty,
point it at that skill before it speculates about server state.

## Production track record (stability report)

First production deployment: August 2026. Reviewed at six weeks of soak
(2026-09-21). One central daemon, a seven-host agent fleet, ~38,700
memories across namespace walls at review time.

| Signal | State at review |
|---|---|
| Uptime | All restarts operator-driven (config switches); zero crashes, zero auto-restarts |
| Error log | 43 error lines total across the whole soak — all from one known incident (a database lock race against a backup drill, cause fixed and doctrine-encoded); **error-free since** |
| Capture volume | ~90–180 new memories/day; growth is entirely agent captures + curated corpus |
| Release cadence | 0.1.0 → 0.3.0 in two months; npm publishes via OIDC trusted publishing in CI |
| Backup discipline | Hourly mirror to a second filesystem, weekly restore drills that boot the mirror, daily census snapshots |

The loop features (`memory_search` priming at wake-up, auto-capture at low
trust, `memory_save` for deliberate persistence) have been running unattended
across the fleet for the entire soak. Three documented organic-learning
events from that period — an agent that learned a publishing calendar it was
never told about, a research radar that identified a transferable
architecture seam, and a cross-repo sprint planned from remembered dives on a
different repository — are written up on the
[company blog](https://industrialalgebra.com/blog).

The full soak log, runbooks, and restore-drill records live in the
[repository](https://github.com/Industrial-Algebra/Ijima).

## License

Apache-2.0 — same as the Ijima workspace.
