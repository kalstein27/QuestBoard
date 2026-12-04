import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { QuestBoardService, SqliteQuestBoardRepository } from "../src/index.js";
import { createQuestBoardMcpHandler } from "../src/adapters/mcp/mcp-server.js";
import { BundledScipIndexReader, indexDirectory } from "../src/adapters/code-intelligence/scip-provider.js";
import { createConfiguredCodeMapRuntime } from "../src/server/code-map-config.js";

test("real PHP Composer selection distinguishes omitted namespace-free files from native documents at MCP boundary", { timeout: 30000 }, async t => {
  const autoload = process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if (!autoload || process.platform === "win32" || !existsSync(autoload)) {
    t.skip("Trusted disposable POSIX native Composer fixture unavailable"); return;
  }
  const vendor = dirname(realpathSync(autoload));
  if (!existsSync(join(vendor, "bin/scip-php")) || !existsSync(join(dirname(vendor), "composer.lock"))) {
    t.skip("Native SCIP PHP fixture unavailable"); return;
  }
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "qb-rev7-selection-")));
  const root = join(temp, "project"), storageRoot = join(temp, "storage");
  const repository = new SqliteQuestBoardRepository();
  try {
    mkdirSync(root);
    symlinkSync(vendor, join(root, "vendor"), "dir");
    copyFileSync(join(dirname(vendor), "composer.lock"), join(root, "composer.lock"));
    writeFileSync(join(root, "composer.json"), JSON.stringify({
      name: "fixture/rev7-selection",
      autoload: { "psr-4": { "App\\": "src/" }, classmap: ["legacy/"],
        "exclude-from-classmap": ["src/Excluded.php"] },
      "autoload-dev": { "psr-4": { "Tests\\": "tests/" } },
    }));
    const files = {
      "src/Service.php": "<?php namespace App; class Service { public function run(): void { $this->target(); } public function target(): void {} }",
      "src/GlobalClass.php": "<?php class GlobalClass { public function go(): void {} }",
      "src/functions.php": "<?php function helper(): int { return 1; }",
      "src/script.php": "<?php strlen('fixture');",
      "src/empty.php": "<?php // comment",
      "src/Excluded.php": "<?php function deliberatelyExcluded(): int { return 5; }",
      "src/namespacedFunctions.php": "<?php namespace App; function helper2(): int { return 2; }",
      "legacy/LegacyClass.php": "<?php class LegacyClass { public function go(): void {} }",
      "legacy/functions.php": "<?php function legacyhelper(): int { return 3; }",
      "tests/GlobalTest.php": "<?php class GlobalTest {}",
      "tests/functions.php": "<?php function testhelper(): int { return 4; }",
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
    const wrapper = join(temp, "external-indexer");
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    writeFileSync(wrapper, "#!/bin/sh\nexec php " + quote(join(vendor, "bin/scip-php")) + ' "$@"\n', { mode: 0o700 });
    const service = new QuestBoardService(repository);
    for (const explicit of [false, true]) {
      const project = service.createProject({ name: explicit ? "explicit" : "external", rootPath: root }, { id: "agent:test", provider: "test" });
      const env = { ...process.env, QUESTBOARD_CODE_MAP: "1",
        QUESTBOARD_CODE_MAP_PROVIDERS: "scip-php", QUESTBOARD_CODE_MAP_STORAGE_ROOT: storageRoot,
        QUESTBOARD_SCIP_PHP_EXECUTABLE: explicit ? join(root, "vendor/bin/scip-php") : wrapper };
      const codeMapService = createConfiguredCodeMapRuntime(env, repository).service;
      assert.ok(codeMapService);
      const request = { projectId: project.id, rootPath: root };
      const { graph } = await codeMapService.refresh(request);
      const raw = await new BundledScipIndexReader().read(join(indexDirectory(storageRoot, request), "index.scip"));
      const nativePaths = raw.documents.map(d => d.relativePath).sort();
      assert.deepEqual(nativePaths, explicit ? Object.keys(files).filter(path => path !== "src/Excluded.php").sort()
        : ["legacy/LegacyClass.php", "src/Service.php"]);
      const handler = createQuestBoardMcpHandler({ service, codeMapService }, "rev7-selection-fixture");
      const reply = await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "questboard_query_code_map", arguments: { projectId: project.id, operation: "list_files", language: "php", limit: 100 },
      } }) as any;
      assert.equal(reply.result.isError, undefined, JSON.stringify(reply));
      const page = reply.result.structuredContent.query;
      assert.equal(page.matchedCount, Object.keys(files).length);
      const byPath = new Map<string, any>(page.files.map((f: any) => [f.path, f]));
      assert.equal(byPath.get("legacy/LegacyClass.php").reason, "native_scip_evidence");
      assert.equal(byPath.get("src/Service.php").reason, "native_scip_evidence");
      const coverage = graph.coverage?.languages.find(l => l.language === "php");
      assert.equal(coverage?.semanticIndexedFileCount, nativePaths.length);
      const target = graph.nodes.find(n => n.location?.path === "src/Service.php" && n.name === "target");
      assert.ok(target, "existing native method retained");
      const callers = await handler.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
        name: "questboard_query_code_map", arguments: { projectId: project.id, operation: "relations", nodeId: target.id, semantic: "callers" },
      } }) as any;
      assert.ok(callers.result.structuredContent.query.entries.some((e: any) => e.node.name === "run"));
      for (const path of Object.keys(files).filter(path => !nativePaths.includes(path))) {
        const file = byPath.get(path);
        assert.notEqual(file.analysisLevel, "semantic");
        assert.equal(file.reason, "scip_php_document_missing");
        assert.equal(file.diagnostic?.nativeSelectionMode, explicit ? "explicit_project_files" : "external_indexer");
        assert.match(file.diagnostic?.message ?? "", explicit
          ? /after explicit project file selection/i : /external indexer.*without.*explicit file list/i);
      }
      if (explicit) {
        assert.deepEqual(coverage?.semanticFileDiagnostics, [{ path: "src/Excluded.php",
          reason: "scip_php_document_missing", nativeSelectionMode: "explicit_project_files" }]);
        assert.equal(byPath.get("src/GlobalClass.php").reason, "native_scip_evidence");
      }
      const restoredService = createConfiguredCodeMapRuntime(env, repository).service;
      assert.ok(restoredService);
      assert.equal(restoredService.snapshotLifecycleState(project.id)?.snapshotSource, "persisted");
      assert.deepEqual(restoredService.getCached(project.id)?.graph.coverage?.languages.find(l => l.language === "php")?.semanticFileDiagnostics,
        coverage?.semanticFileDiagnostics);
      const restoredHandler = createQuestBoardMcpHandler({ service, codeMapService: restoredService }, "rev7-selection-reloaded");
      const restored = await restoredHandler.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
        name: "questboard_query_code_map", arguments: { projectId: project.id, operation: "list_files", language: "php", limit: 100 },
      } }) as any;
      assert.equal(restored.result.isError, undefined, JSON.stringify(restored));
      assert.deepEqual(restored.result.structuredContent.query.files, page.files);
      console.log(JSON.stringify({ explicit, selected: nativePaths.length, missing: Object.keys(files).length - nativePaths.length }));
    }
  } finally { repository.close(); rmSync(temp, { recursive: true, force: true }); }
});
