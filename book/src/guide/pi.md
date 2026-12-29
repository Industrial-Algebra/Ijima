# pi Thin-Client Integration

pi (the coding-agent harness) talks to Ijima as a thin client — no local
store, no local daemon. The extension is `@industrialalgebra/ijima-pi`
(npm), built from the `ijima-pi` crate compiled to WASM.

## Setup

Three environment variables — only the token is required:

| Variable | Meaning | Fallback / default |
|---|---|---|
| `IJIMA_TOKEN` | A multi-capability grant (below) | `IJIMA_TOKEN_FILE` → `~/.config/ijima/token` |
| `IJIMA_URL` | Daemon base URL | `IJIMA_URL_FILE` → `~/.config/ijima/url` → `http://127.0.0.1:7373` |
| `IJIMA_NAMESPACE` | **Home namespace** (see below) | `.pi/ijima.json` `namespace` (see below) → personal |
| `IJIMA_HOME` | Overrides `~` expansion (containers, tests) | the real home directory |

For `url` and `token_file`, precedence is always **environment → project
file (`.pi/ijima.json`, nearest walking up from the process cwd) → default**.
For `namespace`, precedence is one chain: **active-branch session override →
environment (`IJIMA_NAMESPACE`) → nearest project file (`.pi/ijima.json`,
walking up from `process.cwd()`) → personal**. The session override is the
latest `ijima-home-namespace` entry on the active session branch, set with
`/ijima-namespace` or the `ijima_namespace` tool and persisted in the
session file; `--ijima-namespace` is a launch choice, not another precedence
level (at startup or `/new` it appends an entry; reload/resume/fork and
`/tree` derive from the active branch). The file may also set `url` and
`token_file` directly.

Mint the grant on the daemon:

```bash
ijima token issue --principal pi-workstation \
    --capabilities memory:read,memory:write,knowledge:read,knowledge:write
```

The file fallbacks mean a host needs **no shell configuration at all** —
drop the token (and optionally the url) file in place and every process
(agent tabs, cron, systemd units, non-login shells) just works.

## Agent homes

By default a principal's memories land in its personal namespace —
private, invisible to siblings. For fleet-institutional knowledge that
is exactly wrong: set the home to your org wall and every member
agent shares one pool:

```bash
export IJIMA_NAMESPACE="ns_ia_shared"   # this org's wall
```

Captures, saves, dedup checks, **and wake-up** all operate in the home
namespace — a memory saved on one host greets the next session on every
other member host. A separate org's machine sets its own wall instead
(`ns_other_org_shared`); membership gating applies as usual, so walls
keep meaning what walls mean. Unset = personal, private by default.
(Namespaced wake-up requires daemon ≥ 0.2.5; captures work on 0.2.2+.)

### The declarative form: `.pi/ijima.json` (0.3.1+)

Instead of exporting the variable per shell (or per systemd unit), a
**repository can declare its wall** — put this at the project root:

```json
{ "namespace": "ns_orthant_shared" }
```

The extension reads the nearest `.pi/ijima.json` walking up from
`process.cwd()` (nearest wins, so a monorepo can override a parent).
Optional `url` and `token_file` keys fix the daemon and credentials the
same way. The namespace chain is **active-branch session override →
`IJIMA_NAMESPACE` environment → nearest project file → personal**, so an
exported `IJIMA_NAMESPACE` overrides the declaration, a session override
beats both, and an org repo cloned anywhere lands in its wall on first
launch with no shell configuration at all. This is the recommended form
for multi-org fleets.

**Worktrees:** the walk follows `process.cwd()`, not git. A worktree under
`~/worktrees/...` outside the repo directory never passes through the
repo's `.pi/ijima.json` and falls back to your personal namespace. Use
`/ijima-namespace` in that session or set `IJIMA_NAMESPACE`.

### Pointing a session from inside pi (`/ijima-namespace`)

To switch walls without restarting pi or editing shell env:

```
/ijima-namespace                       # interactive picker menu of accessible walls
/ijima-namespace list                  # print accessible walls (GET /namespaces)
/ijima-namespace status                # show current wall and its source
/ijima-namespace ns_kellas_shared      # Kellas Cat wall, this session
/ijima-namespace ns_orthant_shared     # Studio Orthant wall, this session
/ijima-namespace default               # clear session override
```

The picker uses `GET /namespaces` (needs only `memory:read`) to list the
walls this token can access — personal, `shared`, `global`, and
`ns_import_*` — ordered personal, shared, global, imports, with kind and
memory counts and any configured wall description. It ends with a
`default` row (clear override) and an `other…` row (type a name not
listed). Selecting only the exact offered row applies; Esc, invalid, or
unlisted responses leave state unchanged and show "No namespace selected."
Without an interactive UI (`ctx.hasUI === false`), bare `/ijima-namespace`
never opens a picker and emits one session transcript message with the
status text and the hint `Non-interactive session: use the ijima_namespace
tool (action status | set | default | list).`

Or start pi already pointed: `pi --ijima-namespace ns_orthant_shared`. The
flag is a launch choice: at `startup` or `/new` it appends a session entry
for that namespace; reload, resume, fork and `/tree` derive the override
from the active branch instead (never replaying a carried flag over a
later choice). `/ijima-namespace status` reports the current wall and
what `default` would resolve to next (namespace or personal, and source
`env`/`project`/`none`). The agent can do it too via the `ijima_namespace`
tool (`action: "status" | "list" | "set" | "default" | "clear"`; unknown
actions return an error listing the valid actions).

Session overrides are persisted in the session file (not `process.env`)
and derived from the active branch on startup/new/reload/resume/fork and
`/tree` navigation. Before setting, the extension checks
`GET /memories?namespace=<ns>&limit=1`. A 403 (misspelled wall or missing
membership) refuses the switch, names your principal, and prints the
admin `/namespaces/grant` command for that principal (`<principal>` if
unknown). An unreachable daemon also refuses; its message names the daemon
URL, states the principal cannot be determined while offline, and prints
the same grant command with `<principal>` as a literal placeholder. Pass
`force` to override either refusal.
Saves, auto-captures, `memory_delete`, `knowledge_*` and wake-up follow the
home namespace; `memory_search` stays `scope=visible` so recall spans walls.

## The loop-closers

The extension does the remembering so the agent doesn't have to:

- **Auto-capture** — after each assistant turn, the exchange is stored
  at the `AutoCapture` trust tier (importance 0.5, length-gated,
  2000-char truncation, silent failure — capture never interrupts a
  session). Content-hash dedup absorbs repeats.
- **Wake-up injection** — every system prompt gains an `## Agent Memory
  (ACTIVE)` block: a tool reminder, the memory-model cheatsheet
  (namespaces, what "empty" means), and the home's wake-up essentials
  (top-N by importance + recency, refreshed per session).
- **The bundled `ijima` skill** — the deep-dive reference: namespace
  topology, the diagnostics ladder, and "never conclude wrong-data-dir
  from agent-side probes."

`memory_save` remains the deliberate path: explicit saves land at the
`Explicit` tier with higher importance — auto-capture is the floor,
not the ceiling.

### `memory_save` parameters

| Parameter | Semantics |
|---|---|
| `content` | The information to remember (required). |
| `project` / `topic` | Palace room + taxonomy placement (default `general`). |
| `importance` | 0.0–1.0; higher ranks earlier in wake-up (default 0.8 for manual saves). |
| `evidence` | `Observed` or `Interpreted` (default). `Observed` = directly witnessed (command output, file content, a session event) and **requires ≥ 1 citation** — the server rejects it otherwise (`400`). |
| `citations` | Typed pointers grounding an `Observed` save: `{ kind: Commit\|Report\|Session\|File\|Url, locator }`. No citation, no observed claim. |
| `supersedes` | Id of the memory this save corrects. The target drops out of wake-up/search/browse regardless of importance; chain through the successor, never the already-superseded original. |

Wake-up composition is **stratified** (0.4): the top 12 by
importance-first ordering plus the 8 freshest rows, with superseded
memories excluded from both strata. `evidence`, `citations`, and
`supersedes` are forwarded to `POST /memories`; absent params leave the
server defaults (Interpreted, no citations, no supersede link) in place.

## What the extension provides

| pi tool | Ijima surface |
|---|---|
| `memory_search` (scope=visible: personal + global + staging + member walls) | `/memories/search` |
| `memory_save` (content-derived id: `mem_<hash16>`) | `/memories` |
| `memory_check_duplicate`, `memory_delete` | `/memories/check`, `/memories/{id}` |
| `knowledge_add/query/timeline/status/invalidate` | `/kg/*` |

Requests are built and parsed in WASM (the `ijima-pi` crate's
request/response types), so the wire contract is compiled once and
shared — the pi process itself does no JSON hand-rolling.

## Why thin clients

The 0.2.0 topology decision: **all workstations are thin clients of one
central instance** (the "Central Brain" deployment). Local memory state
on workstations means fragmentation again — the thing Ijima exists to
end. Full local instances with checkpoint sync (satellites) are the 0.3
design, not the 0.2 reality.

## Replacing pi-mempalace

If the workstation has an existing pi-mempalace database, import it once:

```bash
ijima import mempalace --db <memories.db> --source "$(hostname)"
```

then point pi at Ijima (env vars or config files), set the home
namespace, and retire the local store. The old database remains as a
cold backup — nothing in the migration is destructive.
