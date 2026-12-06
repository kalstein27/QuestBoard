# Daemon self-update: standalone supervisor contract

The default daemon has no update endpoint. Ordinary
Actor, Claim, session ID, loopback, Tailnet and daemon-client headers confer no
update authority.

The local host supplies an explicit enabled policy, trusted Ed25519 public key,
installed sequence and full commit, private staging directory, absolute Git
executable and npm CLI path, and a host-owned authorization callback. The
callback must never be populated from request arguments. An explicitly opted-in
standalone supervisor owns durable policy, authenticated transport, exclusion
and activation. Default and managed-service launch paths remain unchanged.

Official release metadata is the bounded asset
https://github.com/kalstein27/QuestBoard/releases/latest/download/questboard-update.json
with exactly sequence (positive safe integer), commit (40 lowercase hex
characters), and signature (canonical base64 Ed25519 signature). Sign the UTF-8
JSON array ["questboard-update-v1","https://github.com/kalstein27/QuestBoard.git",sequence,commit]
with the release signing key held outside the daemon and repository. The local
operator pins the public key separately. A GitHub account or unsigned main HEAD
alone cannot authorize execution. No signing key or production manifest has been
created or published by this phase. Sequence must increase from the installed
trusted baseline. The supervisor persists a high-water mark before launching
the candidate; an automatic rollback never reduces that mark.

Only after authentication and signature verification, create a fresh staging
directory, fetch the exact signed commit from the fixed HTTPS remote, verify
FETCH_HEAD and detached HEAD, install with npm ci --ignore-scripts, run the
signed build, and check the daemon output. No shell interpolation or caller
specified command, URL, branch or filesystem path. Git hooks/global config
are disabled. The staged signed build is trusted code running as the normal
local user; directory isolation is not a sandbox. Failed preparation removes
only its own staging directory. The running installation, pinned identity,
SQLite, Code Map and process are untouched.

## Standalone opt-in (not enabled in the default installation)

The operator first establishes the normal pinned daemon identity and stops the
existing daemon. The initial local checkout/build is an operator-trusted
bootstrap and must already implement the supervised IPC contract. Use one
supervisor configuration per daemon profile, with the same launch environment
and data paths as the intended daemon. Do not concurrently start an unmanaged
daemon against the same database. The supervisor exclusively acquires a
canonical database-adjacent update lock; current ordinary daemons refuse
startup while it exists. Existing legacy/unrelated processes may not honor
this lock, so the operator must stop them before opting in. Listener preflight
detects port conflicts; it is not a global SQLite writer lock.

Set QUESTBOARD_UPDATE_CONFIG to the absolute path of an operator-owned JSON
configuration outside the installation/workspace. Its parent directory must
be private (0700 on POSIX; ACL limited to current user, SYSTEM and Administrators
on Windows), and the file must be private (0600 on POSIX, equivalent Windows
ACL). Windows ACL checking fails closed if unavailable or unverified.

Required configuration fields:

- enabled: true; mode: "standalone"
- controlPort: an unused loopback TCP port from 1024 to 65535
- controlKey: 64 lowercase hex characters from 32 cryptographically random bytes
- trustedPublicKey: separately provisioned Ed25519 public key in PEM format
- initialSequence: locally trusted release sequence (0 for bootstrap)
- initialCommit: exact full initial Git SHA; initialDirectory: absolute initial
  checkout/build path
- gitExecutable and npmCliPath: absolute operator-trusted executable and npm
  CLI JavaScript paths

Keep the private signing key offline/outside the installation. Never include
controlKey in tool arguments, logs, the repository, or shared agent context.
The configuration is a local capability: an agent that can read it has the
operator's update authority. It does not protect against compromised code
running as the same OS account.

With that local environment, use npm run daemon:supervised (localhost), or
npm run daemon:supervised -- --tailnet for Tailnet. Configure the local stdio
MCP launch environment with the same QUESTBOARD_UPDATE_CONFIG. Only that
explicitly enabled proxy adds questboard_check_update, questboard_update
(required stable requestId) and questboard_update_status (optional requestId).
The proxy calls a separate authenticated loopback control listener using
fresh client and server nonces and domain-separated HMAC-SHA256 proofs.
It verifies the server challenge before sending an authenticated request;
the request binds the route and exact body, the challenge is consumed once,
and the response binds the HTTP status and body. No bearer secret is sent.
Normal
HTTP, forwarded MCP, Actor/Claim and daemon-client headers have no update
authority. Existing MCP sessions can query the supervisor during replacement.
An initial new proxy connection still requires normal daemon health.

The supervisor stays in its bootstrap installation, retains releases and
journal in its private state directory, and owns one daemon child over IPC.
The supervisor lock is never automatically stolen. An interrupted journal or
uncertain process state requires operator recovery, not automatic respawn.
Before switching, close the API admission gate and refuse the switch if an
admitted request or active Code Map refresh exists. Confirm old child exit,
fingerprint the closed DB/WAL, and start the staged candidate with its public
API gated. Before repository initialization, the existing database UUID
and canonical path are checked read-only. Persist candidate
selection before opening the gate, then verify health and report the selected
commit. On startup failure, automatically restart the previous release only
after the candidate is confirmed stopped and the DB/WAL fingerprint matches.
Once publication was attempted, or data/process state is uncertain, report
recovery_required; never overwrite a database or forcibly kill an unknown
process. A timed-out POSIX preparation kills its owned process group; on
Windows taskkill is best effort and timeout always requires operator recovery.
An uncertain cleanup retains its staging directory and blocks another
update. Successful releases, failed stages and the high-water mark remain
available for recovery. No automatic reindexing.

Managed installations retain their existing external lifecycle owner (for
example C2CT managed MCP update); they do not self-restart through this
standalone supervisor. No automatic delegation to an external manager is
implemented. The supervisor itself is a stable bootstrap process; updating
the supervisor/proxy binary requires a separate operator-controlled restart.

## Verification and release gates

Local acceptance exercises Ed25519 signatures, a local Git/npm fixture
(substituted transport), actual QuestBoard dependency installation and build
in a disposable offline copy, and real macOS daemon replacement/rollback with
SQLite and MCP session continuity. Adversarial checks cover fake control
servers, challenge replay, request alteration, redirect/body bounds, wrong
database identities, duplicate database ownership, and hung POSIX descendants.
This does not establish actual GitHub signed-release publication/fetch or
Windows ACL/process behavior, Windows power-loss durability, a Windows Job
Object process-tree guarantee, external-manager delegation, or cleanup after
the supervisor itself is forcibly killed. Keep the default disabled and do
not enable production self-update until the release trust root and target
platform acceptance are established.
