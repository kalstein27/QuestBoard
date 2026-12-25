import assert from "node:assert/strict";
import test from "node:test";
import {
  createCodeMapIndexObserver,
  indexDiagnosticsFromError,
  measureCodeMapIndexStage,
  observeCodeMapIndexer,
  recordCodeMapIndexArtifact,
} from "../src/application/code-map-index-observability.js";

test("Code Map index observer redacts credentials, tokens, local paths, and long secrets from indexer tails", async () => {
  const observer = createCodeMapIndexObserver();
  const longSecret = "A".repeat(96);
  const fakePat = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
  const fakeApiKey = ["sk", "live1234567890abcdefghij"].join("-");
  const rawStdout = [
    "line-0-trimmed",
    "line-1-trimmed",
    "Fetching https://alice:s3cr3t@git.example.com/repo.git",
    "Authorization: Bearer super_secret_bearer_token_123456",
    "api_key=my_private_api_key_999999 token:tok_xyz_12345",
    `${fakePat} ${fakeApiKey}`,
    "Reading /Users/alice/private/project/src/index.ts and C:\\Users\\bob\\work\\app.php",
    `blob=${longSecret}`,
  ].join("\n");

  await observer.run(async () => {
    await measureCodeMapIndexStage("external_indexer", async () => {
      await observeCodeMapIndexer(
        {
          providerId: "scip-php",
          configuredExecutable: "vendor/bin/scip-php",
          invokedExecutable: "vendor/bin/scip-php",
          source: "project_local",
          invocationMode: "explicit_project_files",
        },
        async () => ({ stdout: rawStdout, stderr: "password=topsecret /home/dev/secret.php", exitCode: 0 }),
      );
      recordCodeMapIndexArtifact("scip-php", {
        artifactBytes: 4096,
        artifactSha256: "abc123",
        artifactUnchanged: false,
        artifactVisibility: "immediate",
        artifactWaitMs: 0,
      });
    });
    measureCodeMapIndexStage("file_inventory", () => 42);
  });

  const diag = observer.snapshot();
  assert.deepEqual(diag.stages.map(s => s.stage), ["file_inventory", "external_indexer"]);
  assert.equal(diag.stages[0]!.samples, 1);
  assert.equal(diag.stages[1]!.samples, 1);
  assert.equal(diag.indexers.length, 1);

  const run = diag.indexers[0]!;
  assert.equal(run.exitCode, 0);
  assert.equal(run.artifactBytes, 4096);
  assert.equal(run.artifactVisibility, "immediate");

  const combined = `${run.stdoutTail ?? ""}\n${run.stderrTail ?? ""}`;
  for (const forbidden of [
    "alice:s3cr3t",
    "super_secret_bearer_token_123456",
    "my_private_api_key_999999",
    "tok_xyz_12345",
    fakePat.slice(0, 14),
    fakeApiKey.slice(0, 17),
    "/Users/alice",
    "C:\\Users\\bob",
    "/home/dev",
    "topsecret",
    longSecret,
    "line-0-trimmed",
  ]) {
    assert.ok(!combined.includes(forbidden), `Expected diagnostic tail to omit ${forbidden}`);
  }
  assert.ok(combined.includes("[credential]@"));
  assert.ok(combined.includes("[redacted]"));
  assert.ok(combined.includes("[local-path]"));
  assert.ok(combined.includes("[long-value]"));
  assert.ok((run.stdoutTail?.length ?? 0) <= 512);
  assert.ok((run.stderrTail?.length ?? 0) <= 512);
});

test("Code Map index observer caps recorded indexers at 4 and preserves failure exit details", async () => {
  const observer = createCodeMapIndexObserver();
  await observer.run(async () => {
    for (let i = 0; i < 6; i++) {
      if (i === 0) {
        await assert.rejects(
          observeCodeMapIndexer(
            {
              providerId: `p-${i}`,
              configuredExecutable: "bin",
              invokedExecutable: "bin",
              source: "bundled",
            },
            async () => {
              const err = new Error("failed") as Error & { result?: { stdout: string; stderr: string; exitCode: number } };
              err.result = { stdout: "", stderr: "fatal error", exitCode: 2 };
              throw err;
            },
          ),
          /failed/,
        );
      } else {
        await observeCodeMapIndexer(
          {
            providerId: `p-${i}`,
            configuredExecutable: "bin",
            invokedExecutable: "bin",
            source: "bundled",
          },
          async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
        );
      }
    }
  });

  const diag = observer.snapshot();
  assert.equal(diag.indexers.length, 4);
  assert.equal(diag.indexers[0]!.exitCode, 2);
  assert.equal(diag.indexers[0]!.stderrTail, "fatal error");
  assert.equal(indexDiagnosticsFromError({ indexDiagnostics: diag }), diag);
  assert.equal(indexDiagnosticsFromError(new Error("plain")), undefined);
  assert.equal(indexDiagnosticsFromError(null), undefined);
});
