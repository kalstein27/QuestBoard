import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScipPhpProvider } from "../src/adapters/code-intelligence/scip-php-provider.js";
import { createCodeMapIndexObserver } from "../src/application/code-map-index-observability.js";
import { indexDirectory, normalizePhpScipDocumentPaths } from "../src/adapters/code-intelligence/scip-provider.js";
import { CompositeCodeIntelligenceProvider, materializeCodeFileHierarchy, queryCodeGraph } from "../src/index.js";
import type {
  ScipIndexReader,
  ScipProcessRunOptions,
  ScipProcessRunResult,
  ScipProcessRunner,
} from "../src/adapters/code-intelligence/scip-provider.js";
import { normalizeScipGraph, parseScipJsonIndex, type ScipJsonIndex } from "../src/adapters/code-intelligence/scip-normalizer.js";

class FakeRunner implements ScipProcessRunner {
  readonly calls: Array<{ executable: string; args: readonly string[]; options: ScipProcessRunOptions }> = [];
  constructor(readonly onRun?: (options: ScipProcessRunOptions) => void) {}

  async run(executable: string, args: readonly string[], options: ScipProcessRunOptions): Promise<ScipProcessRunResult> {
    this.calls.push({ executable, args: [...args], options });
    this.onRun?.(options);
    return { stdout: "", stderr: "", exitCode: 0 };
  }
}

class FakeIndexReader implements ScipIndexReader {
  readonly paths: string[] = [];
  constructor(readonly index: ScipJsonIndex) {}

  async read(indexPath: string): Promise<ScipJsonIndex> {
    this.paths.push(indexPath);
    return this.index;
  }
}

function phpIndex(): ScipJsonIndex {
  const caller = "scip-php composer example/app 1.0.0 src/functions.php/caller().";
  const target = "scip-php composer example/app 1.0.0 src/functions.php/target().";
  return parseScipJsonIndex({
    documents: [{
      relativePath: "src/functions.php",
      language: "php",
      symbols: [
        { symbol: caller, displayName: "caller", kind: "Function" },
        { symbol: target, displayName: "target", kind: "Function" },
      ],
      occurrences: [
        { symbol: caller, symbolRoles: 1, range: [1, 9, 15], enclosingRange: [1, 0, 3, 1] },
        { symbol: target, symbolRoles: 0, range: [2, 4, 10] },
        { symbol: target, symbolRoles: 1, range: [4, 9, 15], enclosingRange: [4, 0, 4, 20] },
      ],
    }],
    externalSymbols: [],
  });
}

function preparePhpProject(root: string): string {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "vendor", "bin"), { recursive: true });
  writeFileSync(join(root, "composer.json"), "{}\n");
  writeFileSync(join(root, "composer.lock"), "{}\n");
  writeFileSync(join(root, "vendor", "autoload.php"), "<?php\n");
  const executable = join(root, "vendor", "bin", process.platform === "win32" ? "scip-php.bat" : "scip-php");
  writeFileSync(executable, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
  if (process.platform !== "win32") chmodSync(executable, 0o755);
  writeFileSync(join(root, "src", "functions.php"), [
    "<?php",
    "function caller() {",
    "    target();",
    "}",
    "function target() {}",
  ].join("\n"));
  return executable;
}

test("SCIP PHP uses the project-local Composer executable, externalizes index.scip, and preserves semantic calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-project-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    const executable = preparePhpProject(root);
    const runner = new FakeRunner(({ cwd }) => writeFileSync(join(cwd, "index.scip"), "fixture"));
    const reader = new FakeIndexReader(phpIndex());
    const provider = new ScipPhpProvider(runner, {
      storageRoot,
      indexReader: reader,
      now: () => "2026-10-06T00:00:00.000Z",
    });

    const graph = await provider.indexProject({ projectId: "php-project", rootPath: root });

    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0]?.executable, executable);
    assert.deepEqual(runner.calls[0]?.args, []);
    assert.equal(runner.calls[0]?.options.cwd, root);
    assert.equal(existsSync(join(root, "index.scip")), false, "generated index.scip must not remain in the project");
    assert.equal(reader.paths.length, 1);
    assert.equal(reader.paths[0]?.startsWith(storageRoot), true);
    assert.equal(readFileSync(reader.paths[0]!, "utf8"), "fixture");
    assert.equal(graph.coverage?.providers[0]?.providerId, "scip-php");
    assert.equal(graph.coverage?.languages[0]?.language, "php");
    assert.deepEqual(graph.coverage?.languages[0]?.providerIds, ["scip-php"]);
    assert.equal(graph.relations.filter((relation) => relation.kind === "calls").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP accepts a short delayed Docker-style artifact appearance after indexer success", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-delayed-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-delayed-store-"));
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  try {
    preparePhpProject(root);
    const runner: ScipProcessRunner = {
      async run(_executable, _args, options) {
        scheduled = setTimeout(() => writeFileSync(join(options.cwd, "index.scip"), "delayed-scip"), 55);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const reader = new FakeIndexReader(phpIndex());
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: reader });
    const observer = createCodeMapIndexObserver();
    const graph = await observer.run(() => provider.indexProject({ projectId: "php-delayed", rootPath: root }));
    assert.equal(graph.projectId, "php-delayed");
    assert.equal(reader.paths.length, 1);
    assert.equal(readFileSync(reader.paths[0]!, "utf8"), "delayed-scip");
    assert.equal(existsSync(join(root, "index.scip")), false);
    assert.equal(observer.snapshot().indexers[0]?.artifactVisibility, "delayed");
    assert.ok((observer.snapshot().indexers[0]?.artifactWaitMs ?? 0) >= 55);
  } finally {
    if (scheduled) clearTimeout(scheduled);
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP waits for a nonempty artifact, not an early empty file", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-partial-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-partial-store-"));
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  try {
    preparePhpProject(root);
    const runner: ScipProcessRunner = {
      async run(_executable, _args, options) {
        writeFileSync(join(options.cwd, "index.scip"), "");
        scheduled = setTimeout(() => writeFileSync(join(options.cwd, "index.scip"), "complete-scip"), 65);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const reader = new FakeIndexReader(phpIndex());
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: reader });
    const graph = await provider.indexProject({ projectId: "php-partial", rootPath: root });
    assert.equal(graph.projectId, "php-partial");
    assert.equal(readFileSync(reader.paths[0]!, "utf8"), "complete-scip");
    assert.equal(existsSync(join(root, "index.scip")), false);
  } finally {
    if (scheduled) clearTimeout(scheduled);
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP missing artifact has bounded diagnostic and preserves prior external index", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-missing-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-missing-store-"));
  try {
    preparePhpProject(root);
    let produce = true;
    const runner: ScipProcessRunner = {
      async run(_executable, _args, options) {
        if (produce) writeFileSync(join(options.cwd, "index.scip"), "last-good-scip");
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const reader = new FakeIndexReader(phpIndex());
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: reader });
    const request = { projectId: "php-missing", rootPath: root };
    await provider.indexProject(request);
    const retainedPath = join(indexDirectory(storageRoot, request), "index.scip");
    assert.equal(readFileSync(retainedPath, "utf8"), "last-good-scip");
    produce = false;
    const observer = createCodeMapIndexObserver();
    await assert.rejects(observer.run(() => provider.indexProject(request)), error => {
      const typed = error as { code?: string; cause?: Error };
      assert.equal(typed.code, "code_map_semantic_index_failed");
      assert.match(typed.cause?.message ?? "", /artifact=missing, waitedMs=/);
      return true;
    });
    const indexer = observer.snapshot().indexers[0];
    assert.equal(indexer?.artifactVisibility, "missing");
    assert.ok((indexer?.artifactWaitMs ?? 0) >= 350);
    assert.ok((indexer?.artifactWaitMs ?? 1000) < 1000);
    assert.equal(readFileSync(retainedPath, "utf8"), "last-good-scip");
    assert.equal(existsSync(join(root, "index.scip")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP receipt proves wrapper execution, stderr handling and unchanged native artifact", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-observe-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-observe-store-"));
  try {
    const executable = preparePhpProject(root);
    const runner: ScipProcessRunner = {
      async run(_path, _args, options) {
        writeFileSync(join(options.cwd, "index.scip"), "same-bytes");
        return { stdout: "indexed 1 file", stderr: "pass" + "word=dummy-token", exitCode: 0 };
      },
    };
    const provider = new ScipPhpProvider(runner, {
      storageRoot, indexerExecutable: executable, indexReader: new FakeIndexReader(phpIndex()),
    });
    const request = { projectId: "php-observe", rootPath: root };
    const first = createCodeMapIndexObserver();
    await first.run(() => provider.indexProject(request));
    const firstRun = first.snapshot().indexers[0];
    assert.equal(firstRun?.source, "environment");
    assert.equal(firstRun?.configuredExecutable, executable);
    assert.equal(firstRun?.invokedExecutable, executable);
    assert.equal(firstRun?.invocationMode, "external_indexer");
    assert.equal(firstRun?.exitCode, 0);
    assert.ok((firstRun?.artifactBytes ?? 0) > 0);
    assert.match(firstRun?.artifactSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(firstRun?.artifactUnchanged, undefined);
    assert.doesNotMatch(firstRun?.stderrTail ?? "", /dummy-token/);
    assert.ok(first.snapshot().stages.some(stage => stage.stage === "external_indexer"));

    const second = createCodeMapIndexObserver();
    await second.run(() => provider.indexProject(request));
    assert.equal(second.snapshot().indexers[0]?.artifactUnchanged, true);
    assert.equal(second.snapshot().indexers[0]?.artifactSha256, firstRun?.artifactSha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP coverage reports all first-party eligible files rather than calling native document count complete", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-coverage-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    preparePhpProject(root);
    writeFileSync(join(root, "src", "not-indexed.php"), "<?php function missing() {}\n");
    mkdirSync(join(root, "vendor", "package"), { recursive: true });
    writeFileSync(join(root, "vendor", "package", "dependency.php"), "<?php\n");
    const runner = new FakeRunner(({ cwd }) => writeFileSync(join(cwd, "index.scip"), "fixture"));
    const nativeIndex = phpIndex();
    nativeIndex.documents.push({
      relativePath: "vendor/package/dependency.php",
      language: "php",
      occurrences: [],
      symbols: [],
    });
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: new FakeIndexReader(nativeIndex) });
    const graph = await provider.indexProject({ projectId: "coverage", rootPath: root });
    const php = graph.coverage?.languages.find((entry) => entry.language === "php");
    assert.equal(php?.semanticEligibleFileCount, 2,
      "first-party file inventory includes missing source but excludes installed Composer vendor");
    assert.equal(php?.semanticIndexedFileCount, 1,
      "out-of-scope vendor SCIP documents cannot inflate first-party indexing claims");
    assert.equal(php?.fileCount, 2);
    assert.equal(runner.calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("Composer source scope excludes views and translations without hiding native out-of-scope documents or real misses", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-composer-scope-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    preparePhpProject(root);
    writeFileSync(join(root, "composer.json"), JSON.stringify({
      autoload: { "psr-4": { "App\\": "app/" } },
      "autoload-dev": { "psr-4": { "Tests\\": "tests/" } },
      bin: ["bin/cli.php"],
    }));
    const samples = new Map([
      ["app/Controller.php", "<?php class Controller {}"],
      ["app/Config/settings.php", "<?php return ['enabled' => true];"],
      ["app/views/panel.blade.php", "{{ $value }}"],
      ["tests/FeatureTest.php", "<?php class FeatureTest {}"],
      ["bin/cli.php", "<?php function command() {}"],
      ["database/migrations/2026_create.php", "<?php return new class {};"],
      ["routes/api.php", "<?php function routeHandler() {}"],
      ["lang/en/messages.php", "<?php return ['ok' => 'Okay'];"],
      ["resources/views/page.blade.php", "{{ $value }}"],
    ]);
    for (const [path, contents] of samples) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
    const index = phpIndex();
    index.documents.push({ relativePath: "app/Controller.php", language: "php", symbols: [], occurrences: [] });
    index.documents.push({ relativePath: "vendor/external.php", language: "php", symbols: [], occurrences: [] });
    const runner = new FakeRunner(({ cwd }) => writeFileSync(join(cwd, "index.scip"), "fixture"));
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: new FakeIndexReader(index) });
    const graph = await provider.indexProject({ projectId: "composer-scope", rootPath: root });
    const php = graph.coverage?.languages.find((entry) => entry.language === "php");
    assert.equal(php?.fileCount, 10, "all first-party PHP files remain discoverable");
    assert.equal(php?.semanticEligibleFileCount, 5,
      "Composer app/tests/bin plus a genuine native document outside those roots");
    assert.equal(php?.semanticIndexedFileCount, 2, "vendor-native PHP is not a first-party success");
    assert.equal(php?.semanticExcludedFileCount, 5,
      "Blade inside a PSR-4 root and out-of-scope translation/migration/route remain file-only");
    assert.equal(php?.semanticExclusionReason, "provider_project_scope");
    const files = queryCodeGraph(materializeCodeFileHierarchy(graph,
      [...samples.keys(), "src/functions.php"].map(path => ({ path }))), "scip-php", { operation: "list_files" });
    if (files.operation !== "list_files") throw Error("wrong operation");
    const byPath = new Map(files.files.map(file => [file.path, file]));
    assert.equal(byPath.get("tests/FeatureTest.php")?.reason, "scip_php_document_missing");
    assert.equal(byPath.get("tests/FeatureTest.php")?.analysisState, "included");
    assert.equal(byPath.get("lang/en/messages.php")?.reason, "scip_php_outside_composer_scope");
    assert.equal(byPath.get("lang/en/messages.php")?.analysisState, "excluded");
    assert.equal(byPath.get("app/views/panel.blade.php")?.reason, "scip_php_template_excluded");
    assert.equal(byPath.get("app/views/panel.blade.php")?.analysisState, "excluded");
    writeFileSync(join(root, "composer.json"), JSON.stringify({
      autoload: { classmap: ["app/*/src"] },
    }));
    const uncertainGraph = await provider.indexProject({ projectId: "composer-wildcard", rootPath: root });
    const uncertainPhp = uncertainGraph.coverage?.languages.find((entry) => entry.language === "php");
    assert.equal(uncertainPhp?.semanticEligibleFileCount, 8,
      "unknown Composer patterns must retain every non-template PHP file as eligible");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("P2 PHP coverage counts scoped native documents including documents without definitions", () => {
  const graph = normalizeScipGraph({
    projectId: "scope-php", rootPath: "/workspace/project", indexedAt: "2026-12-02T00:00:00Z",
    providerId: "scip-php",
    index: { documents: ["src/empty.php", "Tests/empty.php"].map(relativePath => ({
      relativePath, language: "php", occurrences: [], symbols: [],
    })), externalSymbols: [] },
    phpEligibleFilePaths: ["src/empty.php", "src/missing.php", "Tests/empty.php", "Tests/missing.php"],
    phpDiscoveredFilePaths: ["src/empty.php", "src/missing.php", "Tests/empty.php", "Tests/missing.php", "templates/main.blade.php"],
    excludedPaths: ["Tests", "**/*.blade.php"],
  });
  const coverage = graph.coverage?.languages.find(entry => entry.language === "php");
  assert.equal(coverage?.fileCount, 2);
  assert.equal(coverage?.semanticEligibleFileCount, 2);
  assert.equal(coverage?.semanticIndexedFileCount, 1);
  assert.equal(coverage?.semanticExcludedFileCount, 0);
  assert.deepEqual(coverage?.semanticFileDiagnostics, [{ path: "src/missing.php", reason: "scip_php_document_missing" }]);
});

test("SCIP PHP Windows absolute and backslash document paths restore real test call facts", () => {
  const index = phpIndex();
  const original = index.documents[0]!;
  const projectRoot = "C:\\Workspace\\Demo";
  const testPath = "Tests/FeatureTest.php";
  for (const relativePath of ["c:\\workspace\\demo\\tests\\FeatureTest.php", "Tests\\FeatureTest.php", "C:/Workspace/Demo/Tests/FeatureTest.php"]) {
    const input = { ...index, documents: [{ ...original, relativePath }] };
    const normalized = normalizePhpScipDocumentPaths(input, projectRoot, [testPath]);
    assert.equal(normalized.documents[0]?.relativePath, testPath);
    const graph = normalizeScipGraph({ projectId: "win-php", rootPath: projectRoot,
      indexedAt: "2026-12-02T00:00:00Z", providerId: "scip-php", index: normalized,
      sourceTextByPath: new Map([[testPath, "<?php\nfunction caller() {\n    target();\n}\nfunction target() {}"]]),
      phpEligibleFilePaths: [testPath], phpDiscoveredFilePaths: [testPath] });
    assert.equal(graph.coverage?.languages[0]?.semanticIndexedFileCount, 1);
    assert.deepEqual(graph.coverage?.languages[0]?.semanticFileDiagnostics, []);
    assert.equal(graph.relations.filter(edge => edge.kind === "calls").length, 1);
    assert.ok(graph.nodes.every(node => !node.location || node.location.path === testPath));
    assert.ok(graph.relations.flatMap(edge => edge.evidence ?? []).every(evidence => evidence.location.path === testPath));
  }
  for (const relativePath of ["C:\\Workspace\\DemoSibling\\Test.php", "D:\\Demo\\Test.php", "..\\outside.php", "C:relative.php"]) {
    assert.throws(() => normalizePhpScipDocumentPaths({ ...index, documents: [{ ...original, relativePath }] },
      projectRoot, [testPath]), /not safely relative/);
  }
});

test("SCIP PHP test coverage and production callers depend on the actual cross-file native document", async () => {
  const rootPath = "C:\\Workspace\\Demo";
  const servicePath = "src/Service.php";
  const testPath = "tests/FeatureTest.php";
  const service = "scip-php composer example/app 1.0.0 src/Service.php/App/Service#execute().";
  const caller = "scip-php composer example/app 1.0.0 tests/FeatureTest.php/Tests/FeatureTest#testExecute().";
  const serviceLines = ["<?php", "namespace App;", "class Service {", "  public static function execute() {}", "}"];
  const testLines = ["<?php", "namespace Tests;", "class FeatureTest {", "  public function testExecute() {", "    \\App\\Service::execute();", "  }", "}"];
  const occurrenceRange = (lines: string[], line: number, token: string) => {
    const start = lines[line]!.indexOf(token);
    assert.ok(start >= 0);
    return [line, start, start + token.length];
  };
  const native = {
    relativePath: servicePath, language: "php",
    symbols: [{ symbol: service, displayName: "execute", kind: "Method" }],
    occurrences: [{ symbol: service, symbolRoles: 1, range: occurrenceRange(serviceLines, 3, "execute"), enclosingRange: [3, 0, 3, serviceLines[3]!.length] }],
  };
  const nativeTest = {
    relativePath: "c:\\workspace\\demo\\tests\\FeatureTest.php", language: "php",
    symbols: [{ symbol: caller, displayName: "testExecute", kind: "Method" }],
    occurrences: [
      { symbol: caller, symbolRoles: 1, range: occurrenceRange(testLines, 3, "testExecute"), enclosingRange: [3, 0, 5, testLines[5]!.length] },
      { symbol: service, symbolRoles: 0, range: occurrenceRange(testLines, 4, "execute") },
    ],
  };
  for (const includeTestDocument of [false, true]) {
    const paths = [servicePath, testPath];
    const index = normalizePhpScipDocumentPaths(parseScipJsonIndex({
      documents: includeTestDocument ? [native, nativeTest] : [native],
    }), rootPath, paths);
    const contribution = normalizeScipGraph({
      projectId: "php-test-callers", rootPath, indexedAt: "2026-12-02T00:00:00Z",
      providerId: "scip-php", index, phpEligibleFilePaths: paths, phpDiscoveredFilePaths: paths,
      sourceTextByPath: new Map([[servicePath, serviceLines.join("\n")], [testPath, testLines.join("\n")]]),
    });
    const provider = new CompositeCodeIntelligenceProvider([{
      providerId: "scip-php", languages: ["php"], fidelity: "semantic-call",
      capabilities: { incrementalIndexing: false, impactAnalysis: false, callTrace: true },
      indexProject: async () => contribution,
    }], { listFiles: async () => paths.map(path => ({ path })) });
    const graph = await provider.indexProject({ projectId: "php-test-callers", rootPath });
    const files = queryCodeGraph(graph, "scip-php", { operation: "list_files", path: "tests/", language: "php" });
    assert.equal(files.operation, "list_files");
    assert.equal(files.counts.semantic, includeTestDocument ? 1 : 0);
    assert.equal(files.files[0]?.reason, includeTestDocument ? "native_scip_evidence" : "scip_php_document_missing");
    const target = graph.nodes.find(node => node.kind === "method" && node.name === "execute" && node.location?.path === servicePath);
    assert.ok(target);
    const callers = queryCodeGraph(graph, "scip-php", { operation: "relations", nodeId: target.id, semantic: "callers" });
    assert.equal(callers.operation, "relations");
    assert.equal(callers.totalCount, includeTestDocument ? 1 : 0);
    if (includeTestDocument) {
      assert.equal(callers.entries[0]?.node.name, "testExecute");
      assert.equal(callers.entries[0]?.node.location?.path, testPath);
      assert.equal(callers.entries[0]?.relation.evidence?.[0]?.location.path, testPath);
    }
  }
});

test("SCIP PHP refuses to overwrite a pre-existing project index.scip", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-existing-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    preparePhpProject(root);
    writeFileSync(join(root, "index.scip"), "keep-me");
    const runner = new FakeRunner();
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: new FakeIndexReader(phpIndex()) });

    await assert.rejects(
      provider.indexProject({ projectId: "php-project", rootPath: root }),
      /refuses to overwrite an existing project index\.scip/,
    );
    assert.equal(readFileSync(join(root, "index.scip"), "utf8"), "keep-me");
    assert.equal(runner.calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP fails before execution when the Composer project is not ready", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-unready-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "main.php"), "<?php\n");
    writeFileSync(join(root, "composer.json"), "{}\n");
    const runner = new FakeRunner();
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: new FakeIndexReader(phpIndex()) });

    await assert.rejects(
      provider.indexProject({ projectId: "php-project", rootPath: root }),
      /composer\.lock/,
    );
    assert.equal(runner.calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test("SCIP PHP is a no-op semantic contribution when a repository has no PHP files", async () => {
  const root = mkdtempSync(join(tmpdir(), "questboard-scip-php-empty-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "questboard-scip-php-storage-"));
  try {
    writeFileSync(join(root, "README.md"), "no php here\n");
    const runner = new FakeRunner();
    const provider = new ScipPhpProvider(runner, { storageRoot, indexReader: new FakeIndexReader(phpIndex()) });

    const graph = await provider.indexProject({ projectId: "empty-project", rootPath: root });
    assert.equal(runner.calls.length, 0);
    assert.equal(graph.nodes.length, 0);
    assert.equal(graph.coverage?.providers[0]?.providerId, "scip-php");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  }
});