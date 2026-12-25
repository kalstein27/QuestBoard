/** SourceKit-LSP semantic Swift calls. Never infer edges from matching names. */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  type CodeGraphSnapshot,
  type CodeIndexRequest,
  type CodeIntelligenceProvider,
  type CodeNode,
  type CodeRelation,
  type CodeSourceLocation,
} from "../../application/code-intelligence.js";
import { FileSystemCodeFileInventory } from "./file-inventory.js";
import { scopedCodeMapFiles } from "../../application/code-map-path-scope.js";
import type { CodeFileInventory } from "../../application/code-map-hierarchy.js";
import { swiftSourceFunctionDeclarations } from "../../application/code-map-lexical-declarations.js";

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type DocumentSymbol = { name: string; kind: number; selectionRange: Range; range?: Range; children?: DocumentSymbol[] };
type HierarchyItem = { name: string; kind: number; uri: string; range: Range; selectionRange: Range; data?: unknown };
type OutgoingCall = { to: HierarchyItem; fromRanges: Range[] };
type DefinitionLocation = { uri: string; range: Range };
type DefinitionLink = { targetUri: string; targetSelectionRange: Range };
type EvidenceRejectionReason =
  | "invalid_lsp_range" | "outside_caller_span" | "column_mismatch"
  | "ambiguous_nearby_site" | "unverified_call_token" | "nested_local_function"
  | "callee_label_mismatch";
type RpcReply = { id: number; result?: unknown; error?: { code?: number; message?: string } };

const PROVIDER_ID = "sourcekit-lsp";
export const DEFAULT_SOURCEKIT_MAX_FILES = 150;
export const MIN_SOURCEKIT_MAX_FILES = 10;
export const MAX_SOURCEKIT_MAX_FILES = 5_000;
export const DEFAULT_SOURCEKIT_MAX_FUNCTIONS = 20_000;
export const MIN_SOURCEKIT_MAX_FUNCTIONS = 100;
export const MAX_SOURCEKIT_MAX_FUNCTIONS = 100_000;
export const DEFAULT_SOURCEKIT_MAX_FILE_KIB = 768;
export const MIN_SOURCEKIT_MAX_FILE_KIB = 64;
export const MAX_SOURCEKIT_MAX_FILE_KIB = 16_384;
export const DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS = 256;
export const MIN_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS = 0;
export const MAX_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS = 10_000;
export const DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS = 20_000;
export const MIN_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS = 1_000;
export const MAX_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS = 300_000;
const PROVENANCE = [{ providerId: PROVIDER_ID, fidelity: "semantic-call" as const, freshness: "fresh" as const }];
// TouchPilot's ContentView.swift exceeds 512 KiB while remaining under 768 KiB.
const DEFAULT_MAX_SWIFT_FILE_BYTES = DEFAULT_SOURCEKIT_MAX_FILE_KIB * 1024;
type SwiftSource = { lines: string[]; declarations: readonly { name: string; line: number; column: number }[] };

function swiftSource(text: string): SwiftSource {
  return { lines: text.split(/\r?\n/), declarations: swiftSourceFunctionDeclarations(text) };
}

/** A bounded, fail-open check of external labels from one verified declaration. */
function currentSwiftCalleeLabels(source: SwiftSource | null, callee: CodeNode): string[] | undefined {
  const line = callee.location?.startLine;
  const column = callee.location?.startColumn;
  if (!source || !line || !column) return undefined;
  const declaration = source.lines.slice(line - 1, line + 15).join("\n")
    .slice(column - 1, column + 4095);
  if (!declaration.startsWith(callee.name)) return undefined;
  const opening = declaration.indexOf("(", callee.name.length);
  // Do not cross a generic signature or another declaration while searching.
  if (opening < 0 || opening > 120 || /[{};]/.test(declaration.slice(0, opening))) return undefined;
  let depth = 1;
  let closing = -1;
  for (let i = opening + 1; i < declaration.length; i++) {
    if (declaration[i] === "(") depth++;
    else if (declaration[i] === ")" && --depth === 0) { closing = i; break; }
  }
  if (closing < 0) return undefined;
  const parameters = declaration.slice(opening + 1, closing).trim();
  if (!parameters) return [];
  // A complex type/default may contain commas. Never guess its boundaries.
  if (/[()<>{}"']|\/[/*]/.test(parameters)) return undefined;
  const labels: string[] = [];
  for (const part of parameters.split(",")) {
    const label = /^\s*(?:@\w+\s+)*(?:(\w+)\s+)?([A-Za-z_]\w*)\s*:/.exec(part);
    if (!label) return undefined;
    labels.push(label[1] ?? label[2]!);
  }
  return labels;
}

function functionName(name: string): string | null {
  // Accessors, operators and SDK declarations are not modeled as function-to-function calls.
  return name.match(/(?:^|\.)([A-Za-z_][A-Za-z_0-9]*)\s*\(/)?.[1] ?? null;
}

function sourcePosition(source: SwiftSource, name: string, start: Position): Position | null {
  if (!Number.isInteger(start.line) || !Number.isInteger(start.character)
    || start.line < 0 || start.character < 0) return null;
  const candidates = source.declarations.filter((decl) => decl.name === name);
  const atLine = candidates.filter((decl) => decl.line === start.line + 1);
  // Prefer current-source syntax anchors. Never guess between overloads in the same file.
  const match = atLine.length === 1 ? atLine[0]
    : candidates.length === 1 ? candidates[0] : undefined;
  if (match) return { line: match.line - 1, character: match.column - 1 };
  if (candidates.length > 1) return null;
  const line = source.lines[start.line];
  // Some valid Swift declarations have attributes/modifiers unsupported by the
  // conservative lexical scanner. Accept only the exact source token at this line.
  if (line && !line.trimStart().startsWith("//") && name !== "init") {
    const token = new RegExp(`\\bfunc\\s+${name}\\b`).exec(line);
    if (token) {
      const column = token.index + token[0].lastIndexOf(name);
      if (Math.abs(column - start.character) <= 2)
        return { line: start.line, character: column };
    }
  }
  // Swift initializers are not lexical `func` declarations; require an exact source token.
  if (name === "init" && /^init[!?]?\s*\(/.test(line?.slice(start.character) ?? "")
    && /^\s*(?:(?:convenience|required|public|internal|private|fileprivate|override)\s+)*$/.test(line!.slice(0, start.character))) return start;
  return null;
}

type InvocationSite = { name: string; position: Position };
type BodyScan = { sites: InvocationSite[]; declarations: Position[]; filterName?: string };

/** Current-source body boundary, never a source of semantic call edges. */
function swiftFunctionBodyEnd(source: SwiftSource, startLine: number, startColumn: number,
  scan?: BodyScan): Position | null {
  let parameterDepth = 0;
  let sawParameters = false;
  let inBody = false;
  let braceDepth = 0;
  let commentDepth = 0;
  let quoted: { delimiter: string; hashes: string } | null = null;
  for (let row = startLine - 1; row < source.lines.length; row++) {
    const line = source.lines[row]!;
    if (scan && (row - startLine > 2000 || line.includes("#/"))) return null;
    // Conditional compilation can contain mutually exclusive brace structures.
    if (/^\s*#(?:if|elseif|else|endif)\b/.test(line)) return null;
    for (let col = row === startLine - 1 ? startColumn - 1 : 0; col < line.length; col++) {
      if (quoted) {
        const close = quoted.delimiter + quoted.hashes;
        if (line.startsWith(close, col)) { col += close.length - 1; quoted = null; }
        else if (!quoted.hashes && line[col] === "\\") col++;
        continue;
      }
      if (commentDepth > 0) {
        if (line.startsWith("/*", col)) { commentDepth++; col++; }
        else if (line.startsWith("*/", col)) { commentDepth--; col++; }
        continue;
      }
      if (line.startsWith("//", col)) break;
      if (line.startsWith("/*", col)) { commentDepth++; col++; continue; }
      const stringStart = /^(#+)?("""|")/.exec(line.slice(col));
      if (stringStart) {
        quoted = { hashes: stringStart[1] ?? "", delimiter: stringStart[2]! };
        col += stringStart[0].length - 1;
        continue;
      }
      if (!inBody) {
        if (line[col] === "(") parameterDepth++;
        else if (line[col] === ")" && parameterDepth > 0) {
          parameterDepth--;
          if (parameterDepth === 0) sawParameters = true;
        } else if (line[col] === "{" && sawParameters && parameterDepth === 0) {
          inBody = true;
          braceDepth = 1;
        } else if (line[col] === ";" || line[col] === "}") return null;
      } else if (line[col] === "{") braceDepth++;
      else if (line[col] === "}" && --braceDepth === 0)
        return { line: row + 1, character: col };
      else if (scan && /[A-Za-z_]/.test(line[col]!)
        && (col === 0 || !/[\w$]/.test(line[col - 1]!))) {
        const token = /^[A-Za-z_]\w*/.exec(line.slice(col))?.[0];
        if (!token) continue;
        // Do not mistake declarations for invocation sites, including inline
        // declarations not covered by the line-based lexical inventory.
        if (token === "func") {
          const declaration = /^func\s+([A-Za-z_]\w*)\b/.exec(line.slice(col));
          if (!declaration) return null;
          scan.declarations.push({ line: row,
            character: col + declaration[0].lastIndexOf(declaration[1]!) });
        } else if (!/\bfunc\s+$/.test(line.slice(0, col))
          && (!scan.filterName || scan.filterName === token)
          && !/["'`/]/.test(line)
          && /^\s*\(/.test(line.slice(col + token.length))
          && !/^(?:if|while|for|switch|guard|return|throw|catch|init|deinit|super|self)$/.test(token)) {
          if (scan.sites.length >= 512) return null;
          scan.sites.push({ name: token, position: { line: row, character: col } });
        }
        col += token.length - 1;
      }
    }
  }
  return null;
}

/** Reject only demonstrable named-argument mismatches, not inferred receiver types. */
function matchesSwiftCalleeLabels(
  source: SwiftSource, lineIndex: number, column: number, tokenLength: number,
  signature: string | undefined,
  declaredLabels?: readonly string[],
): boolean {
  // A compact SourceKit name encodes external labels, e.g. Type.enqueue(_:codedSize:).
  const compact = signature?.match(/\(([_A-Za-z0-9:]*)\)$/)?.[1];
  if (declaredLabels === undefined
    && (compact === undefined || (compact && !/^(?:[A-Za-z_][A-Za-z_0-9]*:)+$/.test(compact))))
    return true;
  const labels = declaredLabels ?? [...(compact ?? "").matchAll(/([A-Za-z_][A-Za-z_0-9]*):/g)]
    .map(match => match[1]!);
  const text = source.lines.slice(lineIndex, lineIndex + 16).join("\n")
    .slice(column + tokenLength - 1, column + tokenLength - 1 + 4096);
  if (!text.startsWith("(")) return true; // trailing closure, no argument list

  let parens = 0, nested = 0, expectArgument = false;
  const supplied: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (text.startsWith("//", i)) {
      i = text.indexOf("\n", i);
      if (i < 0) return true;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return true;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = ch === '"' && text.startsWith('"""', i);
      const mark = triple ? '"""' : ch;
      const end = text.indexOf(mark, i + mark.length);
      if (end < 0) return true;
      // Escaped interpolations and raw Swift strings are not proven by this guard.
      if (text.slice(i, end).includes("\\") || (i > 0 && text[i - 1] === "#")) return true;
      i = end + mark.length - 1;
      if (parens === 1 && nested === 0) expectArgument = false;
      continue;
    }
    if (ch === "(") { parens++; if (parens === 1) expectArgument = true; continue; }
    if (ch === ")") {
      if (--parens === 0) {
        // Supplied explicit labels must occur in order in the callee's signature.
        let next = 0;
        return supplied.every(label => {
          const index = labels.indexOf(label, next);
          if (index < 0) return false;
          next = index + 1;
          return true;
        });
      }
      if (parens < 0) return true;
      continue;
    }
    if (parens === 1 && (ch === "[" || ch === "{")) { nested++; continue; }
    if (parens === 1 && (ch === "]" || ch === "}")) { nested--; if (nested < 0) return true; continue; }
    if (parens !== 1 || nested > 0) continue;
    if (ch === ",") { expectArgument = true; continue; }
    if (!expectArgument || /\s/.test(ch)) continue;
    const label = /^[A-Za-z_][A-Za-z_0-9]*(?=\s*:)/.exec(text.slice(i))?.[0];
    if (label) supplied.push(label);
    expectArgument = false;
  }
  return true; // Unterminated or overly long source is inconclusive, not a mismatch.
}

function verifiedCallRange(
  source: SwiftSource, range: Range, callee: CodeNode,
  callerStartLine: number, callerEndLine: number, sourceLineShift: number,
  onReject?: (reason: EvidenceRejectionReason) => void,
  callerEndCharacter?: number,
  nestedFunctionBodies: readonly Range[] = [],
  declaredCalleeLabels?: readonly string[],
): Range | null {
  const start = range?.start;
  if (!start || !Number.isInteger(start.line) || !Number.isInteger(start.character)
    || start.line < 0 || start.character < 0) {
    onReject?.("invalid_lsp_range");
    return null;
  }
  // SourceKit semantic facts can point to stale lines and multiline calls.
  // Verify only the named opening token at an exact/uniquely corrected site.
  const names = [callee.name];
  if (callee.name === "init") {
    // Swift constructor calls are often `Widget()`, not the literal `init()`.
    const owner = callee.signature?.match(/(?:^|\.)([A-Za-z_][\w]*)\.init\s*\(/)?.[1];
    if (owner) names.push(owner);
  }
  const escaped = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const invocation = new RegExp("\\b(?:" + escaped + ")\\s*(?:\\(|\\{)", "g");
  let columnMismatch = false;
  let nestedMatch = false;
  let calleeLabelMismatch = false;
  const at = (lineIndex: number): Range | null => {
    if (lineIndex < callerStartLine - 1 || lineIndex >= callerEndLine - 1
      || lineIndex >= source.lines.length) return null;
    const line = source.lines[lineIndex];
    if (!line || line.trimStart().startsWith("//")) return null;
    const allMatches = [...line.matchAll(invocation)];
    const matches = allMatches
      .filter((match) => Math.abs((match.index ?? -1000) - start.character) <= 3);
    if (allMatches.length > 0 && matches.length === 0) columnMismatch = true;
    if (matches.length !== 1) return null;
    const column = matches[0]!.index!;
    if (nestedFunctionBodies.some((body) =>
      (lineIndex > body.start.line || (lineIndex === body.start.line && column >= body.start.character))
      && (lineIndex < body.end.line || (lineIndex === body.end.line && column < body.end.character)))) {
      nestedMatch = true;
      return null;
    }
    if (callerEndCharacter !== undefined
      && lineIndex === callerEndLine - 2 && column >= callerEndCharacter) return null;
    if (!matchesSwiftCalleeLabels(source, lineIndex, column, matches[0]![0].length,
      callee.signature, declaredCalleeLabels)) {
      if (!calleeLabelMismatch) onReject?.("callee_label_mismatch");
      calleeLabelMismatch = true;
      return null;
    }
    return { start: { line: lineIndex, character: column },
      end: { line: lineIndex, character: column + matches[0]![0].length } };
  };
  const anchors = [...new Set([start.line + sourceLineShift, start.line])];
  for (const anchor of anchors) {
    const exact = at(anchor);
    if (exact) return exact;
  }
  if (nestedMatch) { onReject?.("nested_local_function"); return null; }
  if (calleeLabelMismatch) return null;
  // Limit drift correction to +/-8 lines. Multiple matches are ambiguous.
  const candidates = new Map<number, Range>();
  for (const anchor of anchors) {
    for (let offset = 1; offset <= 8; offset++) {
      for (const line of [anchor - offset, anchor + offset]) {
        const candidate = at(line);
        if (candidate) candidates.set(line, candidate);
      }
    }
  }
  if (nestedMatch) { onReject?.("nested_local_function"); return null; }
  if (calleeLabelMismatch) return null;
  if (candidates.size === 1) return candidates.values().next().value!;
  if (candidates.size > 1) onReject?.("ambiguous_nearby_site");
  else if (columnMismatch) onReject?.("column_mismatch");
  else if (anchors.every(anchor =>
    anchor < callerStartLine - 9 || anchor >= callerEndLine + 7))
    onReject?.("outside_caller_span");
  else onReject?.("unverified_call_token");
  return null;
}

function semanticIndexFailure(cause: unknown): Error & { code: string } {
  const error = new Error("SourceKit-LSP semantic indexing failed; preserving last-good snapshot", {
    cause,
  }) as Error & { code: string };
  error.code = "code_map_semantic_index_failed";
  return error;
}

function identity(kind: "node" | "relation", value: string): string {
  return "code:" + kind + ":" + createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function localSwiftPath(rootPath: string, uri: string, sourceRootAlias?: string): string | null {
  if (!uri.startsWith("file://")) return null;
  let absolute: string;
  try { absolute = resolve(fileURLToPath(uri)); } catch { return null; }
  // SourceKit can use the physical original URI for callees discovered in its
  // compiler index, even when the queried workspace uses temporary symlinks.
  const root = [rootPath, sourceRootAlias].filter((entry): entry is string => Boolean(entry))
    .map(entry => resolve(entry))
    .find(entry => absolute.startsWith(entry + sep));
  if (!root) return null;
  const local = relative(root, absolute);
  return local && !isAbsolute(local) && !local.split(sep).includes("..") && local.endsWith(".swift")
    ? local.split(sep).join("/") : null;
}

async function nodeForItem(
  rootPath: string, item: HierarchyItem,
  loadSource: (path: string) => Promise<SwiftSource | null>,
  sourceRootAlias?: string,
): Promise<CodeNode | null> {
  const path = localSwiftPath(rootPath, item.uri, sourceRootAlias);
  if (!path || !item.selectionRange?.start) return null;
  const name = functionName(item.name);
  if (!name) return null;
  const source = await loadSource(path);
  if (!source) return null;
  const start = sourcePosition(source, name, item.selectionRange.start);
  // Stale/ambiguous LSP coordinates are not trusted semantic declarations.
  if (!start) return null;
  const location: CodeSourceLocation = {
    path, startLine: start.line + 1, startColumn: start.character + 1,
  };
  // Match existing conservative Swift declaration identities and preserve manual edges.
  const canonicalIdentity = ["syntax-declaration", path, "function", name,
    location.startLine, location.startColumn].join(":");
  return {
    id: identity("node", canonicalIdentity),
    kind: "function",
    name,
    canonicalIdentity,
    language: "swift",
    location,
    signature: item.name,
    provenance: PROVENANCE,
  };
}

function methodPositions(symbols: readonly DocumentSymbol[], source: SwiftSource): {
  positions: {
    name: string; position: Position; currentPosition?: Position;
    signature?: string; ownerPath?: string; ambiguousSignature?: boolean;
  }[];
  missingPositions: number;
} {
  const positions: {
    name: string; position: Position; currentPosition?: Position;
    signature?: string; ownerPath?: string; ambiguousSignature?: boolean;
  }[] = [];
  let missingPositions = 0;
  const currentPositions = new Set<string>();
  const visit = (symbol: DocumentSymbol, owners: readonly string[] = []) => {
    if (symbol.kind === 6 || symbol.kind === 12) {
      const name = functionName(symbol.name);
      const current = name && symbol.selectionRange?.start
        ? sourcePosition(source, name, symbol.selectionRange.start) : null;
      if (current && name) {
        // Query SourceKit at its own documentSymbol coordinates. The current
        // source anchor is for identity/evidence only, not for LSP requests.
        positions.push({
          name, position: symbol.selectionRange.start, currentPosition: current,
          signature: symbol.name, ...(owners.length ? { ownerPath: owners.join(".") } : {}),
        });
        currentPositions.add(`${current.line}:${current.character}`);
      }
      else missingPositions++;
    }
    // Only declarations of enclosing Swift types identify a method owner.
    const isType = [5, 10, 11, 23].includes(symbol.kind);
    const typeName = isType ? symbol.name.match(/^[A-Za-z_][A-Za-z_0-9]*/)?.[0] : undefined;
    const childrenOwners = typeName ? [...owners, typeName] : owners;
    for (const child of symbol.children ?? []) visit(child, childrenOwners);
  };
  for (const symbol of symbols) visit(symbol);
  const signatureCounts = new Map<string, number>();
  for (const method of positions) {
    if (!method.ownerPath || !method.signature) continue;
    const key = method.ownerPath + ":" + method.signature;
    signatureCounts.set(key, (signatureCounts.get(key) ?? 0) + 1);
  }
  for (const method of positions) {
    if (!method.ownerPath || !method.signature) continue;
    method.ambiguousSignature =
      (signatureCounts.get(method.ownerPath + ":" + method.signature) ?? 0) > 1;
  }
  if (missingPositions === 0) {
    // Empty documentSymbol can occur despite a valid compiler context. Probe
    // current lexical functions as well; only SourceKit prepare/outgoing can
    // authorize a semantic edge, never the lexical name alone.
    for (const decl of source.declarations) {
      const position = { line: decl.line - 1, character: decl.column - 1 };
      const key = `${position.line}:${position.character}`;
      if (currentPositions.has(key)) continue;
      // Extra probes are still SourceKit requests, never inferred call edges.
      positions.push({ name: decl.name, position });
      currentPositions.add(key);
    }
    positions.sort((a, b) => a.position.line - b.position.line
      || a.position.character - b.position.character);
  }
  return { positions, missingPositions };
}

function matchesQualifiedOwner(
  item: HierarchyItem,
  method: { signature?: string; ownerPath?: string },
): boolean {
  if (!method.signature || !method.ownerPath) return false;
  const suffix = "." + method.signature;
  if (!item.name.endsWith(suffix)) return false;
  const actualOwner = item.name.slice(0, -suffix.length);
  // SourceKit can qualify with a module name. The declared type chain must
  // still match, not merely the common method name.
  return actualOwner === method.ownerPath || actualOwner.endsWith("." + method.ownerPath);
}

class LspSession {
  readonly #child: ChildProcessWithoutNullStreams;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  readonly #pending = new Map<number, {
    resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout;
  }>();
  #failed: Error | undefined;

  constructor(rootPath: string, executable: string) {
    const throughXcrun = executable.endsWith("/xcrun") || executable === "xcrun";
    this.#child = spawn(executable,
      throughXcrun ? ["sourcekit-lsp", "--default-workspace-type", "buildServer"]
        : ["--default-workspace-type", "buildServer"],
      // xcrun may spawn SourceKit and its compiler/build-server helpers.
      // Own their process group so a timed-out or completed session cannot
      // leave heavyweight descendants running into the next index context.
      { cwd: rootPath, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    this.#child.stdout.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.#child.stderr.resume(); // SourceKit writes substantial diagnostics to stderr.
    this.#child.stdin.on("error", (error: Error) => this.#fail(error));
    this.#child.on("error", (error: Error) => this.#fail(error));
    this.#child.on("exit", (code) => this.#fail(new Error("SourceKit-LSP exited: " + code)));
  }

  #fail(error: Error): void {
    if (this.#failed) return;
    this.#failed = error;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #receive(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (this.#buffer.length > 16 * 1024 * 1024) {
      this.#fail(new Error("SourceKit-LSP frame exceeded 16 MiB")); return;
    }
    for (;;) {
      const boundary = this.#buffer.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      const match = /Content-Length:\s*(\d+)/i.exec(this.#buffer.subarray(0, boundary).toString("utf8"));
      if (!match) { this.#fail(new Error("Malformed SourceKit-LSP frame")); return; }
      const size = Number(match[1]);
      if (!Number.isSafeInteger(size) || size < 0 || size > 16 * 1024 * 1024) {
        this.#fail(new Error("Invalid SourceKit-LSP frame length")); return;
      }
      if (this.#buffer.length < boundary + 4 + size) return;
      const bytes = this.#buffer.subarray(boundary + 4, boundary + 4 + size);
      this.#buffer = this.#buffer.subarray(boundary + 4 + size);
      let reply: RpcReply;
      try { reply = JSON.parse(bytes.toString("utf8")) as RpcReply; }
      catch { this.#fail(new Error("Invalid SourceKit-LSP response")); return; }
      const pending = this.#pending.get(reply.id);
      if (!pending) continue; // Server notifications are not calls or index evidence.
      this.#pending.delete(reply.id);
      clearTimeout(pending.timer);
      if (reply.error) pending.reject(new Error("SourceKit-LSP: " + reply.error.message));
      else pending.resolve(reply.result);
    }
  }

  #send(message: object): void {
    if (this.#failed) throw this.#failed;
    const content = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.#child.stdin.write("Content-Length: " + content.length + "\r\n\r\n");
    this.#child.stdin.write(content);
  }

  request<T>(method: string, params: object, timeoutMs = 20000): Promise<T> {
    if (this.#failed) return Promise.reject(this.#failed);
    return new Promise<T>((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("SourceKit-LSP timed out: " + method));
      }, timeoutMs);
      this.#pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try { this.#send({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: object): void { this.#send({ method, params }); }

  async initialize(rootPath: string): Promise<void> {
    const init = await this.request<{
      capabilities?: { experimental?: Record<string, unknown> };
      serverInfo?: { name?: string };
    } | null>("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(rootPath).href,
      workspaceFolders: [{ uri: pathToFileURL(rootPath).href, name: "QuestBoard Swift" }],
      capabilities: { textDocument: {
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        callHierarchy: {}, publishDiagnostics: {},
      } },
      clientInfo: { name: "questboard-sourcekit", version: "1" },
    }, 30000);
    this.notify("initialized", {});
    if (init?.capabilities?.experimental?.["workspace/triggerReindex"]
      || init?.serverInfo?.name?.toLowerCase().includes("sourcekit")) {
      try {
        // Wait for SourceKit-LSP to ingest newly written Index.noindex/DataStore units
        // and apply build-server updates before querying call hierarchy (especially
        // important for short incremental passes right after an xcodebuild).
        await this.request("workspace/synchronize", { index: true }, 30000);
      } catch {
        // Older SourceKit-LSP versions may not implement workspace/synchronize.
      }
    }
  }

  async close(): Promise<void> {
    this.#fail(new Error("SourceKit-LSP session closed"));
    const child = this.#child;
    const pid = child.pid;
    if (!pid) return;
    const closed = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>(resolve => { child.once("close", () => resolve()); });
    const ownedGroup = process.platform !== "win32";
    try {
      if (ownedGroup) process.kill(-pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      try { child.kill("SIGTERM"); } catch { /* already exited */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([closed, new Promise<void>(resolve => {
      timer = setTimeout(resolve, 250);
    })]);
    clearTimeout(timer);
    // An xcrun wrapper can exit before its children. Reap only our dedicated
    // process group even if the wrapper has already closed.
    if (ownedGroup) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* group already exited */ }
    } else if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

const samePosition = (a: Position, b: Position): boolean =>
  a.line === b.line && a.character === b.character;
const beforePosition = (a: Position, b: Position): boolean =>
  a.line < b.line || (a.line === b.line && a.character < b.character);
function insideRange(position: Position, range: Range): boolean {
  return !beforePosition(position, range.start) && beforePosition(position, range.end);
}
type LocalDefinitionBudget = { remaining: number; remainingMs: number };

/**
 * A deliberately partial fallback for compiler-identified local functions.
 * Lexical tokens only nominate exact LSP requests; a unique definition at an
 * exact current declaration authorizes the edge. Never upgrade the existing
 * call-hierarchy completeness counters on the strength of this fallback.
 */
async function recoverLocalCalls(
  client: LspSession, rootPath: string, uri: string, source: SwiftSource,
  symbols: readonly DocumentSymbol[], failed: ReadonlySet<string>,
  loadSource: (path: string) => Promise<SwiftSource | null>,
  nodes: Map<string, CodeNode>, relations: Map<string, CodeRelation>,
  budget: LocalDefinitionBudget, sourceRootAlias?: string,
): Promise<void> {
  if (!failed.size || budget.remaining <= 0 || budget.remainingMs <= 0) return;
  const parents = new Map<DocumentSymbol, DocumentSymbol | undefined>();
  const visit = (symbol: DocumentSymbol, parent?: DocumentSymbol) => {
    parents.set(symbol, parent);
    for (const child of symbol.children ?? []) visit(child, symbol);
  };
  for (const symbol of symbols) visit(symbol);
  const all = [...parents.keys()];
  const functionKind = (symbol: DocumentSymbol) => [6, 9, 12].includes(symbol.kind);
  const positionKey = (p: Position) => p.line + ":" + p.character;
  const exactNode = async (symbol: DocumentSymbol): Promise<CodeNode | null> => {
    const name = functionName(symbol.name), start = symbol.selectionRange?.start;
    if (!name || !start || !symbol.range || !insideRange(start, symbol.range)) return null;
    const current = sourcePosition(source, name, start);
    if (!current || !samePosition(current, start)) return null;
    return nodeForItem(rootPath, { name: symbol.name, kind: symbol.kind, uri,
      range: symbol.range, selectionRange: symbol.selectionRange }, loadSource, sourceRootAlias);
  };
  // Check source ownership independently of the compiler's hierarchy. A body
  // that cannot be delimited exactly (including conditional brace structures)
  // is deliberately not scanned. Unknown nested declarations also fail closed.
  const scanBody = (owner: DocumentSymbol, filterName?: string): InvocationSite[] => {
    const start = owner.selectionRange?.start, range = owner.range;
    if (!start || !range) return [];
    const scan: BodyScan = { sites: [], declarations: [], ...(filterName ? { filterName } : {}) };
    const end = swiftFunctionBodyEnd(source, start.line + 1, start.character + 1, scan);
    if (!end || !samePosition({ line: end.line - 1, character: end.character + 1 }, range.end))
      return [];
    const descendants = all.filter(s => s !== owner && s.range
      && insideRange(s.range.start, range) && !beforePosition(range.end, s.range.end));
    if (scan.declarations.some(p => !descendants.some(s => functionKind(s)
      && s.selectionRange?.start && samePosition(s.selectionRange.start, p)))) return [];
    return scan.sites.filter(site => !descendants.some(s =>
      (functionKind(s) || [5, 10, 11, 23].includes(s.kind)) && insideRange(site.position, s.range!)));
  };
  const definition = async (site: InvocationSite): Promise<CodeNode | null> => {
    if (budget.remaining <= 0 || budget.remainingMs <= 0) return null;
    budget.remaining--;
    const started = Date.now();
    let answer: DefinitionLocation | DefinitionLink | Array<DefinitionLocation | DefinitionLink> | null;
    try {
      answer = await client.request("textDocument/definition", {
        textDocument: { uri }, position: site.position,
      }, Math.max(1, Math.min(2000, budget.remainingMs)));
    } catch { return null; }
    finally { budget.remainingMs -= Math.max(1, Date.now() - started); }
    const definitions = Array.isArray(answer) ? answer : answer ? [answer] : [];
    if (definitions.length !== 1) return null;
    const target = definitions[0]!;
    if (!target || typeof target !== "object") return null;
    const targetUri = "targetUri" in target ? target.targetUri : target.uri;
    const range = "targetSelectionRange" in target ? target.targetSelectionRange : target.range;
    if (typeof targetUri !== "string" || !range?.start) return null;
    const path = localSwiftPath(rootPath, targetUri, sourceRootAlias);
    if (!path) return null;
    const targetSource = await loadSource(path);
    // No name-based relocation, initializer/closure guessing or SDK symbols.
    if (!targetSource?.declarations.some(d => d.name === site.name
      && d.line === range.start.line + 1 && d.column === range.start.character + 1)) return null;
    return nodeForItem(rootPath, { name: site.name + "()", kind: 12, uri: targetUri,
      range, selectionRange: range }, loadSource, sourceRootAlias);
  };
  const add = (caller: CodeNode, target: CodeNode, site: InvocationSite) => {
    const path = caller.location!.path;
    const location = { path, startLine: site.position.line + 1,
      startColumn: site.position.character + 1, endLine: site.position.line + 1,
      endColumn: site.position.character + site.name.length + 1 };
    const id = identity("relation", caller.id + ":calls:" + target.id);
    const previous = relations.get(id);
    if (previous?.evidence?.some(e => e.location.path === path
      && e.location.startLine === location.startLine && e.location.startColumn === location.startColumn)) return;
    if ((previous?.evidence?.length ?? 0) >= 24) return;
    nodes.set(caller.id, nodes.get(caller.id) ?? caller);
    nodes.set(target.id, nodes.get(target.id) ?? target);
    relations.set(id, { id, from: caller.id, to: target.id, kind: "calls", confidence: 1,
      provenance: PROVENANCE, evidence: [...(previous?.evidence ?? []),
        { location, label: "SourceKit-LSP local definition" }] });
  };
  for (const local of all) {
    if (budget.remaining <= 0 || budget.remainingMs <= 0) break;
    const start = local.selectionRange?.start, parent = parents.get(local);
    if (local.kind !== 12 || !start || !failed.has(positionKey(start))
      || !parent || !functionKind(parent)) continue;
    const caller = await exactNode(local);
    const enclosing = await exactNode(parent);
    if (!caller || !enclosing || !local.range || !parent.range
      || !insideRange(local.range.start, parent.range)
      || beforePosition(parent.range.end, local.range.end)) continue;
    // Recover direct calls to this exact local declaration from its immediate
    // enclosing function, then only exact calls inside the local body itself.
    for (const site of scanBody(parent, caller.name).slice(0, 8)) {
      const target = await definition(site);
      if (target?.id === caller.id) add(enclosing, caller, site);
    }
    for (const site of scanBody(local).slice(0, 16)) {
      const target = await definition(site);
      if (target) add(caller, target, site);
    }
  }
}

export interface SourceKitLspProviderOptions {
  executable?: string;
  inventory?: CodeFileInventory;
  maxFiles?: number;
  /** Trusted daemon settings, scoped to an exact project ID and canonical root. */
  supplementalFileLimits?: ReadonlyMap<string, { rootPath: string; maxFiles: number }>;
  maxFunctions?: number;
  maxFileBytes?: number;
  localDefinitionMaxRequests?: number;
  localDefinitionTimeoutMs?: number;
  /** Additional Xcode build contexts, isolated from the source repository. */
  supplementalBuilds?: readonly {
    sourcePrefixes: readonly string[];
    /** An existing .xcactivitylog file or a directory containing such logs. */
    logsPath: string;
    /** Absolute compiler index store for logs archived outside DerivedData/Logs/Build. */
    indexStorePath?: string;
  }[];
  /** Trusted host executable, never a command read from the indexed repository. */
  buildServerExecutable?: string;
  /** Only used for verified source symlinks in an isolated build context. */
  sourceRootAlias?: string;
  /** Internal flag for incremental passes that touch only unbuilt Swift files. */
  allowZeroOwners?: boolean;
  onFileResult?: (result: {
    path: string; indexed: boolean; reason?: string;
    discoveredFunctions?: number; preparedFunctions?: number; resolvedFunctions?: number;
  }) => void;
}

export class SourceKitLspProvider implements CodeIntelligenceProvider {
  readonly providerId = PROVIDER_ID;
  readonly languages = ["swift"] as const;
  readonly fidelity = "semantic-call" as const;
  readonly capabilities = { incrementalIndexing: false, impactAnalysis: false, callTrace: true };
  readonly #options: SourceKitLspProviderOptions;

  constructor(options: SourceKitLspProviderOptions = {}) { this.#options = options; }

  async #indexWithSupplementalBuilds(request: CodeIndexRequest, budget: LocalDefinitionBudget): Promise<CodeGraphSnapshot> {
    const root = await realpath(resolve(request.rootPath));
    const files = scopedCodeMapFiles(await (this.#options.inventory ?? new FileSystemCodeFileInventory())
      .listFiles(root), request).filter(file =>
        file.path.endsWith(".swift") && (!request.baselinePaths || request.baselinePaths.has(file.path)))
      .sort((a, b) => a.path.localeCompare(b.path));
    const contexts = this.#options.supplementalBuilds ?? [];
    const groups = contexts.map(() => [] as typeof files);
    const primary: typeof files = [];
    for (const context of contexts) {
      if (!context.sourcePrefixes.length || context.sourcePrefixes.some(prefix =>
        !prefix.endsWith("/") || prefix.startsWith("/") || prefix.includes("\\")
        || prefix.split("/").includes(".."))) {
        throw semanticIndexFailure(new Error("Invalid supplemental Swift source prefix"));
      }
    }
    for (const file of files) {
      const matching = contexts.flatMap((context, i) =>
        context.sourcePrefixes.some(prefix => file.path.startsWith(prefix)) ? [i] : []);
      if (matching.length > 1) throw semanticIndexFailure(new Error(
        "Overlapping supplemental Swift build contexts for " + file.path));
      if (matching.length) groups[matching[0]!]!.push(file);
      else primary.push(file);
    }
    const projectLimit = this.#options.supplementalFileLimits?.get(request.projectId);
    const maxFiles = (projectLimit?.rootPath === root ? projectLimit.maxFiles : this.#options.maxFiles) ?? DEFAULT_SOURCEKIT_MAX_FILES;
    if (files.length > maxFiles)
      throw semanticIndexFailure(new Error("Supplemental Swift contexts exceed the file budget"));
    const childOptions: SourceKitLspProviderOptions = { ...this.#options, maxFiles };
    delete childOptions.supplementalBuilds;
    delete childOptions.supplementalFileLimits;
    const graphs: CodeGraphSnapshot[] = [];
    if (primary.length) {
      graphs.push(await new SourceKitLspProvider({
        ...childOptions, inventory: { listFiles: async () => primary },
      }).#indexProject(request, budget));
    }
    for (let i = 0; i < contexts.length; i++) {
      const assigned = groups[i]!;
      if (!assigned.length) continue;
      const workspace = await mkdtemp(join(tmpdir(), "questboard-swift-context-"));
      try {
        // The Xcode build server is scheme-scoped. Never replace the primary
        // project's buildServer.json or compiler-index cache.
        const context = contexts[i]!;
        const logRoot = await realpath(resolve(root, context.logsPath));
        const logDirectory = (await stat(logRoot)).isDirectory();
        const buildLogs = logDirectory ? logRoot : dirname(logRoot);
        // Resolve legacy symlinks before choosing the scheme's own index.
        const conventionalStore = basename(buildLogs) === "Build"
          && basename(dirname(buildLogs)) === "Logs"
          ? join(dirname(dirname(buildLogs)), "Index.noindex", "DataStore") : undefined;
        const configuredStore = context.indexStorePath ?? conventionalStore;
        if (!configuredStore || !isAbsolute(configuredStore))
          throw new Error("Supplemental Swift context requires its own absolute Xcode index store (indexStorePath for archived logs)");
        const indexStorePath = await realpath(configuredStore);
        if (!(await stat(indexStorePath)).isDirectory())
          throw new Error("Supplemental Swift index store is not a directory");
        await writeFile(join(workspace, "buildServer.json"), JSON.stringify({
          name: "xcode build server", version: "1.3.0", bspVersion: "2.2.0",
          languages: ["swift"], argv: [this.#options.buildServerExecutable ?? "xcode-build-server"],
          kind: "manual", indexStorePath,
        }));
        const allTopLevel = new Set(files.map(file => file.path.split("/")[0]!));
        for (const part of allTopLevel) {
          if (!part || part === "." || part === "..") throw new Error("Invalid Swift source path");
          await symlink(join(root, part), join(workspace, part));
        }
        // Parsing is read-only with respect to the source project. A disposable
        // compiler database is generated inside the isolated LSP workspace.
        const logFiles = logDirectory
          ? (await readdir(logRoot)).filter(name => name.endsWith(".xcactivitylog"))
            .map(name => join(logRoot, name))
          : [logRoot];
        const byNewest = await Promise.all(logFiles.map(async path => ({
          path, time: (await stat(path)).mtimeMs,
        })));
        byNewest.sort((a, b) => b.time - a.time);
        let found = false;
        for (const { path } of byNewest.slice(0, 8)) {
          try {
            await promisify(execFile)(this.#options.buildServerExecutable ?? "xcode-build-server",
              ["parse", "-l", path, "-o", join(workspace, ".compile")],
              { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
            const entries = JSON.parse(await readFile(join(workspace, ".compile"), "utf8")) as unknown;
            if (Array.isArray(entries) && entries.length > 0) { found = true; break; }
          } catch { /* Try an earlier completed Xcode build log. */ }
        }
        if (!found) throw new Error("No usable supplemental Swift compiler commands");
        for (const file of assigned) {
          const original = await realpath(join(root, file.path));
          const alias = await realpath(join(workspace, file.path));
          if (original !== alias) throw new Error("Supplemental Swift source is not an exact alias");
        }
        const used = graphs.reduce((sum, graph) =>
          sum + (graph.coverage?.languages.find(l => l.language === "swift")
            ?.semanticFunctionDiagnostics?.attemptedCount ?? 0), 0);
        const remaining = (this.#options.maxFunctions ?? DEFAULT_SOURCEKIT_MAX_FUNCTIONS) - used;
        if (remaining <= 0) throw new Error("Supplemental Swift contexts exceed the function budget");
        graphs.push(await new SourceKitLspProvider({
          ...childOptions, maxFunctions: remaining,
          sourceRootAlias: root,
          inventory: { listFiles: async () => assigned },
        }).#indexProject({ ...request, rootPath: workspace }, budget));
      } catch (error) {
        throw semanticIndexFailure(error);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
    const nodes = new Map<string, CodeNode>();
    const relations = new Map<string, CodeRelation>();
    for (const graph of graphs) {
      for (const node of graph.nodes) nodes.set(node.id, nodes.get(node.id) ?? node);
      for (const relation of graph.relations) {
        const prior = relations.get(relation.id);
        if (!prior) { relations.set(relation.id, relation); continue; }
        relations.set(relation.id, {
          ...prior,
          evidence: [...new Map([...(prior.evidence ?? []), ...(relation.evidence ?? [])]
            .map(evidence => [JSON.stringify(evidence.location), evidence])).values()].slice(0, 24),
        });
      }
    }
    const swift = graphs.map(graph => graph.coverage?.languages.find(l => l.language === "swift"));
    const count = (key: "attemptedCount" | "preparedCount" | "resolvedCount"
      | "partiallyIndexedFileCount" | "missingDeclarationPositionCount"
      | "rejectedEvidenceRangeCount" | "deduplicatedEvidenceRangeCount") =>
      swift.reduce((sum, lang) => sum + (lang?.semanticFunctionDiagnostics?.[key] ?? 0), 0);
    const reasons = new Map<string, number>();
    const failures = new Map<string, number>();
    const gaps = new Map<string, number>();
    const unindexedFileReasons: Record<string, string> = {};
    for (const lang of swift) {
      for (const item of lang?.semanticFunctionDiagnostics?.rejectedEvidenceReasons ?? [])
        reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + item.rangeCount);
      for (const item of lang?.semanticFunctionDiagnostics?.failureReasons ?? [])
        failures.set(item.reason, (failures.get(item.reason) ?? 0) + item.functionCount);
      for (const item of lang?.semanticFileGapReasons ?? [])
        gaps.set(item.reason, (gaps.get(item.reason) ?? 0) + item.fileCount);
      Object.assign(unindexedFileReasons, lang?.semanticUnindexedFileReasons ?? {});
    }
    const indexed = swift.reduce((sum, lang) => sum + (lang?.semanticIndexedFileCount ?? 0), 0);
    const degraded = indexed < files.length;
    return {
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION, projectId: request.projectId,
      rootPath: request.rootPath, indexedAt: new Date().toISOString(),
      nodes: [...nodes.values()], relations: [...relations.values()],
      coverage: {
        degraded,
        providers: [{
          providerId: PROVIDER_ID, status: "fresh", fidelity: "semantic-call",
          languages: ["swift"], nodeCount: nodes.size, relationCount: relations.size,
        }],
        languages: [{
          language: "swift", fileCount: files.length,
          semanticEligibleFileCount: files.length, semanticIndexedFileCount: indexed,
          semanticFunctionDiagnostics: {
            attemptedCount: count("attemptedCount"), preparedCount: count("preparedCount"),
            resolvedCount: count("resolvedCount"),
            partiallyIndexedFileCount: count("partiallyIndexedFileCount"),
            missingDeclarationPositionCount: count("missingDeclarationPositionCount"),
            rejectedEvidenceRangeCount: count("rejectedEvidenceRangeCount"),
            deduplicatedEvidenceRangeCount: count("deduplicatedEvidenceRangeCount"),
            rejectedEvidenceReasons: [...reasons].sort(([a], [b]) => a.localeCompare(b))
              .map(([reason, rangeCount]) => ({ reason, rangeCount })),
            failureReasons: [...failures].sort(([a], [b]) => a.localeCompare(b))
              .map(([reason, functionCount]) => ({ reason, functionCount })),
            failureExamples: swift.flatMap(lang =>
              lang?.semanticFunctionDiagnostics?.failureExamples ?? []).slice(0, 16),
          },
          ...(gaps.size ? { semanticFileGapReasons: [...gaps]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([reason, fileCount]) => ({ reason, fileCount })) } : {}),
          semanticUnindexedFileReasons: unindexedFileReasons,
          fidelity: "semantic-call", providerIds: [PROVIDER_ID], degraded,
        }],
      },
    };
  }

  async indexIncremental(
    request: CodeIndexRequest,
    baseline: CodeGraphSnapshot,
    changes: readonly import("../../application/code-intelligence.js").CodeFileChange[],
  ): Promise<CodeGraphSnapshot | null> {
    const swiftChanges = changes.filter((change) => change.path.endsWith(".swift"));
    if (swiftChanges.length === 0) return baseline;
    const prevSwift = baseline.coverage?.languages.find((lang) => lang.language === "swift");
    if (!prevSwift || prevSwift.semanticUnindexedFileReasons === undefined) return null;
    if (prevSwift.semanticFileGapReasons?.some((gap) => gap.reason === "file_limit" || gap.reason === "function_limit")) {
      return null;
    }

    const root = await realpath(resolve(request.rootPath));
    const allSwiftFiles = scopedCodeMapFiles(
      await (this.#options.inventory ?? new FileSystemCodeFileInventory()).listFiles(root),
      request,
    ).filter((file) => file.path.endsWith(".swift") && (!request.baselinePaths || request.baselinePaths.has(file.path)))
      .sort((a, b) => a.path.localeCompare(b.path));
    const projectLimit = this.#options.supplementalFileLimits?.get(request.projectId);
    const effectiveMaxFiles = (this.#options.supplementalBuilds?.length && projectLimit?.rootPath === root
      ? projectLimit.maxFiles : this.#options.maxFiles) ?? DEFAULT_SOURCEKIT_MAX_FILES;
    if (allSwiftFiles.length > effectiveMaxFiles) return null;

    const allSwiftSet = new Set(allSwiftFiles.map((file) => file.path));
    const deletedPaths = new Set(swiftChanges.filter((c) => c.kind === "deleted").map((c) => c.path));
    const modifiedPaths = new Set(swiftChanges.filter((c) => c.kind === "modified").map((c) => c.path));
    const addedPaths = new Set(swiftChanges.filter((c) => c.kind === "added").map((c) => c.path));
    const changedTargets = new Set([...deletedPaths, ...modifiedPaths]);

    // 1-hop reverse caller expansion: any file calling a modified/deleted Swift
    // file must be re-queried so stale or dangling call edges are updated accurately.
    const nodePath = new Map<string, string>();
    for (const node of baseline.nodes) {
      if (node.location?.path) nodePath.set(node.id, node.location.path);
    }
    const reparsePaths = new Set<string>(
      [...addedPaths, ...modifiedPaths].filter((p) => allSwiftSet.has(p)),
    );
    for (const relation of baseline.relations) {
      if (relation.kind !== "calls") continue;
      const toPath = nodePath.get(relation.to);
      if (!toPath || !changedTargets.has(toPath)) continue;
      const fromPath = nodePath.get(relation.from);
      if (fromPath && allSwiftSet.has(fromPath)) reparsePaths.add(fromPath);
    }

    if (reparsePaths.size > 50 || (allSwiftFiles.length > 10 && reparsePaths.size * 2 >= allSwiftFiles.length)) {
      return null;
    }

    const reparseFiles = allSwiftFiles.filter((file) => reparsePaths.has(file.path));
    const prevUnindexed = prevSwift.semanticUnindexedFileReasons;
    const expectsIndexedOwner = [...reparsePaths].some((p) => !addedPaths.has(p) && prevUnindexed[p] === undefined);

    let deltaGraph: CodeGraphSnapshot | undefined;
    if (reparseFiles.length > 0) {
      deltaGraph = await new SourceKitLspProvider({
        ...this.#options,
        allowZeroOwners: true,
        inventory: { listFiles: async () => reparseFiles },
      }).indexProject(request);
      const deltaDiag = deltaGraph.coverage?.languages.find((lang) => lang.language === "swift")?.semanticFunctionDiagnostics;
      const deltaPrepared = deltaDiag?.preparedCount ?? 0;
      const deltaAttempted = deltaDiag?.attemptedCount ?? 0;
      if (expectsIndexedOwner && deltaPrepared === 0 && deltaAttempted > 0) {
        // Distinguish a genuinely broken Xcode build index from locally edited /
        // not-yet-rebuilt files by probing one unchanged previously-indexed file.
        const indexedBaselinePaths = new Set(
          baseline.nodes
            .filter((node) => (node.kind === "function" || node.kind === "method") && node.location?.path)
            .map((node) => node.location!.path),
        );
        const anchorFile = allSwiftFiles.find((file) =>
          !reparsePaths.has(file.path)
          && !deletedPaths.has(file.path)
          && prevUnindexed[file.path] === undefined
          && indexedBaselinePaths.has(file.path));
        if (anchorFile) {
          await new SourceKitLspProvider({
            ...this.#options,
            allowZeroOwners: false,
            inventory: { listFiles: async () => [anchorFile] },
          }).indexProject(request);
        } else {
          throw semanticIndexFailure(
            new Error("SourceKit-LSP returned no call hierarchy owners; verify Xcode build index"),
          );
        }
      }
    }

    const dropPaths = new Set([...deletedPaths, ...reparsePaths]);
    const mergedNodes = new Map<string, CodeNode>();
    for (const node of baseline.nodes) {
      const path = node.location?.path;
      if (path && dropPaths.has(path)) continue;
      mergedNodes.set(node.id, node);
    }
    for (const node of deltaGraph?.nodes ?? []) {
      mergedNodes.set(node.id, node);
    }

    const mergedRelations = new Map<string, CodeRelation>();
    for (const relation of baseline.relations) {
      const fromPath = nodePath.get(relation.from);
      if (fromPath && dropPaths.has(fromPath)) continue;
      if (!mergedNodes.has(relation.from) || !mergedNodes.has(relation.to)) continue;
      mergedRelations.set(relation.id, relation);
    }
    for (const relation of deltaGraph?.relations ?? []) {
      if (!mergedNodes.has(relation.from) || !mergedNodes.has(relation.to)) continue;
      mergedRelations.set(relation.id, relation);
    }

    const mergedUnindexed: Record<string, string> = {};
    for (const [path, reason] of Object.entries(prevUnindexed)) {
      if (!dropPaths.has(path) && allSwiftSet.has(path)) mergedUnindexed[path] = reason;
    }
    const deltaSwift = deltaGraph?.coverage?.languages.find((lang) => lang.language === "swift");
    for (const [path, reason] of Object.entries(deltaSwift?.semanticUnindexedFileReasons ?? {})) {
      if (allSwiftSet.has(path)) mergedUnindexed[path] = reason;
    }
    const gapCounts = new Map<string, number>();
    for (const reason of Object.values(mergedUnindexed)) {
      gapCounts.set(reason, (gapCounts.get(reason) ?? 0) + 1);
    }
    const indexedFiles = Math.max(0, allSwiftFiles.length - Object.keys(mergedUnindexed).length);
    const degraded = indexedFiles < allSwiftFiles.length;
    const merged: CodeGraphSnapshot = {
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      projectId: request.projectId,
      rootPath: request.rootPath,
      indexedAt: new Date().toISOString(),
      nodes: [...mergedNodes.values()],
      relations: [...mergedRelations.values()],
      coverage: {
        degraded,
        providers: [{
          providerId: PROVIDER_ID, status: "fresh", fidelity: "semantic-call",
          languages: ["swift"], nodeCount: mergedNodes.size, relationCount: mergedRelations.size,
        }],
        languages: [{
          language: "swift",
          fileCount: allSwiftFiles.length,
          semanticEligibleFileCount: allSwiftFiles.length,
          semanticIndexedFileCount: indexedFiles,
          ...(deltaSwift?.semanticFunctionDiagnostics
            ? { semanticFunctionDiagnostics: deltaSwift.semanticFunctionDiagnostics }
            : prevSwift.semanticFunctionDiagnostics
              ? { semanticFunctionDiagnostics: prevSwift.semanticFunctionDiagnostics } : {}),
          ...(gapCounts.size ? { semanticFileGapReasons: [...gapCounts]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([reason, fileCount]) => ({ reason, fileCount })) } : {}),
          semanticUnindexedFileReasons: mergedUnindexed,
          fidelity: "semantic-call",
          providerIds: [PROVIDER_ID],
          degraded,
        }],
      },
    };
    return merged;
  }

  async indexProject(request: CodeIndexRequest): Promise<CodeGraphSnapshot> {
    // Shared across all supplemental workspaces, not multiplied by their count.
    return this.#indexProject(request, {
      remaining: this.#options.localDefinitionMaxRequests ?? DEFAULT_SOURCEKIT_LOCAL_DEF_MAX_REQUESTS,
      remainingMs: this.#options.localDefinitionTimeoutMs ?? DEFAULT_SOURCEKIT_LOCAL_DEF_TIMEOUT_MS,
    });
  }

  async #indexProject(request: CodeIndexRequest, budget: LocalDefinitionBudget): Promise<CodeGraphSnapshot> {
    if (this.#options.supplementalBuilds?.length)
      return this.#indexWithSupplementalBuilds(request, budget);
    let rootPath = resolve(request.rootPath);
    const swiftFiles = scopedCodeMapFiles(await (this.#options.inventory ?? new FileSystemCodeFileInventory())
      .listFiles(rootPath), request).filter((entry) =>
        entry.path.endsWith(".swift") && (!request.baselinePaths || request.baselinePaths.has(entry.path)))
      .sort((a, b) => a.path.localeCompare(b.path));
    const nodes = new Map<string, CodeNode>();
    const relations = new Map<string, CodeRelation>();
    let indexedFiles = 0;
    let visitedFunctions = 0;
    let preparedFunctions = 0;
    let resolvedFunctions = 0;
    let partiallyIndexedFiles = 0;
    let missingDeclarationPositions = 0;
    let rejectedEvidenceRanges = 0;
    let deduplicatedEvidenceRanges = 0;
    const rejectedEvidenceReasons = new Map<EvidenceRejectionReason, number>();
    const functionFailures = new Map<string, number>();
    const failureExamples: { path: string; symbol: string; lspLine: number; reason: string }[] = [];
    const recordFunctionFailure = (path: string, symbol: string, lspLine: number, reason: string) => {
      functionFailures.set(reason, (functionFailures.get(reason) ?? 0) + 1);
      if (failureExamples.length < 16
        && failureExamples.filter((example) => example.reason === reason).length < 4)
        failureExamples.push({ path, symbol, lspLine, reason });
    };
    const maxFiles = this.#options.maxFiles ?? DEFAULT_SOURCEKIT_MAX_FILES;
    const maxFunctions = this.#options.maxFunctions ?? DEFAULT_SOURCEKIT_MAX_FUNCTIONS;
    const maxFileBytes = this.#options.maxFileBytes ?? DEFAULT_MAX_SWIFT_FILE_BYTES;
    const sourceCache = new Map<string, Promise<SwiftSource | null>>();
    const reported = new Set<string>();
    const gapCounts = new Map<string, number>();
    const unindexedFileReasons: Record<string, string> = {};
    const boundedReasons = new Set([
      "invalid_project_path", "file_size_or_content_limit", "file_read_unavailable",
      "document_symbols_unavailable", "document_symbol_positions_unavailable", "function_limit",
      "call_hierarchy_unavailable", "outgoing_calls_unavailable", "source_evidence_mismatch", "file_limit",
    ]);
    const observe = (result: Parameters<NonNullable<SourceKitLspProviderOptions["onFileResult"]>>[0]) => {
      reported.add(result.path);
      if (!result.indexed) {
        const reason = result.reason && boundedReasons.has(result.reason) ? result.reason : "sourcekit_error";
        gapCounts.set(reason, (gapCounts.get(reason) ?? 0) + 1);
        unindexedFileReasons[result.path] = reason;
      }
      this.#options.onFileResult?.(result);
    };

    if (swiftFiles.length) {
      // SourceKit and child-process cwd may return the physical workspace path
      // even when the registered root uses a macOS /var or symlink alias.
      try { rootPath = await realpath(rootPath); }
      catch (error) { throw semanticIndexFailure(error); }
      const loadSource = (path: string): Promise<SwiftSource | null> => {
        const cached = sourceCache.get(path);
        if (cached) return cached;
        const abs = resolve(rootPath, path);
        if (!abs.startsWith(rootPath + sep)) return Promise.resolve(null);
        const value = readFile(abs, "utf8")
          .then((text) => text.includes("\0") ? null : swiftSource(text))
          .catch(() => null);
        sourceCache.set(path, value);
        return value;
      };
      if (!existsSync(join(rootPath, "buildServer.json"))) {
        throw semanticIndexFailure(
          new Error("Swift semantic indexing requires a project-local Xcode BSP buildServer.json"),
        );
      }
      const executable = this.#options.executable ?? "/usr/bin/xcrun";
      let client = new LspSession(rootPath, executable);
      let consecutiveTimeouts = 0;
      try {
        await client.initialize(rootPath);
        for (const file of swiftFiles.slice(0, maxFiles)) {
          if (visitedFunctions >= maxFunctions) break;
          const abs = resolve(rootPath, file.path);
          if (!abs.startsWith(rootPath + sep)) {
            observe({ path: file.path, indexed: false, reason: "invalid_project_path" });
            continue;
          }
          let source: string;
          try {
            source = await readFile(abs, "utf8");
            if (Buffer.byteLength(source) > maxFileBytes || source.includes("\0")) {
              observe({ path: file.path, indexed: false, reason: "file_size_or_content_limit" });
              continue;
            }
          } catch {
            observe({ path: file.path, indexed: false, reason: "file_read_unavailable" });
            continue;
          }
          const currentSource = swiftSource(source);
          sourceCache.set(file.path, Promise.resolve(currentSource));
          const uri = pathToFileURL(abs).href;
          try {
          client.notify("textDocument/didOpen", {
            textDocument: { uri, languageId: "swift", version: 1, text: source },
          });
          const symbols = await client.request<DocumentSymbol[] | null>(
            "textDocument/documentSymbol", { textDocument: { uri } }, 15000);
          const { positions, missingPositions } = methodPositions(symbols ?? [], currentSource);
          missingDeclarationPositions += missingPositions;
          // With no document symbols, avoid probing an unlimited unrelated
          // tool/source file. A truncated probe remains an explicit file gap.
          const emptySymbolProbeCap = symbols?.length ? maxFunctions : 16;
          const count = Math.min(positions.length, maxFunctions - visitedFunctions, emptySymbolProbeCap);
          let filePrepared = 0;
          let fileResolved = 0;
          let rejectedEvidence = 0;
          const methods = positions.slice(0, count);
          const emptyLocalPositions = new Set<string>();
          const deferredEmpty: typeof methods = [];
          const runMethod = async (method: (typeof methods)[number], isFirstPass: boolean): Promise<void> => {
            const { name: queriedName, position } = method;
            if (isFirstPass) visitedFunctions++;
            let functionFailure: string | null = "prepare_empty";
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const timeoutMs = attempt === 0 ? 8000 : 30000;
                const prepared = await client.request<HierarchyItem[] | null>(
                  "textDocument/prepareCallHierarchy", { textDocument: { uri }, position }, timeoutMs);
                if (!prepared?.length) break;
                functionFailure = "owner_rejected";
                let ownerFound = false;
                let outgoingResolved = true;
                for (const item of prepared) {
                  const exactOwner = matchesQualifiedOwner(item, method);
                  const qualifiedButDifferentOwner = method.ownerPath
                    && item.name.slice(0, item.name.indexOf("(")).includes(".")
                    && !exactOwner;
                  if (qualifiedButDifferentOwner) continue;
                  // A stale SourceKit selection can overlap another same-named
                  // method. Bind it to the *current documentSymbol query* only when
                  // the full declared owner and signature both agree.
                  const correctedItem = exactOwner && method.currentPosition && !method.ambiguousSignature
                    ? { ...item, selectionRange: { ...item.selectionRange, start: method.currentPosition } }
                    : item;
                  const caller = await nodeForItem(rootPath, correctedItem, loadSource, this.#options.sourceRootAlias);
                  const lspSelection = item.selectionRange.start;
                  const sameLspPosition = lspSelection.line === position.line
                    && lspSelection.character === position.character;
                  const sameCurrentPosition = caller?.location?.startLine === position.line + 1
                    && caller.location.startColumn === position.character + 1;
                  if (!caller || caller.name !== queriedName || caller.location?.path !== file.path
                    || (!sameLspPosition && !sameCurrentPosition)) continue;
                  ownerFound = true;
                  nodes.set(caller.id, caller);
                  const outgoing = await client.request<OutgoingCall[] | null>(
                    "callHierarchy/outgoingCalls", { item }, timeoutMs);
                  if (!Array.isArray(outgoing)) outgoingResolved = false;
                  const callerSource = await loadSource(caller.location!.path);
                  if (!callerSource) continue;
                  const callerStartLine = caller.location!.startLine!;
                  const fallbackEndLine = callerSource.declarations.find((decl) =>
                    decl.line > callerStartLine && decl.column <= caller.location!.startColumn!)?.line
                    ?? callerSource.lines.length + 1;
                  const bodyEnd = swiftFunctionBodyEnd(callerSource, callerStartLine,
                    caller.location!.startColumn!);
                  const callerEndLine = bodyEnd ? bodyEnd.line + 1 : fallbackEndLine;
                  // SourceKit can include calls lexically owned by a nested local
                  // function in the enclosing function's outgoingCall ranges.
                  const nestedFunctionBodies: Range[] = bodyEnd
                    ? callerSource.declarations.flatMap((decl) => {
                      if (decl.line <= callerStartLine || decl.line >= bodyEnd.line) return [];
                      const end = swiftFunctionBodyEnd(callerSource, decl.line, decl.column);
                      if (!end || end.line > bodyEnd.line) return [];
                      return [{ start: { line: decl.line - 1, character: decl.column - 1 },
                        end: { line: end.line - 1, character: end.character } }];
                    }) : [];
                  const sourceLineShift = callerStartLine - 1 - lspSelection.line;
                  const addRelation = (target: CodeNode, evidence: NonNullable<CodeRelation["evidence"]>) => {
                    if (!evidence.length) return;
                    nodes.set(target.id, target);
                    const key = caller.id + ":calls:" + target.id;
                    const id = identity("relation", key);
                    const existing = relations.get(id);
                    const merged = [...new Map([...(existing?.evidence ?? []), ...evidence]
                      .map(entry => [JSON.stringify(entry.location), entry])).values()];
                    relations.set(id, {
                      id, from: caller.id, to: target.id, kind: "calls", confidence: 1,
                      evidence: merged.slice(0, 24), provenance: PROVENANCE,
                    });
                  };
                  for (const call of outgoing ?? []) {
                    const callee = await nodeForItem(rootPath, call.to, loadSource, this.#options.sourceRootAlias);
                    if (!callee || !call.fromRanges?.length) continue;
                    const declaredCalleeLabels = currentSwiftCalleeLabels(
                      await loadSource(callee.location!.path), callee);
                    const suppliedRanges = call.fromRanges.slice(0, 24);
                    const matchedPositions = new Set<string>();
                    const mismatchedLabels: Range[] = [];
                    const evidence = suppliedRanges
                      .map((range) => {
                        const verified = verifiedCallRange(callerSource, range, callee,
                          callerStartLine, callerEndLine, sourceLineShift, (reason) => {
                            rejectedEvidence++;
                            rejectedEvidenceReasons.set(reason, (rejectedEvidenceReasons.get(reason) ?? 0) + 1);
                            if (reason === "callee_label_mismatch") mismatchedLabels.push(range);
                          }, bodyEnd?.character, nestedFunctionBodies, declaredCalleeLabels);
                        if (!verified) return null;
                        const key = verified.start.line + ":" + verified.start.character;
                        if (matchedPositions.has(key)) {
                          deduplicatedEvidenceRanges++;
                          return null;
                        }
                        matchedPositions.add(key);
                        return verified;
                      })
                      .filter((range): range is Range => range !== null)
                      .map((range) => ({
                        location: {
                          path: caller.location!.path,
                          startLine: range.start.line + 1,
                          startColumn: range.start.character + 1,
                          endLine: range.end.line + 1,
                          endColumn: range.end.character + 1,
                        },
                        label: "SourceKit-LSP outgoingCall",
                      }));
                    addRelation(callee, evidence);
                    // A stale callHierarchy target can have the correct call site
                    // but the wrong overload/owner. Ask SourceKit for the current
                    // definition only for demonstrably mismatched call labels.
                    for (const rejectedRange of mismatchedLabels.slice(0, 2)) {
                      const { signature: _staleSignature, ...unlabeledCallee } = callee;
                      const site = verifiedCallRange(callerSource, rejectedRange,
                        unlabeledCallee, callerStartLine, callerEndLine,
                        sourceLineShift, undefined, bodyEnd?.character, nestedFunctionBodies);
                      if (!site) continue;
                      let answer: DefinitionLocation | DefinitionLink
                        | Array<DefinitionLocation | DefinitionLink> | null;
                      try {
                        answer = await client.request("textDocument/definition", {
                          textDocument: { uri },
                          position: { line: site.start.line, character: site.start.character + 1 },
                        }, 5000);
                      } catch { continue; } // Failed semantic lookup cannot create a fact.
                      const definitions = Array.isArray(answer) ? answer : answer ? [answer] : [];
                      if (definitions.length !== 1) continue;
                      const definition = definitions[0]!;
                      const targetUri = "targetUri" in definition ? definition.targetUri : definition.uri;
                      const targetRange = "targetSelectionRange" in definition
                        ? definition.targetSelectionRange : definition.range;
                      if (!targetRange?.start) continue;
                      const target = await nodeForItem(rootPath, {
                        ...call.to, name: callee.name + "()", uri: targetUri,
                        selectionRange: targetRange,
                      }, loadSource, this.#options.sourceRootAlias);
                      if (!target || target.location!.startLine !== targetRange.start.line + 1) continue;
                      const labels = currentSwiftCalleeLabels(
                        await loadSource(target.location!.path), target);
                      if (!labels) continue;
                      const confirmed = verifiedCallRange(callerSource, rejectedRange,
                        target, callerStartLine, callerEndLine, sourceLineShift, undefined,
                        bodyEnd?.character, nestedFunctionBodies, labels);
                      if (!confirmed || confirmed.start.line !== site.start.line
                        || confirmed.start.character !== site.start.character) continue;
                      addRelation(target, [{
                        location: {
                          path: caller.location!.path,
                          startLine: confirmed.start.line + 1, startColumn: confirmed.start.character + 1,
                          endLine: confirmed.end.line + 1, endColumn: confirmed.end.character + 1,
                        },
                        label: "SourceKit-LSP definition",
                      }]);
                    }
                  }
                }
                if (ownerFound) {
                  preparedFunctions++;
                  filePrepared++;
                  functionFailure = outgoingResolved ? null : "outgoing_unavailable";
                  if (outgoingResolved) {
                    fileResolved++;
                    resolvedFunctions++;
                  }
                }
                break;
              } catch (error) {
                if (!(error instanceof Error) || !error.message.includes("timed out:")) throw error;
                await client.close();
                client = new LspSession(rootPath, executable);
                await client.initialize(rootPath);
                client.notify("textDocument/didOpen", {
                  textDocument: { uri, languageId: "swift", version: 1, text: source },
                });
                if (attempt === 1) {
                  recordFunctionFailure(file.path, queriedName, position.line + 1, "request_timeout");
                  throw error;
                }
              }
            }
            // A later same-file query can make SourceKit's initially empty owner available.
            // Revisit original empty replies once only if at least one sibling owner in
            // this file was prepared; files completely absent from the build index skip
            // a redundant second pass.
            if (functionFailure === "prepare_empty" && isFirstPass && count > 1) deferredEmpty.push(method);
            else if (functionFailure) {
              recordFunctionFailure(file.path, queriedName, position.line + 1, functionFailure);
              if (functionFailure === "prepare_empty")
                emptyLocalPositions.add(position.line + ":" + position.character);
            }
          };
          for (const method of methods) await runMethod(method, true);
          if (deferredEmpty.length) {
            if (filePrepared > 0) {
              for (const method of deferredEmpty) await runMethod(method, false);
            } else {
              for (const method of deferredEmpty) {
                recordFunctionFailure(file.path, method.name, method.position.line + 1, "prepare_empty");
                emptyLocalPositions.add(method.position.line + ":" + method.position.character);
              }
            }
          }
          // Keep the current document open: later reopen can lose SourceKit
          // definition availability on large workspaces. The normal same-file
          // hierarchy pass and its bounded retry are already complete.
          await recoverLocalCalls(client, rootPath, uri, currentSource, symbols ?? [],
            emptyLocalPositions, loadSource, nodes, relations, budget, this.#options.sourceRootAlias);
          const reason = symbols == null ? "document_symbols_unavailable"
            : missingPositions > 0 ? "document_symbol_positions_unavailable"
            : count !== positions.length ? "function_limit"
            : filePrepared !== count ? "call_hierarchy_unavailable"
            : fileResolved !== count ? "outgoing_calls_unavailable"
            : rejectedEvidence > 0 ? "source_evidence_mismatch"
            : undefined;
          if (!reason) indexedFiles++;
          else if (fileResolved > 0) partiallyIndexedFiles++;
          rejectedEvidenceRanges += rejectedEvidence;
          observe({
            path: file.path, indexed: !reason, ...(reason ? { reason } : {}),
            discoveredFunctions: positions.length + missingPositions,
            preparedFunctions: filePrepared, resolvedFunctions: fileResolved,
          });
          client.notify("textDocument/didClose", { textDocument: { uri } });
          consecutiveTimeouts = 0;
          } catch (error) {
            observe({
              path: file.path, indexed: false,
              reason: error instanceof Error ? error.message : "unknown_error",
            });
            if (!(error instanceof Error) || !error.message.includes("timed out:")) {
              throw new Error("SourceKit-LSP failed for " + file.path, { cause: error });
            }
            // A nonresponsive file cannot stall the rest. Mark it unindexed,
            // restart the session, and expose partial coverage if necessary.
            await client.close();
            if (++consecutiveTimeouts >= 3) break;
            client = new LspSession(rootPath, executable);
            await client.initialize(rootPath);
          }
        }
        for (const [index, file] of swiftFiles.entries()) {
          if (!reported.has(file.path)) observe({ path: file.path, indexed: false,
            reason: index >= maxFiles ? "file_limit" : "function_limit" });
        }
        if (!this.#options.allowZeroOwners && ((visitedFunctions > 0 && preparedFunctions === 0)
          || (indexedFiles === 0 && preparedFunctions === 0))) {
          throw new Error("SourceKit-LSP returned no call hierarchy owners; verify Xcode build index");
        }
        if (!this.#options.allowZeroOwners && visitedFunctions > 0 && resolvedFunctions === 0) {
          throw new Error("SourceKit-LSP returned no resolved outgoing call hierarchies; verify Xcode build index");
        }
      } catch (error) {
        // Once semantic indexing has begun, keep the last durable snapshot
        // rather than publishing a successful file-only replacement.
        throw semanticIndexFailure(error);
      } finally {
        await client.close();
      }
    }

    return {
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      projectId: request.projectId,
      rootPath: request.rootPath,
      indexedAt: new Date().toISOString(),
      nodes: [...nodes.values()],
      relations: [...relations.values()],
      coverage: {
        degraded: indexedFiles < swiftFiles.length,
        providers: [{
          providerId: PROVIDER_ID, status: "fresh", fidelity: "semantic-call",
          languages: ["swift"], nodeCount: nodes.size, relationCount: relations.size,
        }],
        languages: [{
          language: "swift", fileCount: swiftFiles.length,
          semanticEligibleFileCount: swiftFiles.length,
          semanticIndexedFileCount: indexedFiles,
          semanticFunctionDiagnostics: {
            attemptedCount: visitedFunctions,
            preparedCount: preparedFunctions,
            resolvedCount: resolvedFunctions,
            partiallyIndexedFileCount: partiallyIndexedFiles,
            missingDeclarationPositionCount: missingDeclarationPositions,
            rejectedEvidenceRangeCount: rejectedEvidenceRanges,
            deduplicatedEvidenceRangeCount: deduplicatedEvidenceRanges,
            rejectedEvidenceReasons: [...rejectedEvidenceReasons]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([reason, rangeCount]) => ({ reason, rangeCount })),
            failureReasons: [...functionFailures].sort(([a], [b]) => a.localeCompare(b))
              .map(([reason, functionCount]) => ({ reason, functionCount })),
            failureExamples,
          },
          ...(gapCounts.size ? { semanticFileGapReasons: [...gapCounts]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([reason, fileCount]) => ({ reason, fileCount })) } : {}),
          semanticUnindexedFileReasons: unindexedFileReasons,
          fidelity: "semantic-call", providerIds: [PROVIDER_ID],
          degraded: indexedFiles < swiftFiles.length,
        }],
      },
    };
  }
}
