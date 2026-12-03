import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("logged local daemon launch appends stdout and stderr across startup failures and restart", { timeout: 30000 }, async t => {
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !existsSync(npmCli)) { t.skip("Run through npm to test the actual npm launch contract"); return; }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qb-daemon-log-")));
  const log = join(root, ".questboard", "daemon.log");
  const script = JSON.parse(readFileSync("package.json", "utf8")).scripts["daemon:local:logged"];
  assert.equal(typeof script, "string");
  let daemon: ChildProcess | undefined;
  try {
    symlinkSync(resolve("dist"), join(root, "dist"), "junction");
    writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, scripts: { "daemon:local:logged": script } }));
    const env = { ...process.env, QUESTBOARD_DB_PATH: join(root, "test.sqlite"),
      QUESTBOARD_IDENTITY_PATH: join(root, "identity.json"), QUESTBOARD_CODE_MAP: "0",
      QUESTBOARD_TAILNET: "0", QUESTBOARD_HOST: "127.0.0.1", QUESTBOARD_PORT: "invalid-first" };
    const args = [npmCli, "run", "daemon:local:logged"];
    const failure = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 10000 });
    assert.equal(failure.status, 1, failure.stderr);
    const first = readFileSync(log, "utf8");
    assert.match(first, /QUESTBOARD_PORT must be an integer/);
    const second = spawnSync(process.execPath, args, {
      cwd: root, env: { ...env, QUESTBOARD_HOST: "", QUESTBOARD_PORT: "4317" }, encoding: "utf8", timeout: 10000,
    });
    assert.equal(second.status, 1, second.stderr);
    const prior = readFileSync(log, "utf8");
    assert.ok(prior.startsWith(first), "second launch must retain first failure verbatim");
    assert.match(prior.slice(first.length), /QUESTBOARD_HOST must not be empty/);
    if (process.platform === "win32") {
      // Failure-and-relaunch is cross-platform. Graceful process-group shutdown
      // below is a POSIX-only harness, not a Windows service manager.
      t.diagnostic("Windows: actual startup failure retention checked; normal restart harness is POSIX only");
      return;
    }
    const probe = createServer();
    await new Promise<void>((ok, fail) => { probe.once("error", fail); probe.listen(0, "127.0.0.1", ok); });
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((ok, fail) => probe.close(error => error ? fail(error) : ok()));
    const base = "http://127.0.0.1:" + port;
    async function stop() {
      if (!daemon) return;
      const child = daemon; daemon = undefined;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, "exit");
      // This is the disposable npm process group created by this test.
      process.kill(-child.pid!, "SIGTERM");
      await done;
      for (let i = 0; i < 100; i++) {
        try { await fetch(base + "/health", { signal: AbortSignal.timeout(100) }); }
        catch { return; }
        await delay(20);
      }
      assert.fail("disposable daemon did not stop");
    }
    for (let i = 0; i < 2; i++) {
      daemon = spawn(process.execPath, args, { cwd: root, env: { ...env, QUESTBOARD_PORT: String(port) },
        detached: true, stdio: "ignore" });
      for (let n = 0; n < 200; n++) {
        assert.equal(daemon.exitCode, null, "daemon exited before health");
        try { if ((await fetch(base + "/health", { signal: AbortSignal.timeout(100) })).ok) break; } catch {}
        if (n === 199) assert.fail("daemon did not become healthy");
        await delay(25);
      }
      await stop();
    }
    const final = readFileSync(log, "utf8");
    assert.ok(final.startsWith(prior), "successful restarts must retain both prior errors");
    assert.equal((final.match(/QuestBoard Web\/API listening on/g) ?? []).length, 2);
    console.log("DAEMON_LOG_RETENTION", JSON.stringify({ priorBytes: Buffer.byteLength(prior),
      finalBytes: Buffer.byteLength(final), startupErrors: 2, healthyLaunches: 2 }));
  } finally {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const done = once(daemon, "exit");
      try { process.kill(-daemon.pid!, "SIGTERM"); } catch {}
      await done;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
