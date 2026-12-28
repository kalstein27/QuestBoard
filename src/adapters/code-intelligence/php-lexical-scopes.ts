import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScipPhpLexicalScope, ScipPhpTypedMethodCall } from "./scip-normalizer.js";

export const PHP_DECLARATION_CACHE_SCHEMA_VERSION = 1;
const MAX_DECLARATION_CACHE_BYTES = 64 * 1024 * 1024;

export interface PhpDeclarationCacheOptions {
  readPath?: string;
  writePath?: string;
  dropPaths?: readonly string[];
}

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 32 * 1024 * 1024;
const MAX_CALL_REFERENCE_SITES = 250_000;
const DEFAULT_TIMEOUT_MS = 90_000;

function lexicalParserPath(): string {
  // Built output lives in dist/src/adapters/code-intelligence. Keep the
  // PHP AST parser as a source-controlled script, not a generated temp file.
  const compiledRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const candidates = [
    resolve(compiledRepoRoot, "scripts/questboard-php-scip-lexical-scopes.php"),
    resolve(process.cwd(), "scripts/questboard-php-scip-lexical-scopes.php"),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("SCIP PHP lexical AST bridge is unavailable");
  return found;
}

function isRange(value: unknown): value is [number, number, number, number] {
  return Array.isArray(value) && value.length === 4
    && value.every((item) => Number.isSafeInteger(item) && item >= 0)
    && ((value[0] as number) < (value[2] as number)
      || (value[0] === value[2] && (value[1] as number) <= (value[3] as number)));
}

function pointAtOrBefore(aLine: number, aColumn: number, bLine: number, bColumn: number): boolean {
  return aLine < bLine || (aLine === bLine && aColumn <= bColumn);
}

function validInitializerRange(
  value: unknown, name: readonly [number, number, number, number],
  owner: readonly [number, number, number, number],
): value is [number, number, number, number] {
  if (!isRange(value)) return false;
  return pointAtOrBefore(name[2], name[3], value[0], value[1])
    && pointAtOrBefore(owner[0], owner[1], value[0], value[1])
    && pointAtOrBefore(value[2], value[3], owner[2], owner[3])
    && !pointAtOrBefore(value[2], value[3], value[0], value[1]);
}

function rangesOverlap(
  a: readonly [number, number, number, number], b: readonly [number, number, number, number],
): boolean {
  return !pointAtOrBefore(a[2], a[3], b[0], b[1])
    && !pointAtOrBefore(b[2], b[3], a[0], a[1]);
}

export interface PhpParseFailure {
  path: string;
  line: number;
  message: string;
}

function parseResponse(value: unknown, paths: ReadonlySet<string>, options: PhpLexicalOptions): ReadonlyMap<string, readonly ScipPhpLexicalScope[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid PHP AST lexical response");
  }
  const object = value as Record<string, unknown>;
  if (!Number.isSafeInteger(object.parsed) || !Number.isSafeInteger(object.errors)
    || typeof object.documents !== "object" || !object.documents || Array.isArray(object.documents)) {
    throw new Error("Invalid PHP AST lexical diagnostics");
  }
  const documents = object.documents as Record<string, unknown>;
  const failures: PhpParseFailure[] = [];
  const failedPaths = new Set<string>();
  const incomplete = "PHP AST lexical extraction incomplete: parsed "
    + object.parsed + "/" + paths.size + ", errors " + object.errors;
  if (object.failures !== undefined && !Array.isArray(object.failures)) throw new Error("Invalid PHP AST failure diagnostics");
  for (const value of object.failures ?? []) {
    const failure = value as Partial<PhpParseFailure> | null;
    if (!failure || typeof failure.path !== "string" || !paths.has(failure.path)
      || /^[\\/]|^[A-Za-z]:|[\x00-\x1f\x7f]/.test(failure.path)
      || failure.path.split(/[\\/]/).some(part => part === "..")
      || failedPaths.has(failure.path) || Object.hasOwn(documents, failure.path)
      || !Number.isSafeInteger(failure.line) || failure.line! < 1
      || typeof failure.message !== "string" || !failure.message || failure.message.length > 300
      || /[\x00-\x1f\x7f]/.test(failure.message)) throw new Error("Invalid PHP AST failure diagnostics");
    failedPaths.add(failure.path);
    failures.push({ path: failure.path, line: failure.line!, message: failure.message });
  }
  if (object.errors !== failures.length || Number(object.parsed) + failures.length !== paths.size) {
    throw new Error(incomplete);
  }
  const scopes = new Map<string, readonly ScipPhpLexicalScope[]>();
  let total = 0;
  let totalCalls = 0;
  const validName = (value: unknown, max: number): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= max
    && !/[\r\n\0]/.test(value);
  for (const [path, list] of Object.entries(documents)) {
    if (!paths.has(path) || !Array.isArray(list)) throw new Error("Unexpected PHP AST document");
    const items: ScipPhpLexicalScope[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Invalid PHP lexical owner");
      }
      const scope = item as Record<string, unknown>;
      if (!isRange(scope.range) || !["method", "function", "anonymous", "anonymous_class", "class", "file"].includes(String(scope.type))) {
        throw new Error("Invalid PHP lexical scope range or type");
      }
      if (scope.type === "anonymous_class") {
        items.push({ type: "anonymous_class", range: scope.range });
      } else if (scope.type === "anonymous") {
        if (scope.className !== undefined) throw new Error("Anonymous scope cannot claim a named class");
        const calls: ScipPhpTypedMethodCall[] = [];
        if (scope.calls !== undefined && !Array.isArray(scope.calls)) throw new Error("Invalid anonymous typed calls");
        for (const raw of (scope.calls ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid anonymous typed call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.className, 1024) || !validName(call.name, 255) || !isRange(call.nameRange)
            || (call.evidenceSource !== undefined && !["native", "docblock", "native-union", "docblock-union"].includes(String(call.evidenceSource)))
            || (call.callStyle !== undefined && !["object", "static"].includes(String(call.callStyle)))) {
            throw new Error("Invalid anonymous call identity or range");
          }
          calls.push({ className: call.className, name: call.name, nameRange: call.nameRange,
            ...(call.callStyle ? { callStyle: call.callStyle as "object" | "static" } : {}),
            ...(call.evidenceSource ? { evidenceSource: call.evidenceSource as NonNullable<ScipPhpTypedMethodCall["evidenceSource"]> } : {}) });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP anonymous call sites exceed cap");
        }
        const unresolved = scope.unresolvedCalls ?? [];
        if (!Array.isArray(unresolved)) throw new Error("Invalid anonymous unresolved calls");
        const unresolvedCalls: Array<{ name: string; nameRange: [number, number, number, number] }> = [];
        for (const raw of unresolved) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid anonymous call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.name, 255) || !isRange(call.nameRange)) throw new Error("Invalid anonymous call site");
          unresolvedCalls.push({ name: call.name, nameRange: call.nameRange });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP call sites exceed cap");
        }
        items.push({ type: "anonymous", range: scope.range,
          ...(calls.length ? { calls } : {}), ...(unresolvedCalls.length ? { unresolvedCalls } : {}) });
      } else if (scope.type === "file") {
        const calls: ScipPhpTypedMethodCall[] = [];
        const instantiations: Array<{ className: string; nameRange: [number, number, number, number] }> = [];
        const unresolvedCalls: Array<{ name: string; nameRange: [number, number, number, number] }> = [];
        for (const raw of (scope.calls ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHP file call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.className, 1024) || !validName(call.name, 255) || !isRange(call.nameRange)) throw new Error("Invalid file call");
          if (call.callStyle !== undefined && !["object", "static"].includes(String(call.callStyle))) throw new Error("Invalid file call style");
          if (call.evidenceSource !== undefined && !["native", "docblock", "native-union", "docblock-union"].includes(String(call.evidenceSource))) throw new Error("Invalid file call evidence source");
          calls.push({ className: call.className, name: call.name, nameRange: call.nameRange,
            ...(call.callStyle ? { callStyle: call.callStyle as "object" | "static" } : {}),
            ...(call.evidenceSource ? { evidenceSource: call.evidenceSource as NonNullable<ScipPhpTypedMethodCall["evidenceSource"]> } : {}) });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP call cap exceeded");
        }
        if (scope.instantiations !== undefined && !Array.isArray(scope.instantiations)) {
          throw new Error("Invalid PHP file instantiations");
        }
        for (const raw of (scope.instantiations ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid file instantiation");
          const instantiation = raw as Record<string, unknown>;
          if (!validName(instantiation.className, 1024) || !isRange(instantiation.nameRange)) {
            throw new Error("Invalid file instantiation target or range");
          }
          instantiations.push({ className: instantiation.className, nameRange: instantiation.nameRange });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP instantiation sites exceed cap");
        }
        for (const raw of (scope.unresolvedCalls ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHP file unresolved call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.name, 255) || !isRange(call.nameRange)) throw new Error("Invalid file unresolved call");
          unresolvedCalls.push({ name: call.name, nameRange: call.nameRange });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP call cap exceeded");
        }
        const fileConstantReads: Array<[number, number, number, number]> = [];
        if (scope.fileConstantReads !== undefined && !Array.isArray(scope.fileConstantReads)) throw new Error("Invalid file constant reads");
        for (const range of (scope.fileConstantReads ?? []) as unknown[]) {
          if (!isRange(range) || !pointAtOrBefore(scope.range[0], scope.range[1], range[0], range[1])
            || !pointAtOrBefore(range[2], range[3], scope.range[2], scope.range[3])) throw new Error("Invalid file constant read range");
          fileConstantReads.push(range);
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP reference site cap exceeded");
        }
        items.push({ type: "file", range: scope.range,
          ...(fileConstantReads.length ? { fileConstantReads } : {}),
          ...(calls.length ? { calls } : {}),
          ...(instantiations.length ? { instantiations } : {}),
          ...(unresolvedCalls.length ? { unresolvedCalls } : {}) });
      } else if (scope.type === "class" && validName(scope.className, 1024) && isRange(scope.nameRange)) {
        if (scope.classKind !== undefined && !["class", "interface", "trait", "enum"].includes(String(scope.classKind))) {
          throw new Error("Invalid PHP lexical class kind");
        }
        if (!Array.isArray(scope.ancestors) || scope.ancestors.length > 128) throw new Error("Invalid PHP ancestors");
        const ancestors: Array<{ className: string; relation: "extends" | "implements" | "trait" }> = [];
        for (const raw of scope.ancestors) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHP ancestor");
          const ancestor = raw as Record<string, unknown>;
          if (!validName(ancestor.className, 1024)
            || !["extends", "implements", "trait"].includes(String(ancestor.relation))) throw new Error("Invalid PHP ancestor");
          ancestors.push({ className: ancestor.className, relation: ancestor.relation as "extends" | "implements" | "trait" });
        }
        const definitions: Array<{
          name: string; nameRange: [number, number, number, number];
          valueRange?: [number, number, number, number];
        }> = [];
        if (scope.propertyDefinitions !== undefined && !Array.isArray(scope.propertyDefinitions)) throw new Error("Invalid property definitions");
        for (const raw of (scope.propertyDefinitions ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHP property definition");
          const definition = raw as Record<string, unknown>;
          if (!validName(definition.name, 255) || !isRange(definition.nameRange)) throw new Error("Invalid PHP property definition range");
          if (definition.valueRange !== undefined
            && !validInitializerRange(definition.valueRange, definition.nameRange, scope.range)) {
            throw new Error("Invalid PHP property initializer range");
          }
          definitions.push({ name: definition.name, nameRange: definition.nameRange,
            ...(definition.valueRange ? { valueRange: definition.valueRange as [number, number, number, number] } : {}) });
          if (definitions.length > 15000) throw new Error("Too many PHP property declarations");
        }
        const constantDefinitions: Array<{
          name: string; nameRange: [number, number, number, number]; kind: "constant" | "enum_case";
          valueRange?: [number, number, number, number];
        }> = [];
        if (scope.constantDefinitions !== undefined && !Array.isArray(scope.constantDefinitions)) {
          throw new Error("Invalid PHP constant definitions");
        }
        for (const raw of (scope.constantDefinitions ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHP constant definition");
          const entry = raw as Record<string, unknown>;
          if (!validName(entry.name, 255) || !isRange(entry.nameRange)
            || !["constant", "enum_case"].includes(String(entry.kind))) {
            throw new Error("Invalid PHP constant definition token");
          }
          if (entry.valueRange !== undefined
            && !validInitializerRange(entry.valueRange, entry.nameRange, scope.range)) {
            throw new Error("Invalid PHP constant initializer range");
          }
          constantDefinitions.push({ name: entry.name, nameRange: entry.nameRange,
            ...(entry.valueRange ? { valueRange: entry.valueRange as [number, number, number, number] } : {}),
            kind: entry.kind as "constant" | "enum_case" });
          if (constantDefinitions.length > 15000) throw new Error("Too many PHP constant definitions");
        }
        const docMethods: Array<{ name: string; nameRange: [number, number, number, number]; isStatic: boolean }> = [];
        if (scope.docMethods !== undefined && !Array.isArray(scope.docMethods)) throw new Error("Invalid PHPDoc methods");
        for (const raw of (scope.docMethods ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid PHPDoc method");
          const declaration = raw as Record<string, unknown>;
          if (!validName(declaration.name, 255) || !isRange(declaration.nameRange) || typeof declaration.isStatic !== "boolean"
            || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(declaration.name)) throw new Error("Invalid PHPDoc method token");
          docMethods.push({ name: declaration.name, nameRange: declaration.nameRange, isStatic: declaration.isStatic });
          if (docMethods.length > 1024) throw new Error("Too many PHPDoc methods");
        }
        items.push({ type: "class", className: scope.className, range: scope.range,
          ...(scope.classKind !== undefined ? { classKind: scope.classKind as NonNullable<ScipPhpLexicalScope["classKind"]> } : {}),
          nameRange: scope.nameRange, ancestors, propertyDefinitions: definitions,
          constantDefinitions, docMethods });
      } else if (validName(scope.name, 255) && isRange(scope.nameRange)) {
        if (scope.className !== undefined && (scope.type !== "method" || !validName(scope.className, 1024))) {
          throw new Error("Invalid PHP lexical class identity");
        }
        if (scope.isStatic !== undefined && typeof scope.isStatic !== "boolean"
          || scope.isConcretePublic !== undefined && typeof scope.isConcretePublic !== "boolean"
          || scope.visibility !== undefined && !["public", "protected", "private"].includes(String(scope.visibility))) {
          throw new Error("Invalid PHP method modifiers");
        }
        if (scope.fileStaticReturnClass !== undefined && (scope.type !== "method" || !scope.className
          || scope.isStatic !== true || scope.visibility !== "public" || scope.isConcretePublic !== true
          || !validName(scope.fileStaticReturnClass, 1024))) throw new Error("Invalid PHP factory return");
        const calls: ScipPhpTypedMethodCall[] = [];
        if (scope.calls !== undefined && !Array.isArray(scope.calls)) throw new Error("Invalid PHP typed calls");
        for (const raw of (scope.calls ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid PHP typed call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.className, 1024) || !validName(call.name, 255) || !isRange(call.nameRange)) {
            throw new Error("Invalid PHP typed call identity or range");
          }
          if (call.evidenceSource !== undefined && !["native", "docblock", "native-union", "docblock-union"].includes(String(call.evidenceSource))) {
            throw new Error("Invalid PHP typed call evidence source");
          }
          if (call.callStyle !== undefined && !["object", "static"].includes(String(call.callStyle))) throw new Error("Invalid PHP call style");
          calls.push({ className: call.className, name: call.name, nameRange: call.nameRange,
            ...(call.callStyle ? { callStyle: call.callStyle as "object" | "static" } : {}),
            ...(call.evidenceSource ? { evidenceSource: call.evidenceSource as NonNullable<ScipPhpTypedMethodCall["evidenceSource"]> } : {}) });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP typed call count exceeds cap");
        }
        const unresolvedCalls: Array<{ name: string; nameRange: [number, number, number, number] }> = [];
        if (scope.unresolvedCalls !== undefined && !Array.isArray(scope.unresolvedCalls)) {
          throw new Error("Invalid PHP unresolved calls");
        }
        for (const raw of (scope.unresolvedCalls ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid PHP unresolved call");
          const call = raw as Record<string, unknown>;
          if (!validName(call.name, 255) || !isRange(call.nameRange)) throw new Error("Invalid PHP unresolved call range");
          unresolvedCalls.push({ name: call.name, nameRange: call.nameRange });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP call site count exceeds cap");
        }
        const propertyAccesses: Array<{ className: string; name: string;
          nameRange: [number, number, number, number]; kind: "reads" | "writes";
          evidenceSource?: "native" | "docblock" }> = [];
        if (scope.propertyAccesses !== undefined && !Array.isArray(scope.propertyAccesses)) throw new Error("Invalid property references");
        for (const raw of (scope.propertyAccesses ?? []) as unknown[]) {
          if (!raw || typeof raw !== "object") throw new Error("Invalid property access");
          const access = raw as Record<string, unknown>;
          if (!validName(access.className, 1024) || !validName(access.name, 255) || !isRange(access.nameRange)
            || !["reads", "writes"].includes(String(access.kind))
            || (access.evidenceSource !== undefined && !["native", "docblock"].includes(String(access.evidenceSource))))
            throw new Error("Invalid typed property access");
          propertyAccesses.push({ className: access.className, name: access.name,
            nameRange: access.nameRange, kind: access.kind as "reads" | "writes",
            ...(access.evidenceSource ? { evidenceSource: access.evidenceSource as "native" | "docblock" } : {}) });
          if (++totalCalls > MAX_CALL_REFERENCE_SITES) throw new Error("PHP reference site cap exceeded");
        }
        items.push({
          type: scope.type as "method" | "function",
          name: scope.name,
          nameRange: scope.nameRange,
          range: scope.range,
          ...(scope.className ? { className: scope.className as string } : {}),
          ...(scope.isStatic !== undefined ? { isStatic: scope.isStatic as boolean } : {}),
          ...(scope.isConcretePublic !== undefined ? { isConcretePublic: scope.isConcretePublic as boolean } : {}),
          ...(scope.fileStaticReturnClass !== undefined ? { fileStaticReturnClass: scope.fileStaticReturnClass as string } : {}),
          ...(scope.visibility !== undefined ? { visibility: scope.visibility as NonNullable<ScipPhpLexicalScope["visibility"]> } : {}),
          ...(calls.length ? { calls } : {}),
          ...(unresolvedCalls.length ? { unresolvedCalls } : {}),
          ...(propertyAccesses.length ? { propertyAccesses } : {}),
        });
      } else throw new Error("Invalid PHP lexical named scope");
      total++;
      if (total > 150000) throw new Error("PHP lexical scope count exceeds cap");
    }
    // A member's initializer may not consume another member's name/value or
    // an executable lexical scope. Reject ambiguous AST data, don't assign a
    // reference to a plausible class/member by name.
    const executables = items.filter(item => ["method", "function", "anonymous", "anonymous_class"].includes(item.type));
    for (const owner of items) {
      if (owner.type !== "class") continue;
      const members = [...(owner.propertyDefinitions ?? []), ...(owner.constantDefinitions ?? [])];
      for (const member of members) {
        if (!member.valueRange) continue;
        if (members.some(other => other !== member && (rangesOverlap(member.valueRange!, other.nameRange)
          || (other.valueRange && rangesOverlap(member.valueRange!, other.valueRange))))
          || executables.some(scope => rangesOverlap(member.valueRange!, scope.range))) {
          throw new Error("Ambiguous PHP initializer owner or executable overlap");
        }
      }
    }
    scopes.set(path, items);
  }
  if (Number(object.parsed) !== scopes.size || Number(object.errors) > paths.size) {
    throw new Error("Invalid PHP AST lexical document counts");
  }
  if (failures.length && options.strict !== false) {
    const first = failures[0]!;
    throw new Error(first.path + ":" + first.line + ": " + first.message + "; " + incomplete);
  }
  options.onFailures?.(failures);
  return scopes;
}

/** Reuse only unique native-document class declarations and explicit factory return types. */
export function phpFileStaticReturnContext(scopes: ReadonlyMap<string, readonly ScipPhpLexicalScope[]>): Record<string, string> {
  const classes = new Map<string, number>();
  for (const items of scopes.values()) for (const scope of items) {
    if (scope.type === "class" && scope.className) {
      const key = scope.className.toLowerCase();
      classes.set(key, (classes.get(key) ?? 0) + 1);
    }
  }
  const returns = new Map<string, string | null>();
  for (const items of scopes.values()) for (const scope of items) {
    if (scope.type !== "method" || !scope.className || !scope.name || classes.get(scope.className.toLowerCase()) !== 1) continue;
    const key = (scope.className + "::" + scope.name).toLowerCase();
    returns.set(key, returns.has(key) ? null : scope.fileStaticReturnClass ?? null);
  }
  return Object.fromEntries([...returns].filter((entry): entry is [string, string] => entry[1] !== null));
}

interface StoredPhpDeclarationCache {
  schemaVersion: number;
  files: Record<string, unknown>;
}

function readStoredPhpDeclarationCache(cachePath: string): StoredPhpDeclarationCache | undefined {
  try {
    if (!existsSync(cachePath)) return undefined;
    const stat = statSync(cachePath);
    if (!stat.isFile() || stat.size > MAX_DECLARATION_CACHE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (obj.schemaVersion !== PHP_DECLARATION_CACHE_SCHEMA_VERSION) return undefined;
    if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) return undefined;
    return {
      schemaVersion: PHP_DECLARATION_CACHE_SCHEMA_VERSION,
      files: obj.files as Record<string, unknown>,
    };
  } catch {
    return undefined;
  }
}

/** Validates that a persisted PHP declaration cache covers all untouched baseline native files. */
export function inspectPhpDeclarationCache(
  cachePath: string,
  requiredPaths: ReadonlySet<string>,
  validUntouchedPaths: ReadonlySet<string>,
): { ok: true; stalePaths: string[] } | { ok: false; reason: "missing_or_invalid" | "incomplete" } {
  const cache = readStoredPhpDeclarationCache(cachePath);
  if (!cache) return { ok: false, reason: "missing_or_invalid" };
  for (const required of requiredPaths) {
    if (!Object.hasOwn(cache.files, required)) {
      return { ok: false, reason: "incomplete" };
    }
  }
  const stalePaths: string[] = [];
  for (const cachedPath of Object.keys(cache.files)) {
    if (!validUntouchedPaths.has(cachedPath)) {
      stalePaths.push(cachedPath);
    }
  }
  return { ok: true, stalePaths };
}

/** Removes deleted/stale paths from php-declarations.json atomically when no native files were reparsed. */
export function prunePhpDeclarationCache(cachePath: string, dropPaths: ReadonlySet<string>): void {
  if (dropPaths.size === 0 || !existsSync(cachePath)) return;
  const cache = readStoredPhpDeclarationCache(cachePath);
  if (!cache) {
    rmSync(cachePath, { force: true });
    return;
  }
  let changed = false;
  for (const path of dropPaths) {
    if (Object.hasOwn(cache.files, path)) {
      delete cache.files[path];
      changed = true;
    }
  }
  if (!changed) return;
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(cache), { flag: "wx", mode: 0o600 });
    renameSync(tempPath, cachePath);
  } catch {
    rmSync(tempPath, { force: true });
    rmSync(cachePath, { force: true });
  }
}

/** Extracts unique static factory return signatures from a declaration cache for syntax-only PHP files. */
export function phpFileStaticReturnContextFromDeclarationCache(
  cachePath: string,
  dropPaths?: ReadonlySet<string>,
): Record<string, string> | undefined {
  const cache = readStoredPhpDeclarationCache(cachePath);
  if (!cache) return undefined;
  const classes = new Map<string, number>();
  const returns = new Map<string, string | null>();
  for (const [path, rawEntry] of Object.entries(cache.files)) {
    if (dropPaths?.has(path)) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const classesList = (rawEntry as { c?: unknown }).c;
    if (!Array.isArray(classesList)) continue;
    for (const rawCls of classesList) {
      if (!rawCls || typeof rawCls !== "object" || Array.isArray(rawCls)) continue;
      const cls = rawCls as { k?: unknown };
      if (typeof cls.k !== "string" || !cls.k) continue;
      classes.set(cls.k, (classes.get(cls.k) ?? 0) + 1);
    }
  }
  for (const [path, rawEntry] of Object.entries(cache.files)) {
    if (dropPaths?.has(path)) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const classesList = (rawEntry as { c?: unknown }).c;
    if (!Array.isArray(classesList)) continue;
    for (const rawCls of classesList) {
      if (!rawCls || typeof rawCls !== "object" || Array.isArray(rawCls)) continue;
      const cls = rawCls as { k?: unknown; m?: unknown };
      if (typeof cls.k !== "string" || !cls.k || classes.get(cls.k) !== 1 || !Array.isArray(cls.m)) continue;
      for (const rawMethod of cls.m) {
        if (!Array.isArray(rawMethod) || typeof rawMethod[0] !== "string") continue;
        const key = `${cls.k}::${rawMethod[0]}`;
        const fileReturn = typeof rawMethod[4] === "string" && rawMethod[4] ? rawMethod[4] : null;
        returns.set(key, returns.has(key) ? null : fileReturn);
      }
    }
  }
  return Object.fromEntries([...returns].filter((entry): entry is [string, string] => entry[1] !== null));
}

interface PhpLexicalOptions {
  phpExecutable?: string;
  timeoutMs?: number;
  fileStaticReturns?: Readonly<Record<string, string>>;
  declarationCache?: PhpDeclarationCacheOptions;
  strict?: boolean;
  /** Force resident PHP AST daemon on/off (default: auto inside isolated child for <=200 files). */
  useDaemon?: boolean;
  onFailures?: (failures: readonly PhpParseFailure[]) => void;
}

const PHP_AST_DAEMON_IDLE_MS = 180_000;
const MAX_PHP_AST_DAEMONS = 2;

interface ResidentPhpAstDaemon {
  key: string;
  child: ChildProcess;
  busy: boolean;
  closed: boolean;
  stderr: string;
  lineBuffer: string;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  queue: Array<() => void>;
}

const activePhpDaemons = new Map<string, ResidentPhpAstDaemon>();
let phpDaemonExitRegistered = false;

export function stopPhpLexicalScopeDaemons(): void {
  for (const daemon of activePhpDaemons.values()) {
    destroyPhpAstDaemon(daemon);
  }
  activePhpDaemons.clear();
}

function destroyPhpAstDaemon(daemon: ResidentPhpAstDaemon): void {
  daemon.closed = true;
  clearTimeout(daemon.idleTimer);
  daemon.idleTimer = undefined;
  if (activePhpDaemons.get(daemon.key) === daemon) {
    activePhpDaemons.delete(daemon.key);
  }
  try { daemon.child.stdin?.end(); } catch { /* ignore */ }
  try { if (daemon.child.exitCode === null && !daemon.child.killed) daemon.child.kill("SIGKILL"); } catch { /* ignore */ }
}

function schedulePhpDaemonIdle(daemon: ResidentPhpAstDaemon): void {
  clearTimeout(daemon.idleTimer);
  daemon.child.unref();
  daemon.idleTimer = setTimeout(() => {
    if (!daemon.busy) destroyPhpAstDaemon(daemon);
  }, PHP_AST_DAEMON_IDLE_MS);
  daemon.idleTimer.unref();
}

function acquirePhpAstDaemon(executable: string, script: string, canonicalRoot: string): ResidentPhpAstDaemon {
  const key = JSON.stringify([executable, script, canonicalRoot]);
  const existing = activePhpDaemons.get(key);
  if (existing && !existing.closed && existing.child.exitCode === null && !existing.child.killed) {
    clearTimeout(existing.idleTimer);
    existing.idleTimer = undefined;
    existing.child.ref();
    return existing;
  }
  if (existing) destroyPhpAstDaemon(existing);
  while (activePhpDaemons.size >= MAX_PHP_AST_DAEMONS) {
    const oldestKey = activePhpDaemons.keys().next().value;
    if (!oldestKey) break;
    const oldest = activePhpDaemons.get(oldestKey)!;
    if (oldest.busy) break;
    destroyPhpAstDaemon(oldest);
  }
  const child = spawn(executable, ["-d", "memory_limit=512M", script, canonicalRoot, "--daemon"], {
    cwd: canonicalRoot,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const daemon: ResidentPhpAstDaemon = {
    key,
    child,
    busy: false,
    closed: false,
    stderr: "",
    lineBuffer: "",
    queue: [],
  };
  child.stderr?.on("data", (chunk: Buffer) => {
    daemon.stderr += chunk.toString("utf8");
    if (daemon.stderr.length > 2048) daemon.stderr = daemon.stderr.slice(-2048);
  });
  child.once("close", () => {
    daemon.closed = true;
    clearTimeout(daemon.idleTimer);
    if (activePhpDaemons.get(key) === daemon) activePhpDaemons.delete(key);
  });
  child.stdin?.on("error", () => { /* handled by active request / close */ });
  activePhpDaemons.set(key, daemon);
  if (!phpDaemonExitRegistered) {
    phpDaemonExitRegistered = true;
    process.once("exit", () => stopPhpLexicalScopeDaemons());
  }
  return daemon;
}

async function runViaPhpAstDaemon(
  executable: string,
  script: string,
  canonicalRoot: string,
  payload: string,
  timeoutMs: number,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string; transportError: boolean }> {
  const daemon = acquirePhpAstDaemon(executable, script, canonicalRoot);
  if (daemon.busy) {
    await new Promise<void>((resolveWait) => daemon.queue.push(resolveWait));
  }
  if (daemon.closed || daemon.child.exitCode !== null || daemon.child.killed) {
    return { ok: false, error: "PHP AST daemon exited before request", transportError: true };
  }
  daemon.busy = true;
  daemon.stderr = "";
  const release = () => {
    daemon.busy = false;
    const next = daemon.queue.shift();
    if (next) {
      next();
    } else if (!daemon.closed && daemon.child.exitCode === null) {
      schedulePhpDaemonIdle(daemon);
    }
  };
  return await new Promise((resolvePromise) => {
    let settled = false;
    let outputBytes = 0;
    const timer = setTimeout(() => {
      finish({ ok: false, error: "SCIP PHP AST lexical extraction failed: timeout", transportError: true }, true);
    }, timeoutMs);
    timer.unref();
    const finish = (
      outcome: { ok: true; result: unknown } | { ok: false; error: string; transportError: boolean },
      killDaemon = false,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      daemon.child.stdout?.off("data", onData);
      daemon.child.off("error", onError);
      daemon.child.off("close", onClose);
      if (killDaemon) destroyPhpAstDaemon(daemon);
      release();
      resolvePromise(outcome);
    };
    const onData = (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_RESULT_BYTES) {
        finish({ ok: false, error: "SCIP PHP AST lexical extraction failed: output exceeded 32MiB cap", transportError: false }, true);
        return;
      }
      daemon.lineBuffer += chunk.toString("utf8");
      const newline = daemon.lineBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = daemon.lineBuffer.slice(0, newline).trim();
      daemon.lineBuffer = daemon.lineBuffer.slice(newline + 1);
      if (!line) return;
      try {
        const parsed = JSON.parse(line) as { ok?: boolean; result?: unknown; error?: string };
        if (parsed.ok === true && parsed.result !== undefined) {
          finish({ ok: true, result: parsed.result });
        } else {
          finish({ ok: false, error: typeof parsed.error === "string" ? parsed.error : "Invalid PHP AST daemon reply", transportError: false });
        }
      } catch {
        finish({ ok: false, error: "Malformed PHP AST daemon JSON frame", transportError: true }, true);
      }
    };
    const onError = (error: Error) => {
      finish({ ok: false, error: error.message, transportError: true }, true);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finish({
        ok: false,
        error: `PHP AST daemon exited (${signal ? `signal ${signal}` : `code ${code}`})${daemon.stderr ? `: ${daemon.stderr.slice(-200)}` : ""}`,
        transportError: true,
      }, true);
    };
    daemon.child.stdout?.on("data", onData);
    daemon.child.once("error", onError);
    daemon.child.once("close", onClose);
    const wire = payload.replace(/[\r\n]+/g, " ") + "\n";
    daemon.child.stdin?.write(wire, (error) => {
      if (error) finish({ ok: false, error: error.message, transportError: true }, true);
    });
  });
}

function shouldUsePhpAstDaemon(options: PhpLexicalOptions, pathCount: number): boolean {
  if (options.useDaemon !== undefined) return options.useDaemon;
  const raw = process.env.QUESTBOARD_CODE_MAP_PHP_AST_DAEMON?.trim();
  if (raw === "1") return true;
  if (raw === "0") return false;
  return process.env.QUESTBOARD_CODE_MAP_ISOLATED_CHILD === "1" && pathCount <= 200;
}

/** Read-only PHP Parser 5 lexical extents. Only explicit, accounted file parse failures can be tolerated. */
export async function extractPhpLexicalScopes(
  canonicalRoot: string,
  documentPaths: readonly string[],
  options: PhpLexicalOptions = {},
): Promise<ReadonlyMap<string, readonly ScipPhpLexicalScope[]>> {
  // macOS /tmp is a symlink to /private/tmp. Always pass a canonical root to
  // the PHP reader so it can enforce a strict path containment boundary.
  canonicalRoot = realpathSync.native(canonicalRoot);
  const paths = [...new Set(documentPaths.filter((path) => path.toLowerCase().endsWith(".php")))];
  if (!paths.length) return new Map();
  if (paths.length > 10000) throw new Error("SCIP PHP lexical document count exceeds cap");
  const hasFileStaticReturns = Boolean(options.fileStaticReturns && Object.keys(options.fileStaticReturns).length);
  const hasDeclarationCache = Boolean(
    options.declarationCache && (options.declarationCache.readPath || options.declarationCache.writePath),
  );
  const basePayload = hasDeclarationCache
    ? JSON.stringify({ paths, declarationCache: options.declarationCache })
    : JSON.stringify(paths);
  const contextPayload = hasFileStaticReturns
    ? JSON.stringify({
        paths,
        fileStaticReturns: options.fileStaticReturns,
        ...(hasDeclarationCache ? { declarationCache: options.declarationCache } : {}),
      })
    : basePayload;
  // Optional factory context must not invalidate an otherwise supported index,
  // but an explicit declaration cache is required for incremental parity.
  const payload = Buffer.byteLength(contextPayload) <= MAX_INPUT_BYTES ? contextPayload : basePayload;
  if (Buffer.byteLength(payload) > MAX_INPUT_BYTES) throw new Error("SCIP PHP lexical input exceeds cap");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 180_000) {
    throw new Error("Invalid SCIP PHP AST timeout");
  }
  const script = lexicalParserPath();
  const executable = options.phpExecutable ?? process.env.QUESTBOARD_PHP_EXECUTABLE?.trim() ?? "php";

  if (shouldUsePhpAstDaemon(options, paths.length)) {
    const reply = await runViaPhpAstDaemon(executable, script, canonicalRoot, payload, timeoutMs);
    if (reply.ok) {
      return parseResponse(reply.result, new Set(paths), options);
    }
    if (!reply.transportError) {
      throw new Error(`SCIP PHP AST lexical extraction failed: ${reply.error}`);
    }
    // Transport/spawn failure in resident mode: fall back cleanly to one-shot invocation.
  }

  return await new Promise((resolvePromise, reject) => {
    const child = spawn(executable, ["-d", "memory_limit=512M", script, canonicalRoot], {
      cwd: canonicalRoot,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    let outputBytes = 0;
    let stderr = "";
    let finished = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timeout.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_RESULT_BYTES) child.kill("SIGKILL");
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 2048) stderr = stderr.slice(-2048);
    });
    const finish = (error?: Error, value?: ReadonlyMap<string, readonly ScipPhpLexicalScope[]>) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolvePromise(value ?? new Map());
    };
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (finished) return;
      if (timedOut || signal || code !== 0 || outputBytes > MAX_RESULT_BYTES) {
        finish(new Error("SCIP PHP AST lexical extraction failed: "
          + (timedOut ? "timeout" : outputBytes > MAX_RESULT_BYTES
            ? "output exceeded 32MiB cap" : signal ? "signal" : "exit " + code)
          + (stderr ? " (diagnostic: " + stderr.slice(-300) + ")" : "")));
        return;
      }
      try {
        finish(undefined, parseResponse(JSON.parse(Buffer.concat(stdout).toString("utf8")), new Set(paths), options));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.on("error", () => { /* close/error handler owns terminal status */ });
    child.stdin.end(payload);
  });
}
