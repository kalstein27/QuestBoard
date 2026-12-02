import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { QuestBoardService, SqliteQuestBoardRepository } from "../src/index.js";
import { executeQuestBoardAgentTool } from "../src/adapters/agent-tools.js";
import { CompositeCodeIntelligenceProvider } from "../src/application/composite-code-intelligence-provider.js";
import { CodeMapService } from "../src/application/code-map-service.js";
import { queryCodeGraph } from "../src/application/code-map-query.js";
import { ScipPhpProvider, scipPhpNativeInvocation } from "../src/adapters/code-intelligence/scip-php-provider.js";
import { BundledScipIndexReader, ExecFileScipProcessRunner, indexDirectory } from "../src/adapters/code-intelligence/scip-provider.js";
import { FileSystemCodeFileInventory } from "../src/adapters/code-intelligence/file-inventory.js";

// Explicit opt-in: a trusted disposable Composer fixture, never a production
// project. It contains the native indexer and the four App classes plus
// tests/FeatureTest.php, excluded tests/data/Excluded.php, public/index.php.
test("native PHP indexing: Windows selector adaptation and script owner through composite queries", async t => {
  const fixture = process.env.QUESTBOARD_TEST_SCIP_PHP_FIXTURE_ROOT;
  if (!fixture) { t.skip("Trusted disposable native SCIP PHP Composer fixture unavailable"); return; }
  const rootPath = realpathSync(fixture);
  const manifestPath = join(rootPath, "composer.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.name, "fixture/qb-native");
  assert.equal(manifest.autoload["psr-4"]["Tests\\"], "tests/");
  assert.ok(!existsSync(join(rootPath, "index.scip")));
  const storageRoot = mkdtempSync(join(tmpdir(), "qb-native-regression-"));
  const classFile = join(rootPath, "vendor/davidrjenni/scip-php/src/Composer/Composer.php");
  const entry = join(rootPath, "vendor/davidrjenni/scip-php/bin/scip-php");
  const autoload = join(rootPath, "vendor/autoload.php");
  const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  const before = [manifestPath, join(rootPath, "composer.lock"), classFile, autoload].map(hash);
  const actual = new ExecFileScipProcessRunner();
  const invocation = scipPhpNativeInvocation(rootPath, join(rootPath, "vendor/bin/scip-php.bat"), "win32");
  assert.ok(invocation.args[0]?.endsWith("questboard-php-scip-native.php"));
  const custom = join(rootPath, "custom-indexer");
  assert.deepEqual(scipPhpNativeInvocation(rootPath, custom, "win32"), { executable: custom, args: [] });
  const quote = (value: string) => "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
  // Emulate only the Windows rtrim behavior, without changing installed source.
  // Everything after file selection is the real native indexer, decoder, AST,
  // composite graph and query path. This is not a Windows runtime test.
  const original = readFileSync(classFile, "utf8").replaceAll("\r\n", "\n");
  const needle = "rtrim($p, DIRECTORY_SEPARATOR)";
  assert.equal(original.split(needle).length, 2);
  assert.equal(original.split("__DIR__").length, 2);
  const emulatedClass = join(storageRoot, "selector.php");
  writeFileSync(emulatedClass, original.replace(needle, "rtrim($p, chr(92))").replace("__DIR__", quote(dirname(classFile))));
  const emulatedEntry = join(storageRoot, "emulated.php");
  writeFileSync(emulatedEntry, "<?php require " + quote(autoload) + "; require " + quote(emulatedClass)
    + "; $_composer_autoload_path = " + quote(autoload) + "; require " + quote(entry) + ";");
  const preload = join(storageRoot, "preload.php");
  writeFileSync(preload, "<?php require " + quote(autoload) + "; require " + quote(emulatedClass) + ";");
  const otherDirectory = join(rootPath, "api-v2");
  const classless = join(rootPath, "tests", "Helper.php");
  assert.ok(!existsSync(otherDirectory) && !existsSync(classless));
  try {
    mkdirSync(otherDirectory);
    writeFileSync(join(otherDirectory, "endpoint.php"), "<?php use App\\Factory; $handler = Factory::make(); $handler->handle();");
    writeFileSync(classless, "<?php namespace Tests; function helper(): int { return 1; }");
    for (const repaired of [false, true]) {
      const request = { rootPath, projectId: repaired ? "native-repaired" : "native-emulated", excludedPaths: ["tests/data"] };
      const inventory = new FileSystemCodeFileInventory();
      const provider = new ScipPhpProvider({
        run: async (executable, args, options) => {
          if (repaired) {
            assert.equal(executable, invocation.executable);
            assert.equal(args[0], invocation.args[0]);
            assert.ok(args[1] && JSON.parse(readFileSync(args[1], "utf8")).includes("tests/FeatureTest.php"));
          }
          const result = await actual.run(invocation.executable,
            repaired ? ["-d", "auto_prepend_file=" + preload, ...args] : [emulatedEntry], options);
          if (repaired) assert.match(result.stderr, /explicit native PHP file selection;.*declaredAdded=2; scriptsAdded=2/);
          return result;
        },
      }, { storageRoot });
      const service = new CodeMapService(new CompositeCodeIntelligenceProvider([provider], inventory));
      const { graph } = await service.refresh(request);
      const native = await new BundledScipIndexReader().read(join(indexDirectory(storageRoot, request), "index.scip"));
      const nativePaths = native.documents.map(d => d.relativePath.replaceAll("\\", "/"));
      assert.equal(nativePaths.some(p => p.endsWith("tests/FeatureTest.php")), repaired);
      assert.equal(nativePaths.includes("tests/Helper.php"), repaired);
      assert.equal(nativePaths.includes("api-v2/endpoint.php"), repaired);
      assert.equal(nativePaths.includes("public/index.php"), repaired);
      assert.ok(!nativePaths.some(p => p.endsWith("tests/data/Excluded.php")));
      const find = (name: string, file: string) => {
        const node = graph.nodes.find(n => n.name === name && n.location?.path === file);
        assert.ok(node, name + " at " + file);
        return node;
      };
      const contract = find("handle", "src/HandlerInterface.php");
      const tested = find("testedOnly", "src/Service.php");
      const execute = find("execute", "src/Service.php");
      const script = find("index.php", "public/index.php");
      const otherScript = find("endpoint.php", "api-v2/endpoint.php");
      const callers = queryCodeGraph(graph, "scip-php", { operation: "relations", nodeId: contract.id, semantic: "callers" });
      assert.equal(callers.operation, "relations");
      assert.equal(callers.totalCount, 2);
      assert.deepEqual(new Set(callers.entries.map(e => e.node.id)), new Set([script.id, otherScript.id]));
      const trace = queryCodeGraph(graph, "scip-php", { operation: "call_trace", nodeId: execute.id,
        direction: "incoming", depth: 3, includeImplementations: true, compact: true });
      assert.equal(trace.operation, "call_trace");
      assert.ok(trace.dispatchTrace?.paths.some(p => p.relatedNode.id === script.id
        && p.steps.map(s => s.kind).join(",") === "call,possible_dispatch,call"));
      assert.ok(trace.dispatchTrace?.paths.some(p => p.relatedNode.id === otherScript.id));
      const files = queryCodeGraph(graph, "scip-php", { operation: "list_files", language: "php", path: "tests" });
      assert.equal(files.operation, "list_files");
      assert.equal(files.counts.semantic, repaired ? 2 : 0);
      const tests = queryCodeGraph(graph, "scip-php", { operation: "relations", nodeId: tested.id, semantic: "callers" });
      assert.equal(tests.operation, "relations");
      assert.equal(tests.totalCount, repaired ? 1 : 0);
      if (repaired) assert.equal(tests.entries[0]?.node.location?.path, "tests/FeatureTest.php");
      const repository = new SqliteQuestBoardRepository();
      try {
        const context = { service: new QuestBoardService(repository), codeMapService: service };
        for (const input of [
          { operation: "relations", nodeId: contract.id, semantic: "callers" },
          { operation: "call_trace", nodeId: execute.id, direction: "incoming", depth: 3, includeImplementations: true, compact: true },
          { operation: "list_files", language: "php", path: "tests" },
          { operation: "relations", nodeId: tested.id, semantic: "callers" },
        ] as const) {
          const result = await executeQuestBoardAgentTool(context, "questboard_query_code_map", { projectId: request.projectId, ...input }) as { query: unknown };
          assert.deepEqual(result.query, await service.queryAsync(request.projectId, input));
        }
      } finally { repository.close(); }
      console.log(JSON.stringify({ repaired, nativeTestDocument: repaired, testSemantic: files.counts.semantic,
        testCallers: tests.totalCount, scriptCallers: callers.totalCount,
        entryTrace: trace.dispatchTrace?.paths.some(p => p.relatedNode.id === script.id) }));
      assert.ok(!existsSync(join(rootPath, "index.scip")));
    }
    assert.deepEqual([manifestPath, join(rootPath, "composer.lock"), classFile, autoload].map(hash), before);
  } finally {
    rmSync(otherDirectory, { recursive: true, force: true });
    rmSync(classless, { force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});
