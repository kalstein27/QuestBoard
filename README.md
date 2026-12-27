# QuestBoard

A local-first work-continuity board for humans working with AI agents.

QuestBoard keeps the smallest shared state needed to answer three questions across chat, model, agent, or context boundaries:

- **Goal** — what are we trying to accomplish?
- **Now** — where did the work actually reach?
- **Next** — what is the most useful next action?

The visible UI stays deliberately simple while deeper Activity, Evidence, Flow, and Code context remains available on demand. The core stays agent/vendor-neutral.

QuestBoard deliberately does **not** replace Git/version control, Jira-style planning, Confluence-style long-form documentation, bug trackers, or an IDE. It links only the minimum context needed to keep human-AI implementation work moving.

## Mental model

- **Quest** is the canonical Task surface. It owns durable Goal / Now / Next continuity and workflow state.
- **Flow** is a visual execution map. Its Work Group hierarchy and Investigation graph are intentionally separate from canonical Task hierarchy.
- **Code** is a bounded technical source explorer backed by a provider-neutral Code Map. Raw `code:node:*` identities stay separate from derived architecture-projection `code-map:node:*` identities.
- **Agent Follow** is ephemeral presence, not durable work state. It can show where an agent is working and optionally follow meaningful navigation while user interaction always wins through Pause / Follow / Return controls.

## Project status

QuestBoard is a **pre-release MVP moving toward a v0.1.0 public milestone**. The current repository includes:

- an agent-neutral TypeScript domain and application service;
- SQLite persistence using Node's built-in `node:sqlite`;
- a local/private-network HTTP API and dependency-free Web UI;
- Quest, Flow, Code, and Agent Follow surfaces;
- SCIP-backed TypeScript/JavaScript/PHP Code Map indexing with bounded query/navigation contracts;
- persistent Task ↔ CodeScope continuity and explicit manual Code Map augmentation;
- a JSON-oriented CLI and lightweight dependency-free MCP stdio proxy;
- Task, Claim, Activity, Artifact, Relation, Investigation, Flow Work Group, and board-position persistence;
- internal optimistic concurrency, idempotent mutation receipts, stale-Claim release protection, and concurrency diagnostics;
- browser/SCIP acceptance coverage and multi-worker race tests.

The current product direction is continuity-first: keep the human-facing workflow small, preserve strong internal recovery/context links, and avoid replacing specialist tools. Start with the [documentation map](docs/README.md), the [product direction](docs/QUESTBOARD-PROJECT-PLAN.ko.md), or the [agent onboarding guide](docs/AGENT-ONBOARDING.md).

## Requirements

- Node.js **24 or newer**
- npm
- macOS, Linux, or another platform supported by Node 24 and `node:sqlite`
- Tailscale only if you want Tailnet-only access from another device

QuestBoard's foundation uses Node built-ins; Code Map keeps the pinned `@sourcegraph/scip-typescript` runtime dependency behind the code-intelligence adapter boundary and can additionally use a target Composer project's project-local `scip-php`. TypeScript and Node type definitions remain development dependencies.

## Install

```bash
git clone https://github.com/kalstein27/QuestBoard.git
cd QuestBoard
npm ci
npm run build
```

For development or before publishing changes, run the complete verification suite:

```bash
npm run verify
```

`npm run verify` runs type checking, Web JavaScript syntax validation, the full test suite, and the dedicated multi-worker race test.

## Quick start: local Web/API

For a first run, start the long-lived daemon on localhost:

```bash
npm run build
npm run daemon:local
```

Then open:

```text
http://127.0.0.1:4317
```

The default database is:

```text
.questboard/questboard.sqlite
```

On first start, that database receives a stable UUID and the daemon pins it to the local QuestBoard identity profile. MCP/CLI clients validate the daemon protocol and pinned database UUID before attaching, so a different QuestBoard database listening on the same endpoint is rejected instead of being used silently.

The Web UI exposes Quest, Flow, and Code workspaces plus Agent Follow presence controls. Use `npm run daemon` when you intentionally want the canonical Tailnet-bound mode; it binds to the machine's active Tailscale IPv4. See [`docs/NETWORK-ACCESS.md`](docs/NETWORK-ACCESS.md) before enabling access from another device.

### Preserve local daemon logs across restarts

For a local daemon started manually or by a Windows launcher, use the built-in
append-only log launch command (after building):

```bash
npm run daemon:local:logged
```

Both daemon stdout and stderr are appended to `.questboard/daemon.log` in
the repository working directory. Startup errors and earlier executions remain
in the same file. This is an alternative to `daemon:local`, not a second daemon.
Stop the previous daemon first, retain the same database/identity settings, and
change the actual launcher command. Do not also redirect or truncate this log in
the external launcher (including PowerShell Start-Process redirection).
The ordinary console launch, MCP stdio proxy, managed-service and supervised
launch contracts are unchanged; their external log owners remain responsible
for append/retention. Existing external log files are not migrated.

The append file grows until the operator archives it with the daemon stopped.
Keep it private (including Windows directory ACLs); it can contain paths and
diagnostic identifiers. Do not commit or share raw logs.

### Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `QUESTBOARD_DB_PATH` | SQLite database path | `.questboard/questboard.sqlite` |
| `QUESTBOARD_HOST` | HTTP/Web bind host for non-Tailnet/local launches | `127.0.0.1` |
| `QUESTBOARD_PORT` | HTTP/Web port | `4317` |
| `QUESTBOARD_TAILNET` | Set to `1` to force Tailnet binding when launching the entry point directly | unset |
| `QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN` | Opt-in Source Structure Flow apply bearer secret (32-128 random URL-safe chars). Provide the same secret to a localhost-only daemon and local MCP/CLI client; never set it on a Tailnet/LAN listener | unset (apply denied) |
| `QUESTBOARD_DAEMON_URL` | MCP/CLI daemon endpoint | active Tailscale IPv4 when available, otherwise `127.0.0.1` |
| `QUESTBOARD_IDENTITY_PATH` | Daemon/DB identity profile shared by daemon and local MCP/CLI clients | `~/.local/state/questboard/daemon-identity.json` |
| `QUESTBOARD_ACTOR_ID` | Default CLI actor ID | `cli:local` |
| `QUESTBOARD_ACTOR_PROVIDER` | Default CLI actor provider | `cli` |
| `QUESTBOARD_CONCURRENCY_LOG` | Set to `0` to disable concurrency JSONL diagnostics | enabled |
| `QUESTBOARD_CODE_MAP` | Set to `1` or `true` to enable Code Map indexing; managed-service mode defaults it on when unset | disabled normally; enabled in managed-service mode |
| `QUESTBOARD_CODE_MAP_PROVIDER` | Optional single-provider override: `scip-typescript`, `scip-php`, or `sourcekit-lsp` | unset |
| `QUESTBOARD_CODE_MAP_PROVIDERS` | Ordered semantic provider set | `scip-typescript,scip-php` |
| `QUESTBOARD_CODE_MAP_STORAGE_ROOT` | External Code Map index/cache directory | `~/.local/share/questboard/code-map` |
| `QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE` | Set to `1` in the **daemon launch environment** to capture opt-in Code Map index process-tree RSS traces (POSIX); normal indexing does no sampling | unset |
| `QUESTBOARD_CODE_MAP_ISOLATED_REFRESH` | Set to `0` to disable isolated background indexing | enabled |
| `QUESTBOARD_CODE_MAP_ISOLATED_READ` | Set to `0` to disable isolated bounded reads | enabled |
| `QUESTBOARD_CODE_MAP_ISOLATED_READ_IDLE_MS` | One idle read worker retention (0 = until replaced or shutdown; 1–2147483647 ms = idle deadline) | `600000` |
| `QUESTBOARD_CODE_MAP_ISOLATED_HEAP_MIB` | Shared Node worker old-space limit (64–4096 MiB) | `512` |
| `QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB` | Index worker-specific old-space override (64–4096 MiB) | shared limit |
| `QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB` | Read worker-specific old-space override (64–4096 MiB) | shared limit |
| `QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS` | Isolated refresh deadline (100–1800000 ms) | `240000` |
| `QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS` | Isolated read deadline (100–120000 ms) | `20000` |
| `QUESTBOARD_PHP_EXECUTABLE` | PHP executable for lexical AST extraction, including isolated workers | `php` |
| `QUESTBOARD_CODE_MAP_PHP_STRICT` | `1` rejects any PHP AST parse failure; `0` skips explicitly diagnosed files and publishes degraded coverage | `0` |
| `QUESTBOARD_SCIP_TYPESCRIPT_EXECUTABLE` | Optional override for the bundled `scip-typescript` indexer executable | local `node_modules/.bin/scip-typescript` |
| `QUESTBOARD_SCIP_PHP_EXECUTABLE` | Optional SCIP PHP executable override | target project's `vendor/bin/scip-php` |
| `QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION` | `1` opts an external `QUESTBOARD_SCIP_PHP_EXECUTABLE` into incremental `<files.json>` (`{ paths, indexOnly }`) selection with automatic full fallback on error | `0` |
| `QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES` | Max PHP files (changed + 1-hop callers) reparsed incrementally before falling back to full index (1–2000) | `50` |
| `QUESTBOARD_SOURCEKIT_LSP_EXECUTABLE` | Optional Swift SourceKit-LSP launcher override | `/usr/bin/xcrun` |
| `QUESTBOARD_SOURCEKIT_MAX_FILES` | Max Swift files inspected per Code Map refresh (10–5000; overridden per matching supplemental project by `QUESTBOARD_SOURCEKIT_MAX_FILES_BY_PROJECT`) | `150` |
| `QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS` | Max Swift functions inspected per Code Map refresh across primary and supplemental contexts (100–100000) | `20000` |
| `QUESTBOARD_SOURCEKIT_MAX_FILE_KIB` | Max single Swift source file size read by SourceKit-LSP in KiB (64–16384) | `768` |
| `QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS` | Max `textDocument/definition` fallback requests for Swift local functions per refresh (0–10000) | `256` |
| `QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS` | Total time budget in ms for Swift local-function definition fallback per refresh (1000–300000) | `20000` |
| `QUESTBOARD_FLOW_BROWSER_EXECUTABLE` | Absolute Chrome/Edge executable path for browser Flow capture on the daemon host | auto-discover |

The daemon emits one JSONL line at the start and one at completion of each Code Map refresh to stdout (success) or stderr (failure). Each `code_map_refresh` event includes `jobId`, `projectId`, `phase`, `elapsedMs`, `result` (`started`, `succeeded`, or `failed`), and a bounded `errorCode` on failure. Duplicate in-flight refresh requests do not create extra lines. Paths, credentials, raw worker output, and error messages are excluded. Existing daemon output redirection captures these lines; enabling it does not start indexing or change the snapshot.

**Single-operator local Source Structure apply:** Generate a strong random token (for example `openssl rand -hex 32`) and set `QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN` in the daemon startup environment and in the same-machine MCP/CLI client's environment. Start the daemon bound to `127.0.0.1`, with Tailnet mode off, and point the client at `QUESTBOARD_DAEMON_URL=http://127.0.0.1:4317`. The token is sent only for the apply tool and only to a loopback HTTP address. Direct HTTP clients instead supply `x-questboard-source-structure-apply-token` to the apply endpoint. This grants the local token holder apply permission across projects in that daemon database; protect the token as a password. The apply request still requires exact snapshot/selection pins, expected revision, a unique request ID and `approved:true`; no default actor/header alone grants permission. Without this opt-in the error is `source_structure_apply_unauthorized`. The browser Apply button remains deliberately disabled. Selected subsystem IDs may span pages of the same exact pinned snapshot/grouping (up to 12 nodes); default relation selection keeps the 24 strongest evidence-backed directed connections and reports omissions.

**Source Structure apply display and layout:** New cards are placed in a horizontal row to the right of all currently positioned Flow elements and groups, leaving existing manual positions and group memberships untouched. The apply result reports each new node ID and its (x, y) position. This uses conservative layout spacing, not browser-measured collision detection; verify very large custom-sized cards in Flow. Generated relation item titles and arrows display the exact raw evidence count, and item descriptions include up to three representative relative-path call sites instead of thousands of relation IDs. `relationLabels: {"calls":"부름"}` in the apply request (or CLI `--relation-labels '{"calls":"부름"}'`) changes only displayed text, not source relation identity. The stored `kind: source-structure/calls` intentionally remains separate from manually authored `kind: calls` for source ownership and sync protection. Both use the normal Flow renderer, but kind-based grouping/filtering treats them as distinct kinds.

**Small responses and token diagnostics:** Set `summaryOnly:true` on preview (CLI `--summary-only`) for paths, file/symbol counts, relation kinds and evidence totals without evidence samples or raw IDs. Apply returns counts, IDs, and placement by default; `includePreview:true` (CLI `--include-preview`) requests the full preview again. `questboard_get_code_map_runtime_settings` exposes `sourceStructureApply.daemonToken` as `configured`/`unset` (or `unknown` in non-daemon test contexts) without revealing its value. An unauthorized local MCP/CLI apply reports only whether that client had a token and sent the loopback-only token header. The daemon does not distinguish missing versus incorrect token in mutation error responses; inspect daemon configuration separately and restart the actual daemon/client after changing their environments.

**Source Structure follow-up (single-card reads, existing labels, nearby layout):**
- `questboard_get_investigation_node({nodeId})` reads one card's node, item descriptions/representative calls, outgoing links, stored position and group memberships without hydrating the whole Flow. CLI: `flow-node NODE_ID`. Output is bounded to 128 items, 128 links and 64 KiB.
- `questboard_relabel_source_structure_flow({projectId,selectionKey,relationLabels:{calls:"부름"},mode:"preview"})` lists existing source-owned label changes without writing. Repeat with `mode:"apply",approved:true,actor,requestId` to update only bound relation item titles and arrow labels. Apply uses the same localhost-only token authentication; modified/detached relation items and links are rejected atomically, and manually moved cards stay put. HTTP: `POST /projects/:projectId/source-structure/flow-sync/relabel`; CLI: `source-structure-relabel --project ID --selection-key KEY --relation-labels JSON [--mode apply --approved --request-id ID]`. This does not require a fresh Code Map snapshot.
- Source Structure preview and apply accept optional `anchor:{x,y}` or `groupId:"..."` or `createGroup:{title:"..."}`. Use identical placement options in preview and apply. `groupId` adds only new cards to the existing group if its estimated bounds have room; `createGroup` creates a new group atomically with new cards and returns `placement.groupId` for later batches. Anchor placement searches downwards for an empty estimated slot. Newly created groups leave spare space for follow-up batches; existing groups/cards are never resized or repositioned. Geometry is conservative, not browser-measured. A group collision or insufficient capacity rejects the operation without writes. Use a new selectionKey for a different pinned selection, and the same groupId to continue below earlier cards.

**Deliberate recovery after deleting Source Structure cards:** Deleting a Source Structure node via `questboard_delete_investigation_node` returns a `warning` explaining that its source binding becomes detached. Re-run the normal pinned Source Structure preview with `recreateDetached:true` (CLI `source-structure-preview ... --recreate-detached`) to see a separate `recreate` state/count. Then use the *same* selection, exact current snapshot/selection fingerprint and revision, `approved:true`, a new request ID, localhost apply-token authority, and `recreateDetached:true` on apply (CLI `source-structure-apply ... --recreate-detached`). Fully detached nodes and relation items/links receive **new** Flow IDs, updated bindings and representative evidence descriptions in one transaction. If deletion removed only a link into a deleted destination, an **intact, unchanged source item** is retained and receives a newly linked arrow to the restored destination; its item title and description are not rewritten. Existing live cards, including manually moved/renamed cards, are not overwritten. A manually edited retained item, unexpected linkage or other protected binding stops the whole apply with no writes. Default preview/apply **still blocks** detached targets, and changing selectionKey does not bypass that protection. This restores deleted objects; it does not erase binding history or attempt to refresh descriptions of surviving cards.

With `QUESTBOARD_CODE_MAP_INDEX_MEMORY_TRACE=1` enabled for the daemon or an isolated-index test, **each refresh** records a private `<CODE_MAP_STORAGE_ROOT>/diagnostics/index-memory-<token>.jsonl` file (mode `0600`) containing `start`, 500ms `sample`, and terminal `end` events, including failures. Samples contain observed process-tree RSS, the separate daemon RSS, process kinds (index worker, SourceKit, compiler, SCIP, PHP), and summed peaks; `end` also records the index worker's `maxRSS` when successful. The trace follows separately spawned SourceKit process groups once observed. Values are sampled process RSS sums, **not** exact physical memory usage: shared pages may be counted twice and short spikes may be missed. The trace is bounded to 2,000 samples; enable only during investigation and disable afterward. This option requires a new daemon launch to take effect, and does not restart an active daemon.

Flow browser capture returns bounded stage-specific errors instead of generic internal errors.
If browser discovery fails, configure the executable in the daemon launch environment (not just the MCP client environment).
Browser startup, CDP discovery/connection and commands have bounded deadlines; profile cleanup retries locked files.
A capture can still return its image with a cleanup warning if the disposable browser profile could not be removed.

For `questboard_get_flow_visual_layout`, the default `estimated` mode reports unverified overlap candidates in the existing `overlapCount` and `overlaps` fields; zero candidates also does not prove that the rendered Flow has no overlaps. Check `geometry.overlapVerification`. When estimated candidates are present, follow `overlapVerificationRequest` to repeat the read for the same project and viewport width with `geometryMode: "browser_dom"` before moving cards. The browser response marks the measured rectangle checks as `browser_dom_verified`; if browser measurement fails, the estimate remains unverified. Automatic arrangement and the existing collision calculation are unchanged.

### Code Map provider setup

For large graphs, set the isolated refresh and read heap limits independently in the daemon's environment (for example, refresh `2048`, read `1024`) and restart the daemon. Worker-specific values take precedence over the shared limit; an explicit executor option takes precedence over both. Invalid limits are rejected rather than silently falling back. These values set Node's `--max-old-space-size` per worker, not a total RSS or PHP memory limit. Up to two read workers can run concurrently by default.

Code Map is opt-in for ordinary daemon launches, while ChatGPT2Codex managed-service mode enables it by default unless `QUESTBOARD_CODE_MAP` is explicitly set to a disabling value. The default semantic set is **SCIP TypeScript + SCIP PHP**. QuestBoard declares `@sourcegraph/scip-typescript` as a pinned runtime dependency, while PHP indexing intentionally uses the target Composer project's own `vendor/bin/scip-php`. QuestBoard reads both providers' `.scip` output through the same provider-neutral decoder/normalizer path.

If a semantic indexer is unavailable, QuestBoard still starts normally and preserves file-only coverage. TypeScript provisioning remains self-contained. PHP semantic indexing requires the target project to have `composer.json`, `composer.lock`, installed `vendor/autoload.php`, and the trusted `davidrjenni/scip-php` development dependency that provides `vendor/bin/scip-php`. Provider-install requests are approval-only external-host plans and never install dependencies or start indexing by themselves. Generated Code Map indexes are retained under `QUESTBOARD_CODE_MAP_STORAGE_ROOT`; the temporary root `index.scip` produced by SCIP PHP is copied out and removed, and a pre-existing project `index.scip` is never overwritten.

For Docker-wrapped PHP indexers, an absent or empty root `index.scip` after successful process exit receives a bounded, 400 ms visibility check; already-present nonempty files take the existing fast path. The refresh receipt's indexer diagnostics report `artifactVisibility` (`immediate`, `delayed`, `missing`, `empty`, or `unstable`) and `artifactWaitMs` without embedding the project path. Missing/unstable output fails indexing and keeps the previous published snapshot; a wrapper must still finish writing its artifact before it exits for reliable behavior. This is not an output-path override or an stdout binary mode, and an actual Windows/Docker bind-mount acceptance test remains necessary.

Use `QUESTBOARD_CODE_MAP_PROVIDER` only when intentionally forcing one provider. Mixed TypeScript/JavaScript/PHP repositories should normally keep the default plural provider set so unsupported or unprepared languages remain explicit coverage gaps instead of disappearing from the file hierarchy.

For general PHP or mixed projects, `legacyProjection.quality` measures the legacy six-role compatibility projection, not the separate Source Subsystem graph. Use `questboard_get_code_map_subsystems` for evidence-backed coverage and `questboard_query_code_map_subsystems` with `directoryDepth: 1` through `4` for configurable directory grouping without reindexing. Repeat the same depth on later pages and Source Structure candidate/preview/apply requests (CLI: `--directory-depth N`). The default is PHP depth 2, other languages depth 1; set the daemon environment `QUESTBOARD_CODE_MAP_SUBSYSTEM_DEPTH` to override that default. Directory grouping never creates a relationship without a raw graph fact. Legacy architecture Investigation sync is unchanged; use the separate Source Structure Flow preview for general projects, and apply only with transport-verified authority.

Status exposes `legacyProjection: { kind, quality, measuresSourceStructure: false }`; the former top-level `projectionQuality` and `projectionKind` aliases have been removed. Clients of MCP status or HTTP `GET /projects/:projectId/code-map/status` must read `legacyProjection.quality` and `legacyProjection.kind` instead; unindexed status omits this object. The Web/Investigation projection itself is unchanged. `sourceStructure.qualityStatus` is `not_evaluated_in_status`, so a sparse legacy projection is not a Source Structure quality verdict. For a lightweight overview, call `questboard_get_code_map_subsystems` with `summaryOnly: true` (HTTP GET `?summaryOnly=true`). It returns up to 24 groups per page with ID, path, file/symbol counts and incoming/outgoing cross-boundary call counts, without notable nodes, evidence samples, or relation listings. It uses the existing ordered subsystem universe and skips detailed evidence generation. Repeat `summaryOnly`, directory depth and the snapshot/indexedAt/query pins using `nextOffset`; byte-cap clipping also advances only by the returned count. Use the detailed overview or existing paged relation query to inspect evidence. The unchanged default detailed overview remains compatible.

Subsystem continuations (`offset > 0`) now require `expectedQueryId` from the first page's `queryId`, in addition to the exact snapshot ID and indexedAt. Repeat the original operation, grouping depth and filters; page size and anchor detail may change. The bounded overview returns `queryIds.subsystems` and `queryIds.relations` for its default unfiltered pages. Source Structure candidate pagination and later-page preview/apply use the same query pin (CLI: `--query-id`). Older clients must restart at offset zero and retain the new pin. Preflight reports detected files and explicit exclusions separately; indexed coverage describes the saved scoped snapshot, and native SCIP document counts are computed from included paths, not symbol counts. An incomplete inventory cannot prove that a language is entirely excluded.

For PHP tests, `autoload` and `autoload-dev` are both considered. A `list_files` query can distinguish `scip_php_document_missing` (eligible path absent from the native SCIP index), `scip_php_outside_composer_scope` (outside declared Composer roots) and `scip_php_template_excluded` (Blade template). A missing native document does not establish why the indexer omitted it: check namespace/file PSR-4 compliance, `exclude-from-classmap`, installed development dependencies and the exact scip-php version. To include non-PSR-4 test classes, consider an explicit Composer `autoload-dev.classmap` entry for the intended test sources and regenerate the autoloader on the target host before refreshing. QuestBoard does not modify Composer configuration or invent semantic calls for omitted files.

After a fresh index, missing-document diagnostics identify the actual native invocation route: `external_indexer` means QuestBoard invoked the configured executable (including Docker wrappers) without supplying an explicit source list; `explicit_project_files` means the bundled selection bridge was used with the project-local scip-php. The latter can recover eligible classless PHP files and classes not matching PSR-4. Composer's default class selection can include a namespace-free classmap class while omitting a namespace-free function-only file or a class that does not match the PSR mapping. A namespace is therefore neither necessary nor sufficient for inclusion. Inspect the external wrapper's effective selection and native document list before attributing an omission to a particular rule. An eligible file absent from that list remains a coverage gap; no native facts are fabricated. Existing wrappers and Composer manifests are unchanged. Older snapshots without invocation metadata retain their existing diagnostic.

For executable PHP file-level calls, the existing `file:<relative-path>` node owns the call, not a fabricated function. A directly assigned public static factory's non-nullable native return type can establish the receiver for a subsequent method call. Native SCIP references at unique AST-proven top-level method call tokens are retained even when AST receiver inference is unresolved. An omitted first-party non-template PHP document in any directory can contribute AST-proven top-level calls to unique native-verified direct public methods with matching static/object dispatch; these remain syntax facts, not native semantic file coverage. Ambiguous or nested-owner calls are not promoted to the file. Verified cross-subsystem file callers can appear as entrypoints. Refresh to populate the new facts.

For a standard project-local Composer scip-php installation, QuestBoard's native driver takes the first-party file inventory and the installed indexer's selected files. It retains native-selected sources and explicitly adds valid PHP files within declared Composer roots (including classless tests) and omitted files with executable top-level calls, regardless of directory name. Supplemental files respect Composer exclusions, project index exclusions and the dependency/template boundary. The driver uses the installed native Composer resolver, Parser, Types, SymbolNamer and DocIndexer APIs and emits actual native SCIP documents; it does not rewrite installed PHP code or modify Composer configuration. The driver uses `QUESTBOARD_PHP_EXECUTABLE` (default `php`). External custom `QUESTBOARD_SCIP_PHP_EXECUTABLE` paths outside the standard project-local install still run unchanged. Unsupported native API changes fail the refresh rather than fabricate coverage. After updating, refresh the affected project and verify native `list_files` test counts, known test callers, actual script callers and the incoming dispatch path. Real native SCIP and a Windows path-trim emulation were verified on macOS; the actual Windows host/version still requires acceptance.

For a trusted, disposable Windows project copy, run `php <QuestBoard>/scripts/questboard-php-scip-selection-probe.php <copy-root> tests`. This reads the installed scip-php selector through reflection and compares the existing `autoload`/`autoload-dev` selection against an in-memory trailing-separator trim and an explicit `classmap` entry in the same matching section(s). It does not write Composer files, patch vendor or generate an index. It does load the trusted project's autoloader (which may execute Composer `autoload.files`). Compare `targetFiles`, `targetAdded`, `otherAdded` and `otherRemoved` before choosing a workaround. If `trimTrailingSeparators` restores tests without losing other files, change only the affected PSR-4 directory in the disposable copy, regenerate autoload, and perform the native acceptance check. Use explicit classmap only if its selected file set is appropriate and the trim does not solve the issue. If neither helps, inspect the actual selector/version and exclusions; no `includeTests` toggle can override this upstream selection. The probe is diagnostic, not proof of native semantic coverage.

For a repository with auxiliary sources that deliberately do not require semantic indexing, a root `questboard-code-map.json` can declare `{"excludePrefixes":["tests/fixtures/example"]}`. Only a provider whose detected languages are entirely outside this explicitly declared project scope can be skipped. Files remain discoverable; native evidence from any provider that still runs is preserved. Missing or invalid configuration is conservative, and a provider required by any other detected source remains required. Refresh after changing the declaration.

Swift semantic calls are an explicit `sourcekit-lsp` opt-in (add it to `QUESTBOARD_CODE_MAP_PROVIDERS` or select it alone). On macOS, install `xcode-build-server`, generate a project-local `buildServer.json` with `xcode-build-server config -project <project>.xcodeproj -scheme <scheme>`, and build the Xcode scheme once to populate its compiler index before refreshing Code Map. Only SourceKit-resolved project-local function calls with exact source locations become `calls` edges. Unindexed Swift files remain visible as partial semantic coverage; the legacy architecture compatibility projection may still be overcompressed despite a populated raw call graph.

For a second Xcode scheme, preserve the primary `buildServer.json` and set `QUESTBOARD_SOURCEKIT_EXTRA_BUILD_CONTEXTS='[{"sourcePrefixes":["TouchPilotMacHost/"],"logsPath":".derivedData-c2ct-mac-host/Logs/Build"}]'` (replace paths for the target repository). Optionally set `QUESTBOARD_SOURCEKIT_BUILD_SERVER_EXECUTABLE=/opt/homebrew/bin/xcode-build-server`. The extra context parses an existing Xcode build log into a disposable workspace with symlinks to the original source, then merges only verified SourceKit calls under their original source identities. No build, source mutation, inferred call or replacement of the primary iOS context occurs. Missing compiler records fail the refresh and preserve the last-good snapshot.

Each supplemental context uses the index store beside its resolved Xcode `Logs/Build` directory (`<DerivedData>/Index.noindex/DataStore`), not the primary scheme's store. For logs archived elsewhere, specify the context's absolute `indexStorePath` explicitly. A missing store fails the refresh without replacing the last-good snapshot.

For a per-project Code Map index boundary, open **Code → Index scope** and enter repository-relative files, directory prefixes or globs (one per line; e.g. `Labs/**`, `**/*.sql`, `generated/*.php`). Rules are case-sensitive; literal prefixes include descendants; globs use Node path matching with `*`, `?`, and whole-segment `**` (no negation, braces or extglobs; dotfiles require explicit matching). Up to 64 rules are stored in the Project record, not in Git. Read current `excludedPaths` via `questboard_get_code_map_status`, or use `questboard_list_projects`. `questboard_set_code_map_excluded_paths` accepts `mode: "replace" | "add" | "remove"` (default replace; remove matches exact normalized rules), and the existing `PATCH /projects/:projectId` replaces the list. Saving never starts a refresh; press **Index code** to apply. Excluded files, source nodes and their relationships are omitted from the Code Map result, while SourceKit omits their semantic work before opening documents. External SCIP indexers may still scan the project before QuestBoard filters their results.

Freshness checks use the scope of the saved index. A changed saved scope reports `index_scope_changed` until refresh; changes confined to excluded files do not make a scoped snapshot stale. New complete file manifests report up to 64 relative changed paths (added/modified/deleted), total count and truncation flag. Older or truncated manifests cannot provide exact change lists. Freshness uses file size and modification time, not file contents.

`questboard_query_code_map` (also HTTP POST code-map/query) supports `relations` pages of up to 100 matching edges, with `totalCount`, `returnedCount`, `hasMore` and `nextOffset`. Repeat the original filters and pass `offset: nextOffset`, `expectedSnapshotId: snapshotId`, `expectedSourceIndexedAt: indexedAt` and `expectedRelationSetId: relationSetId` from the first page. The extra set pin rejects manual-edge or filter changes even when the native snapshot is unchanged. Counts are matching edges, not call sites or proof of complete PHP caller coverage. `compact: true` for relations/neighborhood/call_trace retains fact IDs, relation kinds, confidence and available provenance (provider, fidelity and freshness), plus up to eight evidence locations per edge; absent provenance is unknown, not fresh. Dispatch navigation uses the same compact quality metadata. Query again without compact for full evidence. Exact pinned continuation requires a persisted snapshot identity; refresh older unpinned snapshots first. In isolated-read mode provider capability discovery for a registered root uses the bounded snapshot summary rather than loading the full graph into the daemon.

`call_trace` returns `totalCount` as an exact unique reachable raw-call edge count when traversal is exhausted, or `null` when the bounded read stopped early. Set `includeTotalCount: true` to obtain the exact count even on a partial page (opts into offset pagination with the existing edge limit, including in verbose mode). This may traverse all reachable edges within the requested direction and depth; it does not count call sites, external edges or dispatch candidates, nor prove native index completeness. Only the requested page is returned. Default early-stop behavior is unchanged. `totalCountLowerBound` is the number of distinct reachable call edges actually observed, including the first edge beyond a bounded page or legacy cap; when exact, it equals `totalCount`. For nonzero offsets, repeat direction/depth/seed and pass `expectedSnapshotId: snapshotId`, `expectedSourceIndexedAt: indexedAt`, and `expectedRelationSetId: relationSetId` from page zero. The set pin covers active manual call overlays across the project; any changed call overlay or traversal filter requires restarting at offset 0. Older continuation clients must restart with the new pin; the existing maximum call_trace offset is 20000. External-filter counts describe the portion actually traversed.

For dynamic dispatch navigation, set `includeImplementations: true` on `call_trace` or `relations` with `semantic: "callers"` / `"callees"`. Ordinary raw results, ordering and counts are unchanged. The separate `dispatchTrace.paths` page follows original project-local calls across explicit method-level `implements` / `overrides` bridges. Incoming follows declarations toward entrypoints; outgoing follows implementations toward downstream services. For example, an incoming trace from a service at depth 2 can reach an entrypoint through a handler and its interface. `callDepth` counts original call edges; a bridge costs zero call hops, and another bridge requires a real call. Relations uses one call hop. Each path is a representative route to a distinct endpoint per direction, not an enumeration of all execution paths. A `call` step contains the original compact relation and its evidence; a `possible_dispatch` step contains traversal endpoints and existing `relationshipIds`, not a synthetic call. Neither proves runtime selection of a concrete implementation. Missing hierarchy evidence, manual or stale-only facts, same-name methods and class-only relationships do not establish dispatch links. Query the exact `receiverClass` filter separately; it cannot be combined with possible-dispatch expansion.

Page independently with `dispatchOffset: dispatchTrace.nextOffset`, `expectedSnapshotId: snapshotId`, `expectedSourceIndexedAt: indexedAt` and `expectedDispatchSetId: dispatchTrace.dispatchSetId`, preserving seed, direction, depth and operation. Use `dispatchTrace.hasMore` rather than the raw `hasMore` (even a single raw call may have hundreds of implementations). Up to `limit` paths are returned, with explicit `truncated` and `reasons` for hierarchy depth (four), traversal work (50,000 examined transitions) or offset (20,000) caps. Exhausting a work cap is not proof of completeness. Manual overlays are excluded from this independent traversal and do not change its page pin. The legacy page-local `dispatchNavigation` remains available on call_trace with its original candidate and related-call-sample limits.

PHP dispatch bindings inherited through another class include optional `receiverContexts` and `receiverContextsTruncated` on candidates. They are evidence of an implementation only in the listed class contexts, not a declaration that the shared base or unrelated subclasses implement the interface. Context-only bindings are terminal navigation hints; explicit direct bindings may follow verified overrides, including abstract declaration intermediaries. Trait adaptations and ambiguous or unresolved hierarchy facts are not guessed. A new snapshot is required to benefit from updated PHP AST evidence.

PHP AST closures in `find_nodes`, `get_node`, `hierarchy`, `relations`, `neighborhood` and `call_trace` expose optional `lexicalOwner` (including compact node results): immediate enclosing executable node ID, name, kind, path, line, containment relation ID and provenance. Follow the owner ID to navigate nested closures. This is lexical containment, not a call edge: actual call endpoints and counts remain unchanged. Unknown, conflicting or unverified enclosing scopes do not produce an owner. Existing snapshots without the verified containment evidence need a refresh to expose the annotation; syntax-only scope metadata does not imply semantic coverage.

### Code Map runtime configuration and project maintenance

Use `questboard_get_code_map_runtime_settings` for the serving runtime's enabled/provider/capability and isolated worker flags, plus allowlisted daemon environment indicators. It does not dump environment variables, filesystem paths, or secrets. Numeric indicators show configured/unset/invalid values and defaults, not effective startup overrides. In particular, specific read/refresh heap values override the shared heap setting. The MCP proxy/client timeout is a different process setting, not the daemon's indexing timeout.

| Environment variable | Scope and default |
| --- | --- |
| QUESTBOARD_CODE_MAP | Daemon: 1 or true enables; otherwise disabled (managed service defaults to enabled when unset). |
| QUESTBOARD_CODE_MAP_PROVIDERS / QUESTBOARD_CODE_MAP_PROVIDER | Daemon: plural comma-separated list takes precedence; default scip-typescript,scip-php. |
| QUESTBOARD_SCIP_PHP_EXECUTABLE | Daemon: explicit path; otherwise project's vendor/bin/scip-php (Windows: scip-php.bat). |
| QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION | Daemon: `1` enables incremental `<files.json>` selection for an external PHP wrapper; full refresh still runs with no arguments. |
| QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES | Daemon: 1–2000, default 50; PHP incremental reparse cap before full fallback. |
| QUESTBOARD_CODE_MAP_STORAGE_ROOT | Daemon: defaults to XDG_DATA_HOME/questboard/code-map or ~/.local/share/questboard/code-map; outside indexed roots. |
| QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB | Daemon: 128 MiB, 16–2048. |
| QUESTBOARD_CODE_MAP_ISOLATED_READ / QUESTBOARD_CODE_MAP_ISOLATED_REFRESH | Daemon: enabled unless set to 0. |
| QUESTBOARD_CODE_MAP_ISOLATED_HEAP_MIB | Worker Node old-space: 512 MiB, 64–4096. |
| QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB / QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_HEAP_MIB | Specific worker override of shared heap limit. |
| QUESTBOARD_CODE_MAP_ISOLATED_READ_IDLE_MS | Read worker: 600000 ms, 0–2147483647. |
| QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS | Refresh worker: 240000 ms, 100–900000. |
| QUESTBOARD_CODE_MAP_SUBSYSTEM_DEPTH | Directory grouping: PHP default 2, other languages 1, range 1–4. |
| QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS | MCP proxy/client: 5000 ms default, 1000–120000; invalid values fall back to default. Code Map reads receive a 135000 ms default deadline unless an explicit client option overrides it. A client-side read deadline reports `code_map_client_request_timeout`; the server Read worker's separate `QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS` deadline reports `read_worker_timeout`. |

On Windows with Claude Desktop stdio forwarding, set the client timeout in the MCP server's launch environment and restart that proxy/session; configure index workers and provider settings in the daemon launch environment and restart the daemon. Changing an environment setting does not itself refresh an index. Use provider capabilities/status to check readiness and saved project exclusions separately.

`questboard_update_project` supports name, description, rootPath, status and replacement codeMapExcludedPaths using the same service transaction as HTTP PATCH. Pass projectId and actor; use requestId for exact retry. Omitted fields are preserved. Empty rootPath clears the registered root. After a root change, refresh before querying Code Map; the old cached graph is not reused. No source files or Git settings are changed. Prefer add/remove on the exclusion-specific tool for concurrent rule edits.

For access from another device on the same LAN, bind to the host machine's private LAN address:

```bash
QUESTBOARD_HOST=192.168.0.20 npm run daemon:local
```

Then open `http://192.168.0.20:4317` from the other device. `QUESTBOARD_HOST=0.0.0.0` also works, but it listens on every IPv4 interface and is broader than necessary. See [`docs/NETWORK-ACCESS.md`](docs/NETWORK-ACCESS.md) for LAN, firewall, C2CT-managed MCP, Tailnet, and public-Internet guidance.

Tailnet-only access is already the default. The explicit alias remains available:

```bash
npm run start:tailnet
```

QuestBoard selects an active Tailscale IPv4 address in `100.64.0.0/10` and binds specifically to that address. Tailnet mode takes precedence over `QUESTBOARD_HOST`. This is private-network reachability, **not authentication**.

## Concurrency model: lockless outside, strict inside

QuestBoard intentionally keeps concurrency plumbing out of the normal user/agent workflow.

- **Normal Task updates do not require a lock token or revision token.** Omit `expectedRevision` in HTTP/MCP and omit `--revision` in CLI.
- Internally, Task writes use revision-based compare-and-set. If another writer wins first, QuestBoard rereads the latest Task and retries the patch with bounded internal retries.
- `expectedRevision` remains available as an **optional strict-CAS mode** when a caller explicitly wants a stale read to fail with `revision_conflict`.
- Claims are **coordination signals**, not mutation locks or permissions. A claimed Task can still be updated by another authorized client.
- Every Claim has an opaque `claimId`. Release calls should send the Claim ID they observed when available so a stale release cannot accidentally release a newer re-Claim.
- Mutations can carry a `requestId`. QuestBoard stores a mutation receipt in the same SQLite transaction so an exact retry returns the original result instead of applying the side effect twice. Reusing one request ID for different input returns `request_conflict`.

For lockless concurrent updates, both callers can succeed. If both change the same field, the later successful update is the final value. Callers that require compare-and-set semantics should use `expectedRevision` explicitly.

### Request IDs by adapter

- **Web:** generates a request ID for every mutation.
- **CLI:** generates one automatically. Use `--request-id ID` only when replaying/debugging an exact request across invocations.
- **MCP:** generates one automatically for mutating tool calls. For retry safety across an MCP process restart, supply your own stable `requestId`.
- **HTTP:** custom clients should send `x-questboard-request-id` or `Idempotency-Key` and reuse the same value only when retrying the exact same mutation.

Request IDs must be 8-128 characters and use letters, numbers, `.`, `_`, `:`, or `-`.

## Actor identity

Mutations are attributed to a neutral actor. Actor metadata is used for Activity and Claim attribution and has **no authorization meaning**.

HTTP mutations require:

```text
x-questboard-actor-id: agent:example
x-questboard-actor-provider: my-agent
```

Do not treat these headers as authentication credentials.

## CLI

Build first, then point the CLI at the same SQLite database used by the Web/API server.

```bash
npm run build
npm run cli -- projects
npm run cli -- tasks --status ready
npm run cli -- create-task --project PROJECT_ID --title "Investigate issue" --status ready
npm run cli -- update-task TASK_ID --status in_progress
npm run cli -- claim TASK_ID --actor-id agent:worker-1 --actor-provider local-agent
npm run cli -- claim-status TASK_ID
npm run cli -- add-activity TASK_ID --type agent_handoff --summary "Implementation complete"
npm run cli -- add-artifact TASK_ID --type log --title "Test log" --locator logs/test.log
npm run cli -- add-relation --from-type task --from TASK_ID --to-type artifact --to ARTIFACT_ID --kind evidence_for
npm run cli -- release TASK_ID --claim-id CLAIM_ID --actor-id agent:worker-1 --actor-provider local-agent
```

Use `--revision N` on `update-task` only when you intentionally want strict stale-write rejection. Override the default CLI actor with `QUESTBOARD_ACTOR_ID` / `QUESTBOARD_ACTOR_PROVIDER` or per-command `--actor-id` / `--actor-provider`.

Run `npm run cli -- help` for the command summary.

## MCP

QuestBoard uses one long-lived local daemon and lightweight per-session clients. The daemon is the only normal runtime process that opens SQLite and owns `QuestBoardService`; it also serves the Web UI/API. MCP clients may still launch one stdio process per chat/session, but those processes are proxies and do not open the database or bind the Web port. Build and start the daemon first:

```bash
npm run build
npm run daemon
```

By default the daemon/Web endpoint is the machine's active Tailscale IPv4 on port `4317`. MCP/CLI clients auto-discover the same active Tailscale IPv4 when `QUESTBOARD_DAEMON_URL` is unset, with localhost as the fallback when no Tailscale IPv4 exists. An MCP client can then launch the compiled stdio proxy directly:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/QuestBoard/dist/src/adapters/mcp/main.js"],
  "env": {}
}
```

Multiple MCP stdio proxies and the CLI can attach to the same daemon concurrently. Closing an MCP session closes only that proxy; the daemon, Web UI, database connection, and other sessions remain alive. `QUESTBOARD_DB_PATH`, `QUESTBOARD_HOST`, `QUESTBOARD_PORT`, and Tailnet binding configure the daemon. `QUESTBOARD_DAEMON_URL` overrides MCP/CLI endpoint auto-discovery when needed. See [`docs/NETWORK-ACCESS.md`](docs/NETWORK-ACCESS.md) before exposing the daemon beyond the Tailnet.

The adapter exposes the shared agent-tool catalog rather than a separate MCP-only feature set. It includes:

- Project and Task workflow tools such as `questboard_list_projects`, `questboard_list_tasks`, canonical read-only `questboard_get_task_resume`, and `questboard_checkpoint_task`; `questboard_resume_task` remains as a compatibility alias;
- Claim, Activity, Artifact, Relation, Investigation, and Flow Work Group tools;
- bounded Code Map lifecycle/query, Task ↔ CodeScope, manual-relation, and Investigation-sync tools;
- ephemeral Agent Follow presence through `questboard_get_agent_focus`, `questboard_set_agent_focus`, and `questboard_clear_agent_focus`.

Use MCP `tools/list` as the authoritative live catalog for exact tool names and schemas.

Mutating tools require a neutral actor object:

```json
{
  "id": "agent:worker-1",
  "provider": "my-agent"
}
```

See [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md) for the recommended cross-agent workflow.

## Recommended agent workflow

1. List Projects and active/Ready/Planned Tasks.
2. Read the Task's current goal/state/next action first.
3. Read Activity, Artifacts, Relations, Investigation, or Code Map only when the next action needs more context.
4. Claim the Task when useful as a coordination signal.
5. Work and record only meaningful checkpoint/blocker/evidence changes.
6. Before handing work to another session/agent, leave a concise resume state with the next action.
7. Release using the observed `claimId` when available.

The target is not maximum history capture. It is the smallest shared state that lets a human understand progress and lets an AI resume correctly.

## Diagnostics

QuestBoard emits structured concurrency diagnostics as one JSON object per line on **stderr**. Events include request receipt/replay/conflict, internal Task update retries/conflicts, Claim acquisition/release/conflict, and stale release attempts.

Disable these diagnostics with:

```bash
QUESTBOARD_CONCURRENCY_LOG=0 npm start
```

The diagnostics intentionally avoid logging mutation payload bodies, but they can contain actor IDs, Task IDs, Claim IDs, request IDs, and revisions. Treat logs accordingly if those identifiers are sensitive in your environment.

## Verification

```bash
npm run typecheck
npm run check:web
npm test
npm run test:race
# or all of the above:
npm run verify
```

The dedicated race scenario uses a disposable temporary SQLite database and independent worker-thread database connections. It verifies:

- exactly one winner for simultaneous Claim attempts;
- handoff/release/re-Claim flow;
- strict-CAS stale-write rejection when both writers explicitly use the same revision;
- two simultaneous normal Task updates succeeding without exposing revision tokens, ending at revision 3.

Normal QuestBoard data is never touched by the race test.

## Known pre-release limitations

- External real-client cross-agent E2E is still pending.
- Search/filter and richer Investigation Board navigation are not complete.
- Mutation receipts are currently retained without an automatic pruning policy; long-lived/high-volume installations should monitor DB growth until retention policy is added.
- There is no built-in authentication/authorization layer, backup scheduler, or public-internet deployment mode.

## Repository layout

```text
src/core/                 vendor-neutral domain and errors
src/application/          service boundary and repository port
src/storage/sqlite/       SQLite adapter and migrations
src/server/               HTTP/Web composition and Tailnet binding
src/adapters/             shared agent tools, CLI, and MCP adapters
src/observability/        concurrency diagnostics
src/testing/              dedicated race-test harness
web/                      dependency-free browser UI
tests/                    automated tests
docs/                     architecture, plan, and agent onboarding
```

## Security and exposure

QuestBoard is designed as a local-first coordination service.

- Localhost is the default network boundary.
- Tailnet mode is intended for trusted private Tailscale networks.
- Actor IDs/providers are attribution metadata, not authentication.
- QuestBoard currently has no multi-user authentication/authorization layer.
- **Do not expose the HTTP server directly to the public internet** without adding an appropriate authentication, authorization, and transport-security boundary in front of it.
- Local DB files, logs, environment files, build output, and C2CT scratch data are ignored by Git.

## GitHub/publication notes

This repository intentionally keeps runtime data and local tooling state out of Git through `.gitignore`.

**No open-source license is currently granted.** The repository is publicly readable, but no standard license for reuse, modification, or redistribution has been selected. This is intentional for now and should not be interpreted as a missing license file that downstream users may replace with an assumed license.

## Documentation

- [`docs/README.md`](docs/README.md): documentation map and current-truth entry points
- [`AGENTS.md`](AGENTS.md): repository rules and quick-start contract for coding agents
- [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md): neutral agent connection and handoff guide
- [`docs/architecture/FOUNDATION.md`](docs/architecture/FOUNDATION.md): implementation architecture and invariants
- [`docs/QUESTBOARD-PROJECT-PLAN.ko.md`](docs/QUESTBOARD-PROJECT-PLAN.ko.md): product direction and staged plan
- [`docs/NETWORK-ACCESS.md`](docs/NETWORK-ACCESS.md): localhost, LAN, Tailnet, and public-Internet exposure guidance
