# QuestBoard Agent Onboarding

This guide is intentionally provider-neutral. It describes how an AI agent or automation client should join a QuestBoard workspace without depending on ChatGPT, Claude, Codex, or any other specific runtime.

## 1. Build and start the shared daemon

QuestBoard requires Node.js 24 or newer.

```bash
npm ci
npm run build
```

The QuestBoard daemon is the single normal runtime owner of SQLite and `QuestBoardService`. Its default database is:

```text
.questboard/questboard.sqlite
```

To choose another file, set this on the daemon process:

```bash
export QUESTBOARD_DB_PATH=/absolute/path/to/questboard.sqlite
```

Do not commit the live database to Git.

The database carries a stable UUID. The first daemon started for a local QuestBoard profile pins that UUID together with the daemon's canonical workspace path and canonical SQLite path in `~/.local/state/questboard/daemon-identity.json`. MCP/CLI clients require the health handshake to report the same protocol, database UUID, workspace path, and database path before attaching. A legacy v1 identity profile is upgraded only when the current daemon opens the same database UUID. If you intentionally operate a separate QuestBoard workspace/database, give that profile a separate `QUESTBOARD_IDENTITY_PATH` rather than silently reusing the existing profile.

Start one daemon before launching agent clients:

```bash
npm run daemon
```

By default the canonical daemon script serves Web/API and the client bridge on the machine's active Tailscale IPv4 at port `4317`. Use `npm run daemon:local` for localhost-only operation.

### Managed host service contract

QuestBoard declares its optional persistent service contract in `package.json` under `chatgpt2codex.managedService`. The declaration is repository metadata rather than a core-domain dependency: a generic managed-MCP host may read it to start the long-lived daemon, wait for its bounded health endpoint, and manage update/restart lifecycle without QuestBoard-specific host code.

The declared service launches `dist/src/server/main.js --tailnet --managed-service`. In managed-service mode, an existing pinned daemon identity is authoritative for `workspacePath` and `databasePath`, so running code from a managed installation checkout does not silently create a second SQLite database. If no identity is pinned yet, the normal `QUESTBOARD_DB_PATH` / current-workspace defaults establish the first profile.

Managed-MCP installation provisions the bundled SCIP TypeScript indexer through QuestBoard's pinned runtime dependency. Managed-service mode enables Code Map by default when `QUESTBOARD_CODE_MAP` is unset and configures both SCIP TypeScript and SCIP PHP semantic adapters. PHP remains project-local: a target PHP project must have `composer.json`, `composer.lock`, an installed `vendor/autoload.php`, and `vendor/bin/scip-php`. QuestBoard never installs that Composer dependency during indexing; `questboard_request_code_map_provider_install` only returns an approval-required external-host plan. Both providers' `.scip` output is decoded in-process through the shared SCIP adapter. Set `QUESTBOARD_CODE_MAP=0` only when an operator intentionally wants Code Map disabled.

The Tailnet Web/API remains on the normal QuestBoard port (`4317` by default). Managed lifecycle health uses a separate loopback-only endpoint at `http://127.0.0.1:4318/health`, so a host can verify the persistent process without needing to know the machine's current Tailscale IPv4 address. MCP remains a stdio proxy to this daemon and never becomes the authoritative state owner.

### Incremental Code Map refresh and mid-index edits (macOS / Windows / Linux)

Calling `questboard_refresh_code_map` (or `POST /projects/:id/code-map/refresh`) automatically selects the fastest sound strategy on **all platforms (Windows, macOS, and Linux)** using the persisted `sourceManifest` diff:

- **Zero-write `cache-hit`**: when no files or exclusions changed, QuestBoard reuses the existing snapshot without invoking external indexers or rewriting the snapshot file.
- **Per-provider incremental indexing (`mode: "incremental"`)**:
  - Unchanged providers/languages are reused directly from the last-good snapshot (e.g. editing docs or one language never re-runs unaffected providers).
  - **PHP (`scip-php`)**: works out of the box when using the project-local Composer `vendor/bin/scip-php` (`.bat` on Windows) native bridge, which re-indexes only changed PHP files plus 1-hop callers/implementers via `indexOnly`. When using an external `QUESTBOARD_SCIP_PHP_EXECUTABLE` (such as a Docker wrapper), incremental indexing is opt-in via `QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION=1` (QuestBoard passes `<files.json>` containing `{ "paths": [...], "indexOnly": [...] }` on incremental refreshes only, leaves full refreshes with no arguments, and falls back to a full refresh if the wrapper exits non-zero or produces no `index.scip`). Without that opt-in, external PHP wrappers run full refreshes. The reparse file cap defaults to 50 (changed + 1-hop callers, and `<50%` of project) and can be tuned with `QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES` (1–2000). Existing untouched `scip_php_parse_failed` files preserve their diagnostics and do not block incremental refreshes of healthy files.
  - **TypeScript / JavaScript (`scip-typescript`)**: short-circuits SCIP normalization when the `.scip` artifact SHA-256 is unchanged.
  - **Swift (`sourcekit-lsp`, macOS Xcode)**: re-indexes only changed Swift files plus 1-hop callers with intra-file function-body hash reuse.
- **Inspecting incremental readiness & decline reasons**:
  - `questboard_get_code_map_status` reports `incrementalIndexing: { ready, reason }` for the current project/environment.
  - `questboard_get_code_map_refresh_status` and `code_map_refresh` daemon logs report `incremental: { providerId, attempted, applied, reason, changedFileCount, reparseFileCount, maxReparseFiles }` whenever incremental indexing was attempted or declined (e.g. `external_executable_without_selection`, `reparse_limit_exceeded`, `global_config_changed`, `baseline_degraded`, `declaration_cache_missing`, `incremental_indexer_failed`).
- **Do not misread `capabilities.incrementalIndexing: false`**: individual providers still report `capabilities.incrementalIndexing: false` to prevent callers from passing untrusted manual `changes[]` hints; QuestBoard's internal manifest-based incremental path is active when `incrementalIndexing.ready` is `true`.
- **Editing while indexing is safe**: when exact manifests are available, modifying, adding, or deleting source files during a refresh does not discard completed work. QuestBoard persists the baseline snapshot honestly as `stale` and automatically runs up to 2 bounded incremental catch-up passes inside the same refresh job.

### PHP semantic indexing and fast incremental setup

1. **Project & daemon prerequisites**:
   - The target PHP project must have `composer.json`, `composer.lock`, and `vendor/autoload.php`.
   - Set `QUESTBOARD_PHP_EXECUTABLE` in the daemon environment if `php` is not on the default `PATH` (for QuestBoard's read-only PHP Parser 5 lexical AST extraction). Enabling CLI OPcache (`opcache.enable_cli=1` with `opcache.file_cache`) on that PHP binary reduces PHP startup overhead.
   - For the project-local `vendor/bin/scip-php` (`.bat` on Windows), QuestBoard's native bridge (`scripts/questboard-php-scip-native.php`) enables incremental `indexOnly` selection automatically.
   - For a custom external wrapper (`QUESTBOARD_SCIP_PHP_EXECUTABLE`), set `QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION=1` in the daemon launch environment so QuestBoard passes `<files.json>` (`{ "paths": [...], "indexOnly": [...] }`) on incremental refreshes while keeping full refreshes argument-less. Tune `QUESTBOARD_SCIP_PHP_INCREMENTAL_MAX_FILES` (1–2000, default `50`) and `QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB` (16–2048, default `128`) as needed for large repositories.
2. **QuestBoard-side low-latency incremental pipeline (automatic)**:
   - **SQLite file-bucket store + Merkle identity (`snapshot-buckets/<hash>.sqlite`)**: full refreshes automatically mirror the snapshot into a per-file SQLite bucket database (`node:sqlite`, WAL mode) alongside `snapshot.json` and `php-declarations.json`. Subsequent PHP incremental refreshes look up 1-hop reverse callers (`cross_refs`), resolve untouched baseline symbols (`symbol_lookup` / `class_hierarchy`), and commit only the changed file buckets + Merkle `merkle-v1` digest (~10 ms on an 81k-node / 344k-relation repo) without reading or rewriting `snapshot.json`. Any out-of-band edit to `snapshot.json` automatically supersedes `snapshot.sqlite`, and tampered buckets fail closed with `identity_invalid`.
   - **Persistent isolated refresh worker & OS file watcher**: the daemon retains a warm `--keep-alive` refresh worker per project (`QUESTBOARD_CODE_MAP_REFRESH_WORKER_IDLE_MS`, default `180000`, set `0` to force one-shot fork per refresh) and automatically retires heavy full-refresh workers to keep idle RSS low. Inside resident workers, `DirtyManifestTracker` uses native recursive `fs.watch` (`QUESTBOARD_CODE_MAP_FILE_WATCHER=1|0`, auto-enabled on Windows via `ReadDirectoryChangesW`) to skip full `git ls-files` + `lstat` scans on unchanged or small edits, failing closed to a full scan on `.git`/config changes, new directories, or event overflow.
   - **Resident PHP AST daemon**: inside isolated workers, `scripts/questboard-php-scip-lexical-scopes.php --daemon` keeps `vendor/autoload.php`, `PhpParser`, and `php-declarations.json` resident in memory for incremental batches (`<= 200` files; override with `QUESTBOARD_CODE_MAP_PHP_AST_DAEMON=1|0`).
   - Unchanged refreshes short-circuit to zero-load `cache-hit` without parsing `snapshot.json`. If `php-declarations.json` is missing (for example, right after upgrading from an older version), the next incremental refresh fails closed before spawning the external indexer (`reason: "declaration_cache_missing"`) and runs one clean full refresh to populate the cache; subsequent refreshes run incrementally with full cross-file return-type and symbol parity.
3. **Windows Docker-free native PHP setup (eliminating Docker overhead)**:
   - QuestBoard itself never uses Docker, and `davidrjenni/scip-php` is pure PHP (`nikic/php-parser`). Using native Windows PHP 8.4 instead of Docker eliminates container startup and bind-mount latency completely.
   - **Enable OPcache + JIT + file cache on Windows PHP CLI**:
     In `php.ini` (or via CLI flags in a small `.cmd`/`.ps1` wrapper):
     ```ini
     zend_extension=php_opcache.dll
     opcache.enable=1
     opcache.enable_cli=1
     opcache.jit=tracing
     opcache.jit_buffer_size=128M
     opcache.file_cache=C:\Users\<user>\AppData\Local\Temp\php-opcache
     opcache.file_cache_only=0
     opcache.validate_timestamps=1
     ```
     Confirm it is active with `php -d opcache.enable_cli=1 -i | findstr /I "opcache.enable_cli jit"`.
   - **Verify semantic parity against Docker (not raw `index.scip` SHA-256)**:
     Host Windows PHP and Linux Docker can emit slightly different `index.scip` SHA-256 hashes (for example due to `Metadata.project_root` URI format, path separators, or document ordering) while representing the exact same semantic graph. QuestBoard normalizes Windows backslashes and relative paths automatically (`normalizePhpScipDocumentPaths`). Validate host native PHP by comparing QuestBoard's resulting `nodeCount`, `relationCount`, and sorted node/relation IDs against the Docker baseline rather than comparing raw `index.scip` hashes.
   - **One-shot native wrapper tips** (when using `QUESTBOARD_SCIP_PHP_EXECUTABLE` + `QUESTBOARD_SCIP_PHP_EXECUTABLE_ACCEPTS_SELECTION=1`):
     - **Cache `ScipPhp\Types\Types` per file**: in `scip-php`, `DocIndexer` only runs on `indexOnly` files (tens of milliseconds), while `Types::collect(...$projectFiles)` reparses the entire repository unless cached. Store each file's collected `$defs` and `$uppers` entries keyed by `(relativePath, mtime, size)` (invalidating the whole cache when `composer.json`, `composer.lock`, `vendor/composer/installed.php`, exclusions, PHP version, or `scip-php` files change), merge untouched cached entries in sorted path order, and run `Types::collect()` only on added/modified/`indexOnly` files.
     - **Skip diagnostic sub-shells on `indexOnly`**: when `<files.json>` requests an incremental subset, run a single worker and skip startup commands (`php -v`, `php -r`, etc.).
     - If you still use Docker bind mounts on Windows, redirect container logs to stderr/log file and stream `index.scip` bytes over stdout so the host wrapper writes `<project>/index.scip` directly without 0.5–1.0s bind-mount visibility lag.
4. **Sub-100ms incremental mode: optional loopback persistent SCIP PHP RPC worker**:
   - To eliminate per-refresh `php.exe` startup and `Types` cache deserialization (~1–2.5s) altogether, you can run a local persistent PHP SCIP HTTP worker on loopback and point QuestBoard at it:
     ```powershell
     $env:QUESTBOARD_SCIP_PHP_DAEMON_URL = "http://127.0.0.1:4329/index"
     $env:QUESTBOARD_SCIP_PHP_DAEMON_TOKEN = "<optional-random-shared-secret>"
     ```
   - **Security boundary**: QuestBoard strictly enforces `http://` on loopback (`127.0.0.1`, `localhost`, or `[::1]`) with no URL credentials, and sends `Authorization: Bearer <token>` when `QUESTBOARD_SCIP_PHP_DAEMON_TOKEN` is set. If the daemon is unreachable or returns a non-200 response and a fallback `QUESTBOARD_SCIP_PHP_EXECUTABLE` (or project-local `scip-php`) is configured, QuestBoard falls back automatically.
   - **Worker HTTP contract (`POST /index`)**:
     - Request (`Content-Type: application/json`):
       ```json
       {
         "projectId": "<questboard-project-id>",
         "rootPath": "C:\\path\\to\\repo",
         "mode": "incremental",
         "paths": ["src/A.php", "src/B.php"],
         "indexOnly": ["src/A.php"]
       }
       ```
       (`indexOnly` is omitted on `"mode": "full"`.)
     - Worker behavior: keep `Composer` metadata and per-file `Types` (`$defs`/`$uppers`) warm in RAM (invalidating on `composer.lock`/`installed.php` mtime change); on `"incremental"`, drop deleted paths, re-collect `Types` only for changed/`indexOnly` files, run `DocIndexer` only on `indexOnly` (in-memory protobuf serialization, never touching `<rootPath>/index.scip`), and return the raw protobuf bytes with `200 OK` and `Content-Type: application/octet-stream` (<= 128 MiB).
     - Combined with QuestBoard's SQLite bucket delta (~10 ms), warm refresh worker (0 ms fork), Windows `fs.watch` dirty tracker (~1 ms), and resident PHP AST daemon (~10 ms), a 1-file PHP incremental refresh executes end-to-end in **~50–100 ms**.
5. **Verification**:
   - Confirm `incrementalIndexing.ready === true` via `questboard_get_code_map_status` (reason `"scip_php_daemon_rpc"`, `"project_local_native_bridge"`, or `"external_executable_selection_enabled"`).
   - Run one full refresh and one single-file incremental refresh, then inspect `questboard_get_code_map_refresh_status` (`mode`, `nodeCount`, `relationCount`, `diagnostics.stages`, and `incremental`) to verify exact node/relation count parity and stage latency.

### Swift semantic indexing: activate, then verify

Swift's `sourcekit-lsp` adapter is opt-in. The default providers are `scip-typescript,scip-php`; having Xcode or `xcrun` installed does not activate Swift semantics. Before source changes or repeated refreshes, query `questboard_get_code_map_status` and `questboard_get_code_map_provider_capabilities` with the target project's ID. If Swift is required and SourceKit-LSP is available but `configured: false`, fix configuration first.

1. Preserve the existing provider set and append `sourcekit-lsp`. For the default mixed-language deployment the effective daemon environment is:

   ```bash
   export QUESTBOARD_CODE_MAP=1
   export QUESTBOARD_CODE_MAP_PROVIDERS=scip-typescript,scip-php,sourcekit-lsp
   ```

   The plural variable takes precedence over `QUESTBOARD_CODE_MAP_PROVIDER`. For a directly launched daemon, set these values in its launch environment before starting `npm run daemon`. For a managed service, configure the persistent environment of the actual managing host process through its supported operator/launcher configuration, then restart/reload that host as required and restart the existing managed service. `package.json` already lists both variables in `chatgpt2codex.managedService.launch.inheritEnvKeys`: the host must have the values when it spawns the daemon. Exporting them in an unrelated terminal, MCP proxy, or agent command does not configure an already-running service. Do not start a second daemon or change the pinned database/identity. If host configuration is not exposed or permission is denied, ask the authorized operator to apply these exact values; do not bypass the boundary or patch analyzer code to simulate activation.
2. Re-read provider capabilities on the running daemon. Require `sourcekit-lsp.configured: true` and `available: true` before refreshing. Check the real toolchain with `xcrun --find sourcekit-lsp` and verify `xcode-build-server` is installed. For the target Xcode project, verify its existing `buildServer.json` points to the correct scheme/build root; if missing, generate it with `xcode-build-server config -project <project>.xcodeproj -scheme <scheme>` and build that scheme to populate the compiler index. Preserve existing project configuration and use the approved build path. A launcher executable alone is not proof of a working compiler index.
3. Call `questboard_refresh_code_map` for the target project and follow the returned job through `questboard_get_code_map_refresh_status` to terminal. Do not repeat an active refresh. Check the resulting snapshot timestamp/identity and provider/language coverage: Swift must actually include `sourcekit-lsp` with `semantic-call` fidelity, not only `questboard:lexical-declarations` with `syntax` fidelity. Report partial coverage honestly, including other languages' independent gaps.
4. Query a known real Swift function with `questboard_query_code_map` (`find_nodes`, then `callers`/`callees` for the exact node). Compare raw `calls`, SourceKit provenance, source locations and current Swift source; confirm at least one expected real call against the current source instead of assuming that any node or relation count proves success. Then inspect `questboard_get_code_map_subsystems` separately for cross-subsystem evidence. Only investigate analyzer implementation or projection omissions once activation and compiler-index prerequisites are confirmed. Preserve Flow, manual relations and last-good snapshots; do not fabricate edges or treat zero projected edges as proof of zero raw calls.

Acceptance is an active provider plus verified real call evidence on a fresh snapshot, not merely installation, HTTP health, build success, or a successful refresh receipt. A failure at any prerequisite is a distinct actionable blocker.

#### Supplemental Swift file budget

The combined primary and supplemental context budget defaults to 150 Swift files after the project's existing Code Map exclusions. An operator can adjust the global Swift budgets in the **actual daemon launch environment** using `QUESTBOARD_SOURCEKIT_MAX_FILES` (10–5000, default `150`), `QUESTBOARD_SOURCEKIT_MAX_FUNCTIONS` (100–100000, default `20000`), `QUESTBOARD_SOURCEKIT_MAX_FILE_KIB` (64–16384 KiB, default `768`), `QUESTBOARD_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS` (0–10000, default `256`), and `QUESTBOARD_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS` (1000–300000 ms, default `20000`). For a per-project supplemental file override scoped to an exact registered project ID and canonical absolute project root, operators can also set `QUESTBOARD_SOURCEKIT_MAX_FILES_BY_PROJECT` as a JSON object mapping project UUIDs to `{"rootPath": "/canonical/project", "maxFiles": 200}` (integer from 150 to 256, taking precedence for that matching supplemental project). Large file or function budgets may also require raising `QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS`. None of these settings change exclusions or Swift incremental-index support.

For a directly launched daemon, use its existing persistent launch configuration. For a managed host, use its supported environment configuration and restart the existing daemon only after approval; the service inherits this key and passes it to the isolated index worker. Do not change the pinned identity, start a second daemon, or set it only on a client shell. After activation, request one explicit full refresh of the target project. Changing the file budget is not a source change and does not reindex a snapshot by itself. Confirm fresh Swift semantic coverage and source-backed calls before declaring the new index usable. A higher file budget does not guarantee valid compiler metadata or success under the remaining resource limits.

## 2. Choose an adapter

### MCP stdio proxy

Each agent session may launch the compiled MCP entry point. It is a lightweight stdio proxy to the already-running daemon and does not open SQLite or own the Web/API listener:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/QuestBoard/dist/src/adapters/mcp/main.js"],
  "env": {}
}
```

Every proxy generates a stable session id for its lifetime, so automatic MCP mutation request IDs stay isolated by session. Closing one proxy does not stop the daemon or any other MCP session.

### CLI

```bash
npm run cli -- tasks --status ready
```

The CLI is also a daemon client. Without `QUESTBOARD_DAEMON_URL`, MCP/CLI clients auto-discover the active Tailscale IPv4 and fall back to localhost only when Tailscale is unavailable. Set `QUESTBOARD_DAEMON_URL` to override that endpoint.

Endpoint discovery does not imply trust: clients compare the daemon's protocol, persistent database UUID, canonical workspace path, and canonical SQLite path with the local pinned profile and fail closed on any mismatch or on an older daemon that does not expose the current identity handshake.

Set a stable neutral actor identity if desired:

```bash
export QUESTBOARD_ACTOR_ID=agent:my-worker
export QUESTBOARD_ACTOR_PROVIDER=my-agent
```

### Daemon / Web/API

`npm run daemon` is the canonical long-lived runtime. `npm start` remains an alias-compatible way to launch the same Web/API + database owner:

```bash
npm run daemon
```

HTTP mutations require attribution headers:

```text
x-questboard-actor-id: agent:my-worker
x-questboard-actor-provider: my-agent
```

Those values are attribution only. They do not authenticate the caller.

## 3. Recommended work loop

1. **Discover**: list Projects and Tasks. Prefer `ready`, `planned`, or explicitly assigned work.
2. **Resume cheaply**: call `questboard_get_task_resume` to read the Task's current goal/state/next action first. Do not fetch the entire history by default. `questboard_resume_task` is retained only as a compatibility alias. The Resume Capsule intentionally excludes Activity, Investigation, Code Map, Artifacts, Relations, and Code Scope; drill into those surfaces only when the current action needs them.
3. **Drill down only as needed**: read Claim, Activity, Artifacts, Relations, Investigation, or Code Map only when they are needed to perform or verify the next action. Before source navigation, call `questboard_get_code_map_status` when index freshness/availability is unknown. If a fresh index is needed, call `questboard_refresh_code_map`; it always uses the Project's canonical `rootPath`, never installs providers, and returns immediately with a bounded background-job receipt. While its state is `running`, poll `questboard_get_code_map_refresh_status` at a reasonable cadence rather than replaying refresh; a repeated refresh for the same project reuses the in-flight job. Continue when the receipt reaches `succeeded`; on `failed`, inspect its bounded error and retain the last-good snapshot when available. HTTP clients use `POST /projects/:projectId/code-map/refresh` (202 Accepted) to start/reuse and `GET /projects/:projectId/code-map/refresh` to read the latest receipt; `GET /projects/:projectId/code-map/status` remains the snapshot lifecycle read. Inspect `legacyProjection.quality` (with `measuresSourceStructure: false`) separately from raw indexing: `status=sparse` means the optional architecture lens is not a useful starting surface, not that the raw graph is missing. In that case use bounded `questboard_query_code_map` discovery to find raw entrypoint candidates, then follow hierarchy, callers/callees, references, or a small neighborhood. Raw query and Task CodeScope identities are `code:node:*`; Investigation sync preview/apply uses derived `code-map:node:*` architecture IDs returned by sync preview, and the two ID spaces must not be silently substituted for each other. Do not fetch the full raw graph merely to answer one source question. When language coverage needs interpretation, call `questboard_get_code_map_provider_capabilities` before guessing. Read `health` separately from `semanticCoverage`: provider/runtime failures and real eligible-file indexing shortfalls degrade health, while a recognized language with no trusted provider is a semantic capability limitation and unknown/unclassified inventory is semantic `not_applicable`. Use the per-language discovered/eligible/indexed/excluded counts and `gapReason` for the actionable detail rather than treating the compatibility `degraded` boolean as a complete quality verdict. Trusted install options remain approval-only plans; `questboard_request_code_map_provider_install` never installs anything or triggers indexing. Do not turn that plan into a shell/package install without the user's explicit host approval. When verified runtime evidence exposes a real relation that providers missed, use the manual-relation tools only with exact indexed endpoint IDs and a useful rationale. Manual wiring is an explicit overlay with `provenance=manual`; stale endpoints stay stale after re-indexing instead of being guessed onto a similar symbol.
4. **Coordinate**: Claim the Task when it is useful to tell other participants who is working on it.
5. **Work**: update Task fields/status. Normal updates do not need a revision token.
6. **Checkpoint**: record only meaningful state changes, blockers, decisions, and evidence another session may need.
7. **Handoff**: leave a concise resume state that makes the next action obvious.
8. **Release**: release the Claim using the observed `claimId` when available.

A Claim is a social/coordination signal. It is not a hard lock and does not grant project permissions.

The optimization target is **minimum reads, minimum tokens, correct resume** rather than exhaustive history reconstruction.

## 4. Concurrency contract

QuestBoard's intended external experience is **lockless outside, strict inside**.

### Normal updates

Omit `expectedRevision`. The service:

1. reads the current Task;
2. applies the requested patch;
3. writes with an internal revision compare-and-set;
4. rereads/retries on a concurrent writer, up to a bounded attempt limit.

This keeps revision plumbing out of normal agent prompts and tool calls.

### Strict compare-and-set

If a workflow must guarantee that the Task has not changed since a particular read, pass `expectedRevision`. A mismatch fails with `revision_conflict` instead of retrying.

### Idempotent retries

Mutations may carry `requestId`.

- Replaying the same operation, actor, and input with the same ID returns the stored result without duplicating the side effect.
- Reusing the ID for different input fails with `request_conflict`.
- CLI and MCP generate request IDs automatically for ordinary calls.
- Across an uncertain network/process restart, a client that needs deterministic replay should supply and retain its own request ID.
- HTTP clients may use `x-questboard-request-id` or `Idempotency-Key`.

Never generate a new request ID merely because the response to an already-sent mutation was lost if you intend to retry that exact mutation.

### Claim generation

Each Claim has an opaque `claimId`. If a Task is released and re-Claimed, the new Claim gets a different identity. A release carrying the older `claimId` fails rather than releasing the newer Claim.

## 5. Resume / handoff format

Keep handoffs short and operational. Conceptually, a useful resume capsule answers:

- **Goal**: what this work is trying to achieve;
- **Now**: the current verified state or last meaningful checkpoint;
- **Next**: the most useful next action;
- **Next Task**: only when `Next` has an explicit canonical child pointer, an opaque `nextTaskId` reference that lets the next session jump there without listing Tasks;
- **Blocked**: only when something currently prevents progress;
- **Code**: only the relevant file/symbol/component anchors when code context is needed;
- **Evidence**: only the tests/logs/screenshots/operations needed to trust the current state;
- **Guardrail**: only when a constraint or "do not repeat" fact must survive the handoff.

Do not fill every field mechanically. Leave the smallest capsule that lets the next session act correctly. Activity, Artifacts, Relations, Investigation, and Code Map are drill-down context, not a mandatory pre-read bundle. Task hierarchy membership is canonicalized as `contains` from parent → child for new writes; compatibility reads still accept legacy `part-of` and `part_of` child → parent relations. `nextTaskId` is derived rather than persisted as a second workflow state: when `Next` is explicitly recorded, the parent has a `next-task` relation to exactly one active canonical child in that normalized hierarchy, Resume may expose that child's id; missing, stale, non-child, done, or ambiguous pointers are omitted fail-closed.

Do not put secrets into Activity text or Artifact locators.

## 6. Diagnostics

QuestBoard executable entry points emit structured concurrency JSONL to stderr by default. Useful event families include:

- mutation receipt persisted/replayed/conflict;
- Task update applied/retry/conflict;
- Claim acquired/conflict/released/stale release.

Disable with:

```bash
QUESTBOARD_CONCURRENCY_LOG=0 npm start
```

Logs avoid mutation payload bodies but can include actor, Task, Claim, request IDs, and revision values.

## 7. Security boundary

QuestBoard does not grant generic filesystem, shell, repository-write, or deployment permissions to an agent. Code Map refresh is one narrow read/index capability: a trusted lifecycle caller may ask the configured provider to read the canonical `rootPath` already stored on a Project. The refresh call cannot supply an alternate root path, does not install providers, and returns only bounded lifecycle counts; detailed source navigation remains behind bounded Code Map queries. Treat access to Code Map refresh as read/index access to registered Project roots and do not expose it to untrusted callers.

The HTTP server is localhost-only by default. Tailnet mode is private-network reachability, not authentication. Do not expose the server directly to the public internet without a separate authentication/authorization and transport-security layer.

## 8. Before handing back to another agent

Run the closest relevant checks. For repository changes, the default full gate is:

```bash
npm run verify
```

Then leave a handoff Activity and evidence links instead of assuming another client has access to your private transcript or local scratch state.
