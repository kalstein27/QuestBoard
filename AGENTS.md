# Agent Rules

QuestBoard is a local-first work-continuity board for a human working with AI agents. Its primary job is to keep the goal, current position, next action, and minimum supporting context recoverable across chat/session/agent boundaries. Keep the core vendor-neutral and make changes in a way that remains usable from ChatGPT/C2CT, Codex, Claude, Antigravity, CLI, HTTP, MCP, and future adapters.

## Project independence

- QuestBoard is an independent project and is not subordinate to ChatGPT2Codex or any other agent runtime.
- Do not embed agent-specific state, assumptions, permissions, or product concepts directly in the core domain.
- Isolate provider-specific behavior behind adapter boundaries.
- QuestBoard Claims are coordination signals. They are not filesystem permissions, mutation locks, or authorization grants.

## Required QuestBoard workflow for Moa and Dots subagents

- Before any QuestBoard access, Moa and every assigned Dots subagent must follow this section and read [the direct-workflow guide](docs/QUESTBOARD-DOTS-DIRECT-WORKFLOW-2026-12-18.ko.md). Moa must include these rules in each assignment; do not assume the subagent has read them.
- Do not use C2CT to read or write QuestBoard for this workflow. Use the existing daemon via an authorized direct route. A subagent may read only via a verified read-only route; otherwise Moa supplies the minimum task context and observed revision.
- Subagents return results and evidence or save them to the designated private files; they do not write to QuestBoard. Moa is the single writer of authorized result artifacts. If an explicitly approved importer is designated instead, only that importer writes for the same workflow.
- Check the exact task and revision before recording, use a stable request ID to prevent duplicates, and verify the artifact by reading it back. Do not retry an unknown write under a new ID. This workflow grants no network or write permissions and does not change other clients' supported transports.

## Before changing anything

1. Inspect current Git/repository status and existing changes.
2. Read `docs/QUESTBOARD-PROJECT-PLAN.ko.md` for product direction.
3. Read `docs/architecture/FOUNDATION.md` for implementation invariants.
4. For agent integration or handoff work, read `docs/AGENT-ONBOARDING.md`.
5. Preserve the actual working tree if it differs from handoff prose or an older plan.
6. For implementation, review, or refactoring that can affect latency, throughput, memory, or contention, read `PERFORMANCE.md` and honor its end-to-end performance and verification rules.

Never reset, revert, delete, clean, overwrite, or otherwise discard another agent's changes without explicit user authorization.

## Local setup

QuestBoard requires Node.js 24 or newer.

```bash
npm ci
npm run build
npm run verify
```

Start the Web/API server in the default Tailnet mode with:

```bash
npm start
```

Default URL: `http://<TAILSCALE-IP>:4317`

Use `npm run start:local` for localhost-only access at `http://127.0.0.1:4317`.

Default SQLite DB: `.questboard/questboard.sqlite`

Useful scripts:

```bash
npm run typecheck
npm run check:web
npm test
npm run test:race
npm run verify
npm run cli -- help
npm run mcp
```

## Agent operating contract

A normal agent workflow is:

1. list Projects/Tasks and find the active work;
2. read the Task's current goal/state/next action first;
3. expand into Activity, Artifacts, Relations, Investigation, or Code Map only when the next action actually needs that context;
4. Claim when useful to advertise ownership of the work;
5. perform the work and update only meaningful state changes, checkpoints, blockers, and evidence;
6. before a session/agent handoff, leave a concise resume state that makes the next action obvious;
7. release the Claim using the observed `claimId` when available.

Do not require every new agent to reread the full history before acting. The desired workflow is **minimum reads, minimum tokens, correct resume**.

Before implementing an older planned/backlog item, re-evaluate it against the current product-direction document. A planned card is not a reason to expand QuestBoard into Git, Jira, Confluence, bug-tracker, IDE, transcript-recorder, or agent-runtime territory; trim or reinterpret the task when that lowers resume cost and avoids duplicate sources of truth.

### Concurrency

- Normal Task updates should **omit `expectedRevision`**. QuestBoard performs revision-based CAS internally and retries a concurrent update against the latest Task state.
- Use `expectedRevision` only when strict compare-and-set behavior is intentionally required.
- Do not invent external lock/lease UX around Task mutation. The desired public model is lockless outside and strict inside.
- A Claim does not block another client from updating a Task.
- If releasing a Claim, pass the `claimId` you observed when the adapter supports it. This protects against stale release of a newer re-Claim.
- Mutating adapters should use a stable `requestId` for exact retries. Reuse an ID only for the exact same operation/input/actor. A different mutation with the same ID is a conflict.
- MCP and CLI generate request IDs automatically. HTTP clients should send `x-questboard-request-id` or `Idempotency-Key` when retry safety matters.

### Actor identity

Actor `id` and `provider` are neutral attribution metadata. They are not authentication credentials and must not be treated as authorization.

## Architecture boundaries

Keep dependency direction approximately:

```text
Web / HTTP / CLI / MCP adapters
              ↓
       application service
              ↓
          core domain

SQLite adapter → repository port + core domain
```

- HTTP/CLI/MCP/Web must not bypass `QuestBoardService` to implement business rules directly.
- Core/application code must not depend on a specific AI vendor.
- SQLite remains behind the repository port.
- Board layout metadata is separate from Task workflow revision/Activity history.
- Activity is append-only evidence of work history.

## Verification expectations

### Code Map semantic indexing: configuration before diagnosis

- Before diagnosing missing calls or changing an indexer, read `questboard_get_code_map_status` and `questboard_get_code_map_provider_capabilities` for the actual target project on the running daemon. Check `required`, `configured`, `installed`, `available`, language fidelity, provider IDs, and observed relation kinds separately. An installed/available provider is not necessarily enabled; a successful refresh or `contains` relations alone do not prove semantic indexing.
- If Swift needs semantic calls and `sourcekit-lsp` is not configured, follow the activation procedure in `docs/AGENT-ONBOARDING.md` (Swift semantic indexing). Preserve existing providers and set `QUESTBOARD_CODE_MAP_PROVIDERS=scip-typescript,scip-php,sourcekit-lsp` for the default mixed-language deployment, in the daemon's effective launch environment, not merely an agent shell. Use the authorized host configuration/restart path.
- Verify `configured: true` after restart, the target project's BSP/build index, and a fresh completed refresh before diagnosing the analyzer. Require provider-backed raw `calls` with exact source evidence for a known real call and inspect subsystem projection separately. If any prerequisite is blocked, report that specific blocker; do not claim an analyzer defect, full coverage, or successful semantic indexing without evidence. Never fabricate calls from lexical names or modify Flow to compensate.

### Source verification

For ordinary source changes, run the closest targeted check and then the full verification suite before handoff when practical:

```bash
npm run verify
```

`npm run verify` currently covers TypeScript type checking, Web JavaScript syntax, automated tests, and the dedicated multi-worker concurrency race scenario.

If changing concurrency behavior, preserve tests for:

- strict-CAS stale writer rejection;
- normal lockless concurrent updates;
- exact request replay without duplicate side effects;
- request ID reuse with different input failing closed;
- Claim contention;
- stale `claimId` release protection.

## Logging and diagnostics

Concurrency diagnostics are structured JSONL written to stderr by the executable server/CLI/MCP composition roots. They may contain actor/task/claim/request IDs and revision numbers, but mutation payload bodies should not be logged. Set `QUESTBOARD_CONCURRENCY_LOG=0` to disable these diagnostics.

## Repository hygiene

- Do not add secrets, credentials, private environment files, local SQLite databases, logs, build outputs, or machine-specific private data.
- `.questboard/`, `.chatgpt2codex/`, `dist/`, `node_modules/`, `*.sqlite*`, `.env` / `.env.*` (except the allowed `.env.example`), and `*.log` are intentionally ignored.
- Do not commit or push unless the user explicitly requests it.
- Do not add a license on the user's behalf. The project currently has no selected license; license choice is a publication decision for the owner.

## Source of direction

`docs/QUESTBOARD-PROJECT-PLAN.ko.md` remains the product-direction source. If the plan conflicts with the actual repository state, inspect and preserve the actual state first, then update/report the stale documentation rather than forcing the code back to the old plan.
