import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DaemonUpdatePreparer, QUESTBOARD_UPDATE_REMOTE, updateSigningBytes, verifySignedUpdate, type LocalUpdatePolicy } from "../src/server/daemon-update-prepare.js";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const installed = "1".repeat(40);
const next = "2".repeat(40);
function manifest(sequence = 2, commit = next): string {
  return JSON.stringify({ sequence, commit, signature: sign(null, updateSigningBytes(sequence, commit), keys.privateKey).toString("base64") });
}
const trust = { trustedPublicKey: publicKey, installedSequence: 1, installedCommit: installed };
test("update manifest authenticates exact commit and monotonic sequence", () => {
  assert.equal(verifySignedUpdate(manifest(), trust).commit, next);
  const value = JSON.parse(manifest());
  for (const x of [{...value, commit: "3".repeat(40)}, {...value, sequence: 3}, {...value, signature: "A".repeat(86) + "=="}]) {
    assert.throws(() => verifySignedUpdate(JSON.stringify(x), trust), /update_invalid_signature/);
  }
  assert.throws(() => verifySignedUpdate(manifest(1), trust), /update_not_newer/);
  assert.throws(() => verifySignedUpdate(manifest(3, installed), trust), /update_not_newer/);
  assert.throws(() => verifySignedUpdate(manifest(), {...trust, trustedPublicKey: "untrusted"}), /update_invalid_signature/);
  assert.throws(() => verifySignedUpdate(JSON.stringify({...value, url: "https://example.com"}), trust), /update_invalid_manifest/);
  assert.throws(() => verifySignedUpdate("x".repeat(8193), trust), /update_manifest_too_large/);
  assert.throws(() => verifySignedUpdate(manifest(3, "--upload-pack=evil"), trust), /update_invalid_manifest/);
});
function withRoot(): { root: string; policy: LocalUpdatePolicy } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qb-update-test-")));
  return {root, policy: {...trust, enabled: true, authorize: () => true, stagingRoot: root,
    gitExecutable: process.execPath, npmCliPath: process.execPath}};
}
test("disabled and unauthorized requests never fetch or execute; invalid signatures never execute", async () => {
  const {root, policy} = withRoot();
  let downloads = 0;
  const ports = {manifest: async () => {downloads++; return "{}";},
    run: async () => {assert.fail("must not execute");}};
  try {
    await assert.rejects(new DaemonUpdatePreparer({...policy, enabled: false}, ports).prepare(), /update_not_authorized/);
    await assert.rejects(new DaemonUpdatePreparer({...policy, authorize: () => false}, ports).prepare(), /update_not_authorized/);
    assert.equal(downloads, 0);
    await assert.rejects(new DaemonUpdatePreparer(policy, ports).prepare(), /update_invalid_manifest/);
    assert.equal(downloads, 1);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
test("fixed commands run only in a fresh staging directory and mismatches/failures clean up", async () => {
  const {root, policy} = withRoot();
  try {
    for (const failure of ["fetch", "commit", "build", "missing", "none"]) {
      const commands: string[][] = [];
      const preparer = new DaemonUpdatePreparer(policy, {
        manifest: async () => manifest(),
        run: async (_exe, args, cwd, env) => {
          assert.ok(cwd.startsWith(join(root, "release-")));
          assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
          assert.equal(env.GIT_TERMINAL_PROMPT, "0");
          assert.equal(env.NODE_OPTIONS, undefined);
          commands.push([...args]);
          if (args.includes("fetch")) {
            assert.deepEqual(args.slice(-5), ["fetch", "--no-tags", "--depth=1", QUESTBOARD_UPDATE_REMOTE, next]);
            if (failure === "fetch") throw new Error("fetch failure");
          }
          if (args.includes("rev-parse")) return failure === "commit" ? installed : next;
          if (args.includes("ci")) assert.ok(args.includes("--ignore-scripts"));
          if (args.includes("build")) {
            if (failure === "build") throw new Error("build failure");
            if (failure !== "missing") {
              mkdirSync(join(cwd, "dist/src/server"), {recursive: true});
              writeFileSync(join(cwd, "dist/src/server/main.js"), "/* staged */");
            }
          }
          return "";
        },
      });
      if (failure !== "none") {
        await assert.rejects(preparer.prepare());
        assert.deepEqual(readdirSync(root), []);
        if (failure === "commit") assert.ok(!commands.some(c => c.includes("checkout")));
      } else {
        const prepared = await preparer.prepare();
        assert.equal(prepared.commit, next);
        assert.equal(prepared.sequence, 2);
        assert.ok(existsSync(join(prepared.directory, "dist/src/server/main.js")));
        assert.equal(commands.filter(c => c.includes("build")).length, 1);
      }
    }
  } finally { rmSync(root, {recursive: true, force: true}); }
});
test("concurrent requests are rejected before a second download", async () => {
  const {root, policy} = withRoot();
  let release!: (raw: string) => void;
  const p = new DaemonUpdatePreparer(policy, {
    manifest: () => new Promise<string>(resolve => {release = resolve;}),
    run: async () => {assert.fail("invalid release must not run");},
  });
  try {
    const first = p.prepare();
    await assert.rejects(p.prepare(), /update_already_running/);
    release("{}");
    await assert.rejects(first, /update_invalid_manifest/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
test("actual Git and npm prepare signed fixture without modifying source or running install lifecycle", async t => {
  // npm supplies the absolute CLI path during npm test. No network required.
  const npm = process.env.npm_execpath;
  if (!npm || !existsSync(npm)) { t.skip("npm CLI path unavailable"); return; }
  let git: string;
  try {
    const result = execFileSync(process.platform === "win32" ? "where.exe" : "which", ["git"], {encoding: "utf8"});
    git = result.trim().split(/\r?\n/)[0]!;
  } catch { t.skip("git unavailable"); return; }
  const {root, policy} = withRoot();
  const source = mkdtempSync(join(tmpdir(), "qb-update-source-"));
  try {
    const runGit = (...args: string[]) => execFileSync(git, args, {cwd: source, encoding: "utf8"});
    runGit("init", "--template=");
    writeFileSync(join(source, "package.json"), JSON.stringify({name:"qb-update-fixture", version:"1.0.0", scripts:{
      preinstall:"node -e \"require('fs').writeFileSync('unexpected-install-script','bad')\"",
      build:"node -e \"const fs=require('fs');fs.mkdirSync('dist/src/server',{recursive:true});fs.writeFileSync('dist/src/server/main.js','// staged daemon')\""
    }}));
    writeFileSync(join(source, "package-lock.json"), JSON.stringify({name:"qb-update-fixture",version:"1.0.0",lockfileVersion:3,requires:true,packages:{"":{name:"qb-update-fixture",version:"1.0.0",hasInstallScript:true}}}));
    runGit("add", "package.json", "package-lock.json");
    runGit("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","fixture");
    const commit = runGit("rev-parse", "HEAD").trim();
    const p = new DaemonUpdatePreparer({...policy, gitExecutable: git, npmCliPath:npm}, {
      manifest: async () => manifest(2, commit),
      run: async (exe,args,cwd,env) => {
        // Substitute only transport in the fixture, never in production code.
        let actual = [...args];
        if (actual.includes("fetch")) {
          assert.equal(actual.at(-2), QUESTBOARD_UPDATE_REMOTE);
          actual[actual.length-2] = source;
          actual = ["-c", "protocol.file.allow=always", ...actual];
        }
        if (actual.includes("ci")) actual.push("--offline");
        return execFileSync(exe, actual, {cwd, env, encoding:"utf8", windowsHide:true, stdio:["ignore","pipe","pipe"]});
      },
    });
    const result = await p.prepare();
    assert.equal(result.commit, commit);
    assert.ok(existsSync(join(result.directory, "dist/src/server/main.js")));
    assert.ok(!existsSync(join(result.directory, "unexpected-install-script")));
    assert.ok(!existsSync(join(source, "dist")));
    assert.equal(runGit("status","--porcelain").trim(), "");
  } finally { rmSync(root,{recursive:true,force:true});rmSync(source,{recursive:true,force:true}); }
});
