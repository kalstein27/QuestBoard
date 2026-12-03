import { runUpdateCommand, UpdateCleanupUncertain } from "./daemon-update-command.js";
import { createPublicKey, verify } from "node:crypto";
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { devNull } from "node:os";

export const QUESTBOARD_UPDATE_REMOTE = "https://github.com/kalstein27/QuestBoard.git";
export const QUESTBOARD_UPDATE_MANIFEST = "https://github.com/kalstein27/QuestBoard/releases/latest/download/questboard-update.json";
const MAX_MANIFEST_BYTES = 8192;
const SHA = /^[0-9a-f]{40}$/;
const RELEASE_DOMAIN = "questboard-update-v1";

export interface SignedUpdate {
  sequence: number;
  commit: string;
  signature: string;
}

// Only host-owned configuration may construct this policy. Never deserialize
// it from HTTP/MCP arguments, Actor, Claim, or a session/header identity.
export interface LocalUpdatePolicy {
  enabled: boolean;
  trustedPublicKey: string;
  installedSequence: number;
  installedCommit: string;
  stagingRoot: string;
  gitExecutable: string;
  npmCliPath: string;
  authorize: () => boolean;
}
export interface PreparedUpdate {
  sequence: number;
  commit: string;
  directory: string;
}
type Run = (executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<string>;
interface UpdatePorts {
  manifest: () => Promise<string>;
  run: Run;
}

function fail(code: string): never { throw new Error(code); }

// Exact domain-separated bytes: release tooling signs this tuple, not
// arbitrary JSON formatting. Sequence and commit are both authenticated.
export function updateSigningBytes(sequence: number, commit: string): Buffer {
  return Buffer.from(JSON.stringify([RELEASE_DOMAIN, QUESTBOARD_UPDATE_REMOTE, sequence, commit]), "utf8");
}

export function verifySignedUpdate(raw: string, policy: Pick<LocalUpdatePolicy, "trustedPublicKey" | "installedSequence" | "installedCommit">): SignedUpdate {
  if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_BYTES) fail("update_manifest_too_large");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { fail("update_invalid_manifest"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("update_invalid_manifest");
  const x = value as Record<string, unknown>;
  if (Object.keys(x).sort().join(",") !== "commit,sequence,signature"
    || typeof x.sequence !== "number" || !Number.isSafeInteger(x.sequence) || x.sequence < 1
    || typeof x.commit !== "string" || !SHA.test(x.commit)
    || typeof x.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(x.signature)) fail("update_invalid_manifest");
  if (!Number.isSafeInteger(policy.installedSequence) || policy.installedSequence < 0 || !SHA.test(policy.installedCommit)) fail("update_invalid_installed_version");
  const signature = Buffer.from(x.signature, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== x.signature) fail("update_invalid_signature");
  let authentic = false;
  try {
    const key = createPublicKey(policy.trustedPublicKey);
    authentic = key.asymmetricKeyType === "ed25519" && verify(null, updateSigningBytes(x.sequence, x.commit), key, signature);
  } catch { /* malformed or unsupported trust root is never accepted */ }
  if (!authentic) fail("update_invalid_signature");
  if (x.sequence <= policy.installedSequence || x.commit === policy.installedCommit) fail("update_not_newer");
  return { sequence: x.sequence, commit: x.commit, signature: x.signature };
}

export async function downloadUpdateManifest(fetchImpl:typeof fetch = fetch): Promise<string> {
  let url = new URL(QUESTBOARD_UPDATE_MANIFEST);
  const signal = AbortSignal.timeout(30_000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    // No credentials or arbitrary request-provided URLs; only official GitHub
    // release download hosts may be contacted.
    if (url.protocol !== "https:" || url.username || url.password || url.port
      || !["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.hostname)) fail("update_untrusted_redirect");
    const response = await fetchImpl(url, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) fail("update_invalid_redirect");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      fail("update_manifest_unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > MAX_MANIFEST_BYTES) fail("update_manifest_too_large");
        chunks.push(Buffer.from(next.value));
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally { await reader.cancel().catch(() => {}); }
  }
  return fail("update_invalid_redirect");
}


function controlledEnvironment(): NodeJS.ProcessEnv {
  // Avoid caller shell hooks, Git config overrides and Node preloads. The OS
  // user's own trusted executables and network configuration remain the
  // responsibility of the local operator. No privilege escalation.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|NPM_CONFIG_|NODE_OPTIONS$|NODE_PATH$|QUESTBOARD_UPDATE_CONFIG$)/i.test(key)) delete env[key];
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never" };
}

function requireLocalDirectory(path: string): string {
  if (!isAbsolute(path)) fail("update_invalid_staging_root");
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail("update_invalid_staging_root");
  if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0
    || (process.getuid && stat.uid !== process.getuid()))) fail("update_insecure_staging_root");
  return realpathSync(path);
}

function requireAbsoluteFile(path: string): void {
  if (!isAbsolute(path) || !lstatSync(realpathSync(path)).isFile()) fail("update_invalid_local_executable");
}

/** Stage only. No live checkout, daemon, database, or config modification.
 * The host must persist the accepted sequence and own activation/recovery
 * before exposing this engine to an authenticated update request (phase 02).
 * Tests may inject ports; no remote request can select ports or policy. */
export class DaemonUpdatePreparer {
  readonly #policy: Readonly<LocalUpdatePolicy>;
  readonly #ports: UpdatePorts;
  #running = false;
  constructor(policy: LocalUpdatePolicy, ports: UpdatePorts = { manifest: downloadUpdateManifest, run: runUpdateCommand }) {
    this.#policy = Object.freeze({ ...policy });
    this.#ports = ports;
  }

  async check(): Promise<{ sequence: number; commit: string } | null> {
    if (this.#policy.enabled !== true || this.#policy.authorize() !== true) fail("update_not_authorized");
    try {
      const release = verifySignedUpdate(await this.#ports.manifest(), this.#policy);
      return { sequence: release.sequence, commit: release.commit };
    } catch (error) {
      if (error instanceof Error && error.message === "update_not_newer") return null;
      throw error;
    }
  }

  async prepare(): Promise<PreparedUpdate> {
    const policy = this.#policy;
    if (policy.enabled !== true || policy.authorize() !== true) fail("update_not_authorized");
    if (this.#running) fail("update_already_running");
    this.#running = true;
    let directory: string | undefined;
    try {
      const root = requireLocalDirectory(policy.stagingRoot);
      requireAbsoluteFile(policy.gitExecutable);
      requireAbsoluteFile(policy.npmCliPath);
      const release = verifySignedUpdate(await this.#ports.manifest(), policy);
      directory = mkdtempSync(join(root, "release-"));
      const env = controlledEnvironment();
      const git = (args: readonly string[]) => this.#ports.run(policy.gitExecutable,
        ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
          "-c", "core.hooksPath=" + devNull, ...args], directory!, env);
      // Fetch only the signed exact object; never execute arbitrary branch HEAD.
      await git(["init", "--template="]);
      await git(["fetch", "--no-tags", "--depth=1", QUESTBOARD_UPDATE_REMOTE, release.commit]);
      if ((await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim() !== release.commit) fail("update_commit_mismatch");
      await git(["checkout", "--detach", release.commit]);
      if ((await git(["rev-parse", "--verify", "HEAD"])).trim() !== release.commit) fail("update_commit_mismatch");
      // Lockfile installation without dependency lifecycle scripts. The
      // signed source's fixed build script is the only intended code execution.
      await this.#ports.run(process.execPath,
        [policy.npmCliPath, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], directory, env);
      await this.#ports.run(process.execPath, [policy.npmCliPath, "run", "build"], directory, env);
      const daemon = lstatSync(join(directory, "dist", "src", "server", "main.js"));
      if (!daemon.isFile() || daemon.isSymbolicLink()) fail("update_missing_daemon");
      // Readability is checked without starting the new daemon.
      accessSync(join(directory, "dist", "src", "server", "main.js"), constants.R_OK);
      return { sequence: release.sequence, commit: release.commit, directory };
    } catch (error) {
      if (directory && !(error instanceof UpdateCleanupUncertain)) rmSync(directory, { recursive: true, force: true });
      throw error;
    } finally {
      this.#running = false;
    }
  }
}
