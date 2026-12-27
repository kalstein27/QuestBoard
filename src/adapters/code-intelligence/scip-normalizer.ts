import { createHash } from "node:crypto";
import ts from "typescript";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  PHP_AST_CLOSURE_OWNER_EVIDENCE,
  PHP_AST_DIRECT_IMPLEMENTATION_EVIDENCE,
  PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE,
  assertValidCodeGraphSnapshot,
  normalizeCodeLanguage,
  type CodeFidelityLevel,
  type CodeGraphSnapshot,
  type CodeNode,
  type CodeNodeKind,
  type CodeSourceLocation,
  type CodeRelation,
  type CodeRelationKind,
  type PhpNativeSelectionMode,
} from "../../application/code-intelligence.js";
import { inferCodeLanguageFromPath } from "../../application/code-map-hierarchy.js";
import { isCodeMapPathExcluded, scopedCodeMapGraph } from "../../application/code-map-path-scope.js";

const SCIP_ROLE_DEFINITION = 1;
const SCIP_ROLE_IMPORT = 2;
const SCIP_ROLE_WRITE = 4;
const SCIP_ROLE_READ = 8;
const MAX_SOURCE_REGISTRATIONS_PER_DOCUMENT = 100;
const MAX_REGISTRATION_SOURCE_LENGTH = 3_000_000;
const MAX_REGISTRATION_CALL_SITES_PER_DOCUMENT = 8_000;
const MAX_REGISTRATION_INLINE_CALLBACKS_PER_DOCUMENT = 512;
const MAX_REGISTRATION_CALLBACK_DEPTH = 2;
const SOURCE_REGISTRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

interface ScipRange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

/** PHP Parser 5 lexical functions/methods, with anonymous nested scopes acting as ownership barriers. */
export interface ScipPhpTypedMethodCall {
  className: string;
  name: string;
  nameRange: readonly [number, number, number, number];
  evidenceSource?: "native" | "docblock" | "native-union" | "docblock-union";
  /** AST-proven dispatch style; absent in legacy fixtures. */
  callStyle?: "object" | "static";
}

/** PHP Parser-proven new ClassName in executable file-level code. */
export interface ScipPhpFileInstantiation {
  className: string;
  nameRange: readonly [number, number, number, number];
}

export interface ScipPhpUnresolvedMethodCall {
  name: string;
  nameRange: readonly [number, number, number, number];
}

export interface ScipPhpTypedPropertyAccess {
  className: string;
  name: string;
  nameRange: readonly [number, number, number, number];
  kind: "reads" | "writes";
  evidenceSource?: "native" | "docblock";
}

export interface ScipPhpLexicalScope {
  type: "function" | "method" | "anonymous" | "anonymous_class" | "class" | "file";
  range: readonly [number, number, number, number];
  name?: string;
  nameRange?: readonly [number, number, number, number];
  /** Fully qualified class, resolved by PHP Parser NameResolver. */
  className?: string;
  classKind?: "class" | "interface" | "trait" | "enum";
  /** PHP Parser verified declaration flags, never inferred from a SCIP method name. */
  isStatic?: boolean;
  isConcretePublic?: boolean;
  /** Internal PHP bridge fact for reusing explicit static factory returns. */
  fileStaticReturnClass?: string;
  visibility?: "public" | "protected" | "private";
  /** Directly owned AST method calls with a statically proved receiver type. */
  calls?: readonly ScipPhpTypedMethodCall[];
  instantiations?: readonly ScipPhpFileInstantiation[];
  fileConstantReads?: readonly (readonly [number, number, number, number])[];
  unresolvedCalls?: readonly ScipPhpUnresolvedMethodCall[];
  ancestors?: readonly { className: string; relation: "extends" | "implements" | "trait" }[];
  propertyDefinitions?: readonly {
    name: string;
    nameRange: readonly [number, number, number, number];
    /** Exact member initializer expression, when present; never the whole declaration. */
    valueRange?: readonly [number, number, number, number];
  }[];
  constantDefinitions?: readonly {
    name: string;
    nameRange: readonly [number, number, number, number];
    valueRange?: readonly [number, number, number, number];
    kind: "constant" | "enum_case";
  }[];
  /** Explicit @method tokens belonging to this class's PHPDoc, never inferred from names. */
  docMethods?: readonly { name: string; nameRange: readonly [number, number, number, number]; isStatic: boolean }[];
  propertyAccesses?: readonly ScipPhpTypedPropertyAccess[];
}

interface ScipOccurrence {
  symbol: string;
  symbolRoles: number;
  range?: ScipRange;
  enclosingRange?: ScipRange;
}

interface ScipRelationship {
  symbol: string;
  isReference: boolean;
  isImplementation: boolean;
  isTypeDefinition: boolean;
  isDefinition: boolean;
}

interface ScipSymbolInformation {
  symbol: string;
  displayName?: string;
  kind?: string | number;
  signature?: string;
  enclosingSymbol?: string;
  documentation: string[];
  relationships: ScipRelationship[];
}

interface ScipDocument {
  relativePath: string;
  language?: string;
  occurrences: ScipOccurrence[];
  symbols: ScipSymbolInformation[];
}

export interface ScipJsonIndex {
  documents: ScipDocument[];
  externalSymbols: ScipSymbolInformation[];
  /** SCIP enum: 1 = UTF8 byte offsets, 2 = UTF16 code units. */
  positionEncoding?: number | string;
}

export interface ScipBaselineContext {
  /** Untouched project-defined nodes from the prior snapshot (never files being reparsed or deleted). */
  readonly nodes: readonly CodeNode[];
  /** Untouched class-hierarchy & containment relations needed for PHP cross-file resolution. */
  readonly relations: readonly Pick<CodeRelation, "from" | "to" | "kind" | "provenance">[];
}

export interface NormalizeScipGraphInput {
  projectId: string;
  rootPath: string;
  indexedAt: string;
  index: ScipJsonIndex;
  /** Project-visible coverage is computed from exact native document paths, not node counts. */
  excludedPaths?: readonly string[];
  sourceTextByPath?: ReadonlyMap<string, string>;
  /** Optional first-party PHP file inventory. Installed dependency SCIP docs remain facts, not indexed first-party coverage. */
  phpEligibleFilePaths?: readonly string[];
  /** All first-party PHP paths, including files outside Composer autoload scope. */
  phpDiscoveredFilePaths?: readonly string[];
  phpNativeSelectionMode?: PhpNativeSelectionMode;
  /** Verified PHP AST extents; SCIP PHP currently emits no enclosingRange. */
  phpLexicalScopes?: ReadonlyMap<string, readonly ScipPhpLexicalScope[]>;
  /** Optional PHP AST scopes for untouched ancestor files referenced by incremental delta classes. */
  phpBaselineAncestorScopes?: ReadonlyMap<string, readonly ScipPhpLexicalScope[]>;
  /** AST scopes for omitted scripts; only exact native-target file calls can be recovered. */
  phpSyntaxOnlyScopes?: ReadonlyMap<string, readonly ScipPhpLexicalScope[]>;
  phpParseFailures?: readonly { path: string; line: number; message: string }[];
  /** Optional untouched project baseline context for incremental SCIP normalization. */
  baselineContext?: ScipBaselineContext;
  providerId?: string;
  fidelity?: CodeFidelityLevel;
  /** SHA-256 of the actual index.scip bytes; do not substitute a source hash. */
  indexArtifactSha256?: string | undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function field(object: Record<string, unknown>, camel: string, snake: string): unknown {
  return object[camel] ?? object[snake];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean {
  return value === true;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parsePackedRange(value: unknown): ScipRange | undefined {
  if (!Array.isArray(value) || (value.length !== 3 && value.length !== 4)) return undefined;
  const startLine = numberValue(value[0]);
  const startCharacter = numberValue(value[1]);
  const third = numberValue(value[2]);
  const fourth = value.length === 4 ? numberValue(value[3]) : undefined;
  if (startLine === undefined || startCharacter === undefined || third === undefined) return undefined;
  if (value.length === 3) {
    return { startLine, startCharacter, endLine: startLine, endCharacter: third };
  }
  if (fourth === undefined) return undefined;
  return { startLine, startCharacter, endLine: third, endCharacter: fourth };
}

function tupleRange(tuple: readonly [number, number, number, number]): ScipRange {
  return {
    startLine: tuple[0], startCharacter: tuple[1],
    endLine: tuple[2], endCharacter: tuple[3],
  };
}

function parseTypedRange(
  object: Record<string, unknown>,
  singleCamel: string,
  singleSnake: string,
  multiCamel: string,
  multiSnake: string,
): ScipRange | undefined {
  const single = record(field(object, singleCamel, singleSnake));
  if (single) {
    const startLine = numberValue(field(single, "startLine", "start_line"));
    const startCharacter = numberValue(field(single, "startCharacter", "start_character"));
    const endCharacter = numberValue(field(single, "endCharacter", "end_character"));
    if (startLine !== undefined && startCharacter !== undefined && endCharacter !== undefined) {
      return { startLine, startCharacter, endLine: startLine, endCharacter };
    }
  }
  const multi = record(field(object, multiCamel, multiSnake));
  if (multi) {
    const startLine = numberValue(field(multi, "startLine", "start_line"));
    const startCharacter = numberValue(field(multi, "startCharacter", "start_character"));
    const endLine = numberValue(field(multi, "endLine", "end_line"));
    const endCharacter = numberValue(field(multi, "endCharacter", "end_character"));
    if (startLine !== undefined && startCharacter !== undefined && endLine !== undefined && endCharacter !== undefined) {
      return { startLine, startCharacter, endLine, endCharacter };
    }
  }
  return undefined;
}

function parseOccurrence(value: unknown): ScipOccurrence | undefined {
  const object = record(value);
  if (!object) return undefined;
  const symbol = stringValue(object.symbol);
  if (!symbol) return undefined;
  const symbolRoles = numberValue(field(object, "symbolRoles", "symbol_roles")) ?? 0;
  const range = parseTypedRange(object, "singleLineRange", "single_line_range", "multiLineRange", "multi_line_range")
    ?? parsePackedRange(object.range);
  const enclosingRange = parseTypedRange(
    object,
    "singleLineEnclosingRange",
    "single_line_enclosing_range",
    "multiLineEnclosingRange",
    "multi_line_enclosing_range",
  ) ?? parsePackedRange(field(object, "enclosingRange", "enclosing_range"));
  return { symbol, symbolRoles, ...(range ? { range } : {}), ...(enclosingRange ? { enclosingRange } : {}) };
}

function parseRelationship(value: unknown): ScipRelationship | undefined {
  const object = record(value);
  if (!object) return undefined;
  const symbol = stringValue(object.symbol);
  if (!symbol) return undefined;
  return {
    symbol,
    isReference: booleanValue(field(object, "isReference", "is_reference")),
    isImplementation: booleanValue(field(object, "isImplementation", "is_implementation")),
    isTypeDefinition: booleanValue(field(object, "isTypeDefinition", "is_type_definition")),
    isDefinition: booleanValue(field(object, "isDefinition", "is_definition")),
  };
}

function parseSymbolInformation(value: unknown): ScipSymbolInformation | undefined {
  const object = record(value);
  if (!object) return undefined;
  const symbol = stringValue(object.symbol);
  if (!symbol) return undefined;
  const kind = field(object, "kind", "kind");
  const signatureObject = record(field(object, "signatureDocumentation", "signature_documentation"));
  const signature = signatureObject ? stringValue(signatureObject.text) : undefined;
  const displayName = stringValue(field(object, "displayName", "display_name"));
  const enclosingSymbol = stringValue(field(object, "enclosingSymbol", "enclosing_symbol"));
  const documentation = array(object.documentation)
    .map(stringValue)
    .filter((item): item is string => Boolean(item));
  return {
    symbol,
    ...(displayName ? { displayName } : {}),
    ...((typeof kind === "string" || typeof kind === "number") ? { kind } : {}),
    ...(signature ? { signature } : {}),
    ...(enclosingSymbol ? { enclosingSymbol } : {}),
    documentation,
    relationships: array(object.relationships).map(parseRelationship).filter((item): item is ScipRelationship => Boolean(item)),
  };
}

function parseDocument(value: unknown): ScipDocument | undefined {
  const object = record(value);
  if (!object) return undefined;
  const relativePath = stringValue(field(object, "relativePath", "relative_path"));
  if (!relativePath) return undefined;
  // The generated SCIP protobuf decoder encodes Language enum values as
  // numeric strings ("19" = PHP). Treating that as a programming-language
  // name makes semantic PHP documents invisible to coverage and file filters.
  // Prefer the verified PHP enum; other numeric enum values conservatively
  // fall back to their source filename extension, never a fake "19" language.
  const rawLanguage = object.language;
  const textualLanguage = stringValue(rawLanguage);
  const language = (rawLanguage === 19 || textualLanguage === "19")
    ? "php"
    : (typeof rawLanguage === "number" || /^\d+$/.test(textualLanguage ?? ""))
      ? inferCodeLanguageFromPath(relativePath)
      : textualLanguage;
  return {
    relativePath,
    ...(language ? { language } : {}),
    occurrences: array(object.occurrences).map(parseOccurrence).filter((item): item is ScipOccurrence => Boolean(item)),
    symbols: array(object.symbols).map(parseSymbolInformation).filter((item): item is ScipSymbolInformation => Boolean(item)),
  };
}

export function parseScipJsonIndex(value: unknown): ScipJsonIndex {
  const object = record(value);
  if (!object) throw new Error("SCIP JSON must be an object");
  const documents = array(object.documents).map(parseDocument).filter((item): item is ScipDocument => Boolean(item));
  const externalSymbols = array(field(object, "externalSymbols", "external_symbols"))
    .map(parseSymbolInformation)
    .filter((item): item is ScipSymbolInformation => Boolean(item));
  // Native SCIP stores its encoding in Index.metadata.text_document_encoding.
  // Dropping that field treats UTF-8 byte columns as UTF-16 columns and
  // silently loses member ownership after multibyte comments or identifiers.
  const metadata = record(object.metadata);
  const positionEncoding = field(object, "positionEncoding", "position_encoding")
    ?? (metadata ? field(metadata, "textDocumentEncoding", "text_document_encoding") : undefined);
  return { documents, externalSymbols,
    ...((typeof positionEncoding === "number" || typeof positionEncoding === "string") ? { positionEncoding } : {}),
  };
}

function stableId(namespace: "node" | "relation", value: string): string {
  return `code:${namespace}:${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

const NUMERIC_KINDS = new Map<number, CodeNodeKind>([
  [7, "class"], [8, "variable"], [9, "constructor"], [11, "enum"],
  [12, "property"], [15, "property"], [16, "file"],
  [17, "function"], [21, "interface"], [26, "method"], [29, "module"], [30, "namespace"],
  [35, "package"], [41, "property"], [49, "type"], [54, "type"], [55, "type"], [61, "variable"],
  [66, "method"], [67, "method"], [68, "method"], [69, "method"], [70, "method"], [71, "method"],
  [80, "method"], [81, "property"], [82, "variable"],
]);

function documentationSignatureLine(info: ScipSymbolInformation | undefined): string | undefined {
  for (const block of info?.documentation ?? []) {
    const lines = block.split(/\r?\n/);
    let insideFence = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith("```")) {
        insideFence = !insideFence;
        continue;
      }
      if (insideFence && line) return line;
    }
  }
  return undefined;
}

function documentedKind(line: string | undefined, symbol: string): CodeNodeKind | undefined {
  if (!line) return undefined;
  if (/^module\b/.test(line)) return "module";
  if (/^namespace\b/.test(line)) return "namespace";
  if (/^class\b/.test(line)) return "class";
  if (/^interface\b/.test(line)) return "interface";
  if (/^enum\b/.test(line)) return "enum";
  if (/^type\b/.test(line)) return "type";
  if (/^function\b/.test(line)) return "function";
  if (/^constructor\s*\(/.test(line)) return "constructor";
  if (/^\(method\)\s+/.test(line)) return "method";
  if (/^(?:get|set)\s+/.test(line)) return "property";
  if (/^\(property\)\s+/.test(line)) return "property";
  if (/^(?:var|let|const)\b/.test(line)) return "variable";
  if (/^\(parameter\)\s+/.test(line)) return "variable";
  if (/^[A-Za-z_$][\w$]*\s*:\s*/.test(line) && /\.\[[^\]]+\]$/.test(symbol)) return "type";
  return undefined;
}

function normalizeKind(info: ScipSymbolInformation | undefined, symbol: string): CodeNodeKind {
  const kind = info?.kind;
  if (typeof kind === "number") {
    const normalized = NUMERIC_KINDS.get(kind);
    if (normalized) return normalized;
  }
  if (typeof kind === "string") {
    switch (kind.replace(/^Kind_/, "").replace(/^Unspecified/, "").toLowerCase()) {
      case "class": return "class";
      case "interface": return "interface";
      case "function": return "function";
      case "method": case "staticmethod": case "abstractmethod": case "methodspecification": return "method";
      case "constructor": return "constructor";
      case "property": case "field": case "staticproperty": case "enummember": case "enumcase": return "property";
      case "variable": case "staticvariable": case "constant": return "variable";
      case "type": case "typealias": case "struct": case "trait": case "protocol": return "type";
      case "enum": return "enum";
      case "module": return "module";
      case "namespace": return "namespace";
      case "package": return "package";
      case "file": return "file";
    }
  }
  const fromDocumentation = documentedKind(documentationSignatureLine(info), symbol);
  if (fromDocumentation) return fromDocumentation;
  if (/\(\)\.\(\$[A-Za-z_][A-Za-z0-9_]*\)\.?$/.test(symbol)) return "variable";
  if (/#(?:\$[A-Za-z_][A-Za-z0-9_]*)\.?$/.test(symbol)) return "property";
  if (/\(\)\.?$/.test(symbol)) return "method";
  if (/#(?:[^/#.]+)#$/.test(symbol)) return "type";
  return "unknown";
}

function documentedDisplayName(line: string | undefined, symbol: string): string | undefined {
  if (!line) return undefined;
  const quotedModule = line.match(/^module\s+["']([^"']+)["']/);
  if (quotedModule?.[1]) return quotedModule[1];
  const declared = line.match(/^(?:interface|type|class|enum|namespace|function|var|let|const)\s+([^\s(<:]+)/);
  if (declared?.[1]) return declared[1];
  const annotated = line.match(/^\((?:property|method|parameter)\)\s+([^\s(:]+)/);
  if (annotated?.[1]) return annotated[1];
  const accessor = line.match(/^(?:get|set)\s+([^\s(:]+)/);
  if (accessor?.[1]) return accessor[1];
  if (/^constructor\s*\(/.test(line)) return "constructor";
  const generic = line.match(/^([A-Za-z_$][\w$]*)\s*:\s*/);
  if (generic?.[1] && /\.\[[^\]]+\]$/.test(symbol)) return generic[1];
  return undefined;
}

function fallbackDisplayName(symbol: string): string {
  if (symbol.startsWith("local ")) return symbol;
  const phpParameter = symbol.match(/\(\)\.\((\$[A-Za-z_][A-Za-z0-9_]*)\)\.?$/);
  if (phpParameter) return phpParameter[1]!;
  const withoutMethodSuffix = symbol.replace(/\(.*\)\.?$/, "").replace(/[.#/]$/, "");
  const match = withoutMethodSuffix.match(/(?:^|[\s/#.])(`[^`]+`|[^\s/#.]+)$/);
  return match?.[1]?.replace(/^`|`$/g, "") ?? symbol;
}

function comparePosition(lineA: number, characterA: number, lineB: number, characterB: number): number {
  return lineA === lineB ? characterA - characterB : lineA - lineB;
}

function rangeContains(outer: ScipRange, inner: ScipRange): boolean {
  return comparePosition(outer.startLine, outer.startCharacter, inner.startLine, inner.startCharacter) <= 0
    && comparePosition(outer.endLine, outer.endCharacter, inner.endLine, inner.endCharacter) >= 0;
}

function rangeSpan(range: ScipRange): number {
  return (range.endLine - range.startLine) * 1_000_000 + range.endCharacter - range.startCharacter;
}

/** Fail closed when nearest scopes are ambiguous; never jump over an unbound scope. */
function immediateLexicalContainer<T extends { range: ScipRange }>(entries: readonly T[], inner: ScipRange): T | undefined {
  // Exactly one scope describes the child itself. Equal or partially
  // overlapping scopes are not a trustworthy AST nesting tree.
  if (entries.filter(entry => rangeContains(entry.range, inner) && rangeContains(inner, entry.range)).length !== 1) return undefined;
  if (entries.some(entry => comparePosition(entry.range.startLine, entry.range.startCharacter, inner.endLine, inner.endCharacter) < 0
    && comparePosition(inner.startLine, inner.startCharacter, entry.range.endLine, entry.range.endCharacter) < 0
    && !rangeContains(entry.range, inner) && !rangeContains(inner, entry.range))) return undefined;
  const enclosing = entries.filter(entry => rangeContains(entry.range, inner) && !rangeContains(inner, entry.range));
  let nearest: T | undefined;
  for (const entry of enclosing) {
    if (!nearest || rangeContains(nearest.range, entry.range)) nearest = entry;
  }
  if (!nearest) return undefined;
  return enclosing.every(entry => entry === nearest
    || (rangeContains(entry.range, nearest.range) && !rangeContains(nearest.range, entry.range)))
    ? nearest : undefined;
}

function nativeLocation(path: string, range: ScipRange): CodeSourceLocation {
  return {
    path,
    startLine: range.startLine + 1,
    startColumn: range.startCharacter + 1,
    endLine: range.endLine + 1,
    endColumn: range.endCharacter + 1,
  };
}

function lineStartOffsets(source: string): number[] {
  const offsets = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) offsets.push(index + 1);
  }
  return offsets;
}

function sourcePositionAtOffset(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const start = lineStarts[middle]!;
    const next = lineStarts[middle + 1] ?? Number.POSITIVE_INFINITY;
    if (offset < start) high = middle - 1;
    else if (offset >= next) low = middle + 1;
    else return { line: middle + 1, column: offset - start + 1 };
  }
  return { line: 1, column: Math.max(1, offset + 1) };
}

interface RegistrationCallSite {
  ownerId: string;
  kind: "calls" | "instantiates";
}

interface SourceRegistrations {
  nodes: CodeNode[];
  callSites: Map<string, RegistrationCallSite>;
  containments: Array<{ from: string; to: string; location: CodeSourceLocation }>;
}

function sourceRegistrationNodes(
  document: ScipDocument,
  source: string,
  providerId: string,
  semanticNodes: readonly CodeNode[],
): SourceRegistrations {
  const nodes: CodeNode[] = [];
  const callSites = new Map<string, RegistrationCallSite>();
  const containments: SourceRegistrations["containments"] = [];
  // Only JavaScript-family files have TypeScript-compatible syntax trees.
  // Large inputs remain searchable through semantic SCIP without an unbounded parse.
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(document.relativePath)
    || source.length > MAX_REGISTRATION_SOURCE_LENGTH) return { nodes, callSites, containments };

  const semanticImplementationNames = new Set(
    semanticNodes
      .filter((node) =>
        node.location?.path === document.relativePath
        && ["class", "interface", "function", "method", "constructor", "type", "enum", "module"].includes(node.kind))
      .map((node) => node.name.toLocaleLowerCase()),
  );
  const lineStarts = lineStartOffsets(source);
  const sourceFile = ts.createSourceFile(
    document.relativePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/i.test(document.relativePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const handlers: Array<{
    ownerId: string;
    callback: ts.ArrowFunction | ts.FunctionExpression;
    name: string;
    depth: number;
  }> = [];
  const visitRegistration = (syntaxNode: ts.Node): void => {
    if (nodes.length >= MAX_SOURCE_REGISTRATIONS_PER_DOCUMENT) return;
    if (ts.isCallExpression(syntaxNode)
      && (ts.isIdentifier(syntaxNode.expression) && syntaxNode.expression.text === "registerTool"
        || ts.isPropertyAccessExpression(syntaxNode.expression) && syntaxNode.expression.name.text === "registerTool")) {
      const nameArgument = syntaxNode.arguments[0];
      // Preserve the existing literal-only stable identity. Escaped text,
      // computed names and template literals are deliberately not inferred.
      if (nameArgument && ts.isStringLiteral(nameArgument)
        && SOURCE_REGISTRATION_NAME.test(nameArgument.text)
        && /^["'][^"'\\]*["']$/.test(nameArgument.getText(sourceFile))
        && !semanticImplementationNames.has(nameArgument.text.toLocaleLowerCase())) {
        const name = nameArgument.text;
        const nameOffset = nameArgument.getStart(sourceFile) + 1;
        const position = sourcePositionAtOffset(lineStarts, nameOffset);
        const canonicalIdentity = `source-registration:${document.relativePath}:registerTool:${name}:${position.line}`;
        const ownerId = stableId("node", canonicalIdentity);
        nodes.push({
          id: ownerId,
          kind: "function",
          name,
          canonicalIdentity,
          ...(document.language ? { language: document.language } : {}),
          location: {
            path: document.relativePath,
            startLine: position.line,
            startColumn: position.column,
            endLine: position.line,
            endColumn: position.column + name.length,
          },
          signature: `registerTool("${name}", ...)`,
          provenance: [{ providerId, fidelity: "syntax", freshness: "fresh" }],
        });
        const callback = syntaxNode.arguments[2];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          handlers.push({ ownerId, callback, name, depth: 0 });
        }
      }
    }
    ts.forEachChild(syntaxNode, visitRegistration);
  };
  visitRegistration(sourceFile);

  // Walk verified callback bodies without crossing lexical function boundaries.
  // Inline callback arguments have their own AST owner. A parent -> child
  // "contains" edge is source nesting, NEVER a transitive call assertion.
  let callbackCount = 0;
  for (let index = 0; index < handlers.length; index += 1) {
    const { ownerId, callback, name, depth } = handlers[index]!;
    const visitDirectCalls = (syntaxNode: ts.Node): void => {
      if (callSites.size >= MAX_REGISTRATION_CALL_SITES_PER_DOCUMENT) return;
      if (ts.isFunctionLike(syntaxNode) || ts.isClassDeclaration(syntaxNode) || ts.isClassExpression(syntaxNode)) return;
      if (ts.isCallExpression(syntaxNode)
        && depth < MAX_REGISTRATION_CALLBACK_DEPTH
        && callbackCount < MAX_REGISTRATION_INLINE_CALLBACKS_PER_DOCUMENT) {
        for (const argument of syntaxNode.arguments) {
          if (!ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument)) continue;
          if (callbackCount >= MAX_REGISTRATION_INLINE_CALLBACKS_PER_DOCUMENT) break;
          const start = sourcePositionAtOffset(lineStarts, argument.getStart(sourceFile));
          const end = sourcePositionAtOffset(lineStarts, argument.getEnd());
          const canonicalIdentity =
            `source-registration-callback:${document.relativePath}:local ${name}:${start.line}:${start.column}`;
          const nestedOwnerId = stableId("node", canonicalIdentity);
          const location: CodeSourceLocation = {
            path: document.relativePath,
            startLine: start.line,
            startColumn: start.column,
            endLine: end.line,
            endColumn: end.column,
          };
          nodes.push({
            id: nestedOwnerId,
            kind: "function",
            name: `${name} inline callback`,
            canonicalIdentity,
            ...(document.language ? { language: document.language } : {}),
            location,
            lexicalExtent: location,
            signature: "inline callback argument (lexical scope only)",
            provenance: [{ providerId, fidelity: "syntax", freshness: "fresh" }],
          });
          containments.push({ from: ownerId, to: nestedOwnerId, location });
          handlers.push({ ownerId: nestedOwnerId, callback: argument, name, depth: depth + 1 });
          callbackCount += 1;
        }
      }
      if (ts.isCallExpression(syntaxNode) || ts.isNewExpression(syntaxNode)) {
        const callee = syntaxNode.expression;
        const token = ts.isIdentifier(callee) ? callee
          : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
        if (token) {
          const key = `${token.getStart(sourceFile)}:${token.getEnd()}`;
          callSites.set(key, { ownerId, kind: ts.isNewExpression(syntaxNode) ? "instantiates" : "calls" });
        }
      }
      ts.forEachChild(syntaxNode, visitDirectCalls);
    };
    visitDirectCalls(callback.body);
  }
  return { nodes, callSites, containments };
}

function isCallOccurrence(source: string, lineStarts: readonly number[], range: ScipRange): boolean {
  const lineStart = lineStarts[range.endLine];
  if (lineStart === undefined) return false;
  let offset = lineStart + range.endCharacter;
  if (offset < 0 || offset > source.length) return false;

  while (offset < source.length && /\s/.test(source[offset]!)) offset += 1;
  if (source.startsWith("?.", offset)) {
    offset += 2;
    while (offset < source.length && /\s/.test(source[offset]!)) offset += 1;
  }
  if (source[offset] !== "(") return false;
  // PHP's foo(...) creates a first-class callable; it does not invoke foo.
  let argumentStart = offset + 1;
  while (argumentStart < source.length && /\s/.test(source[argumentStart]!)) argumentStart += 1;
  if (source.startsWith("...", argumentStart)) {
    argumentStart += 3;
    while (argumentStart < source.length && /\s/.test(source[argumentStart]!)) argumentStart += 1;
    if (source[argumentStart] === ")") return false;
  }
  return true;
}

function isInstantiationOccurrence(source: string, lineStarts: readonly number[], range: ScipRange): boolean {
  const startLine = lineStarts[range.startLine];
  const endLine = lineStarts[range.endLine];
  if (startLine === undefined || endLine === undefined) return false;
  const startOffset = startLine + range.startCharacter;
  const endOffset = endLine + range.endCharacter;
  if (startOffset < 0 || endOffset < startOffset || endOffset > source.length) return false;
  let before = startOffset;
  while (before > 0 && /\s/.test(source[before - 1]!)) before -= 1;
  if (source.slice(Math.max(0, before - 3), before) !== "new") return false;
  const keywordStart = before - 3;
  if (keywordStart > 0 && /[A-Za-z0-9_$]/.test(source[keywordStart - 1]!)) return false;
  // PHP permits both new Order() and new Order; the lexical new keyword
  // and a resolved SCIP class symbol already prove instantiation.
  return true;
}

interface DefinitionRecord {
  symbol: string;
  document: ScipDocument;
  occurrence: ScipOccurrence;
  nodeId: string;
}

function scopedSymbolKey(document: ScipDocument, symbol: string): string {
  return symbol.startsWith("local ") ? `${document.relativePath}\0${symbol}` : symbol;
}

export function versionlessPhpScipSymbol(symbol: string): string | undefined {
  const match = symbol.match(/^(scip-php\s+composer\s+\S+)\s+\S+\s+(.+)$/);
  return match ? `${match[1]} ${match[2]}` : undefined;
}

function baselineSymbolFromCanonicalIdentity(node: CodeNode): {
  exactSymbol?: string;
  versionlessPhpSymbol?: string;
} {
  const path = node.location?.path;
  if (!path) return {};
  const phpPrefix = `scip:php-project:${path}:`;
  if (node.canonicalIdentity.startsWith(phpPrefix)) {
    return { versionlessPhpSymbol: node.canonicalIdentity.slice(phpPrefix.length) };
  }
  if (node.canonicalIdentity.startsWith("scip:") && !node.canonicalIdentity.startsWith(`scip:${path}:local `)) {
    const sym = node.canonicalIdentity.slice("scip:".length);
    const versionless = versionlessPhpScipSymbol(sym);
    return { exactSymbol: sym, ...(versionless ? { versionlessPhpSymbol: versionless } : {}) };
  }
  return {};
}

function parsePhpBaselineDescriptor(symbol: string):
  | { kind: "class"; className: string }
  | { kind: "method"; className: string; memberName: string }
  | { kind: "property"; className: string; memberName: string }
  | { kind: "constant"; className: string; memberName: string }
  | undefined {
  if (!symbol.startsWith("scip-php ")) return undefined;
  const rawDescriptor = symbol.split(" ").at(-1);
  if (!rawDescriptor) return undefined;
  const phpPathIdx = rawDescriptor.toLowerCase().lastIndexOf(".php/");
  const stripped = (phpPathIdx >= 0 ? rawDescriptor.slice(phpPathIdx + 5) : rawDescriptor).replaceAll("`", "");
  const hashIdx = stripped.indexOf("#");
  if (hashIdx <= 0 || stripped.indexOf("#", hashIdx + 1) >= 0) return undefined;
  const className = stripped.slice(0, hashIdx).replaceAll("/", "\\").replace(/^\\+/, "");
  if (!className) return undefined;
  const member = stripped.slice(hashIdx + 1);
  if (member === "") return { kind: "class", className };
  if (member.endsWith("().")) {
    const memberName = member.slice(0, -3);
    return memberName ? { kind: "method", className, memberName } : undefined;
  }
  if (member.startsWith("$") && member.endsWith(".")) {
    const memberName = member.slice(1, -1);
    return memberName ? { kind: "property", className, memberName } : undefined;
  }
  if (member.endsWith(".") && !member.includes("(") && !member.includes(")")) {
    const memberName = member.slice(0, -1);
    return memberName ? { kind: "constant", className, memberName } : undefined;
  }
  return undefined;
}

/** Extracts compact, structured-cloneable baseline symbol & PHP class-hierarchy context for untouched files. */
export function buildScipBaselineContext(
  baseline: CodeGraphSnapshot,
  dropPaths: ReadonlySet<string>,
): ScipBaselineContext {
  const nodes: CodeNode[] = [];
  const untouchedClassIds = new Set<string>();
  const untouchedNodeIds = new Set<string>();
  for (const node of baseline.nodes) {
    const path = node.location?.path;
    if (!path || dropPaths.has(path)) continue;
    const sym = baselineSymbolFromCanonicalIdentity(node);
    if (!sym.exactSymbol && !sym.versionlessPhpSymbol) continue;
    nodes.push(node);
    untouchedNodeIds.add(node.id);
    const parsed = parsePhpBaselineDescriptor(sym.versionlessPhpSymbol ?? sym.exactSymbol ?? "");
    if (parsed?.kind === "class") untouchedClassIds.add(node.id);
  }
  const relations: Pick<CodeRelation, "from" | "to" | "kind" | "provenance">[] = [];
  for (const relation of baseline.relations) {
    if (!untouchedClassIds.has(relation.from) || !untouchedNodeIds.has(relation.to)) continue;
    if (relation.kind === "extends" || relation.kind === "implements" || relation.kind === "contains"
      || (relation.kind === "depends_on"
        && relation.provenance?.some((entry) => entry.providerId === "questboard-php-ast"))) {
      relations.push({
        from: relation.from,
        to: relation.to,
        kind: relation.kind,
        ...(relation.provenance ? { provenance: relation.provenance } : {}),
      });
    }
  }
  return { nodes, relations };
}

/** Lightweight class -> path & ancestor index over ScipBaselineContext for bounded ancestor AST extraction. */
export function phpBaselineClassIndex(context: ScipBaselineContext): {
  classPathByKey: Map<string, string>;
  ancestorsByClassKey: Map<string, string[]>;
  virtualDocClassKeys: Set<string>;
} {
  const classPathByKey = new Map<string, string>();
  const classKeyByNodeId = new Map<string, string>();
  const virtualDocClassKeys = new Set<string>();
  const ambiguous = new Set<string>();
  for (const node of context.nodes) {
    const path = node.location?.path;
    if (!path) continue;
    const sym = baselineSymbolFromCanonicalIdentity(node);
    const parsed = parsePhpBaselineDescriptor(sym.versionlessPhpSymbol ?? sym.exactSymbol ?? "");
    if (!parsed) continue;
    if (parsed.kind === "method" && (node.signature?.includes("[PHPDoc @method virtual declaration]")
      || node.signature?.startsWith("PHPDoc @method virtual declaration"))) {
      virtualDocClassKeys.add(parsed.className.toLowerCase());
      continue;
    }
    if (parsed.kind !== "class") continue;
    const classKey = parsed.className.toLowerCase();
    classKeyByNodeId.set(node.id, classKey);
    if (ambiguous.has(classKey)) continue;
    const existing = classPathByKey.get(classKey);
    if (existing !== undefined && existing !== path) {
      classPathByKey.delete(classKey);
      ambiguous.add(classKey);
    } else {
      classPathByKey.set(classKey, path);
    }
  }
  const ancestorsByClassKey = new Map<string, string[]>();
  for (const relation of context.relations) {
    if (relation.kind !== "extends" && relation.kind !== "implements" && relation.kind !== "depends_on") continue;
    const fromKey = classKeyByNodeId.get(relation.from);
    const toKey = classKeyByNodeId.get(relation.to);
    if (!fromKey || !toKey || fromKey === toKey) continue;
    const list = ancestorsByClassKey.get(fromKey) ?? [];
    list.push(toKey);
    ancestorsByClassKey.set(fromKey, list);
  }
  return { classPathByKey, ancestorsByClassKey, virtualDocClassKeys };
}

function canonicalScipIdentity(document: ScipDocument, symbol: string): string {
  if (symbol.startsWith("local ")) return `scip:${document.relativePath}:${symbol}`;
  // Composer root reference changes after install; omit it for project-local
  // PHP definition identities while preserving exact SCIP symbols for lookup.
  if (normalizeCodeLanguage(document.language) === "php") {
    const versionless = versionlessPhpScipSymbol(symbol);
    if (versionless) return `scip:php-project:${document.relativePath}:${versionless}`;
  }
  return `scip:${symbol}`;
}

function relationKindForRoles(roles: number): CodeRelationKind {
  if ((roles & SCIP_ROLE_IMPORT) !== 0) return "imports";
  if ((roles & SCIP_ROLE_WRITE) !== 0) return "writes";
  if ((roles & SCIP_ROLE_READ) !== 0) return "reads";
  return "depends_on";
}

interface PendingRelation {
  id: string;
  from: string;
  to: string;
  kind: CodeRelationKind;
  confidence: number;
  evidenceByKey?: Map<string, NonNullable<CodeRelation["evidence"]>[number]>;
  provenanceByProvider?: Map<string, NonNullable<CodeRelation["provenance"]>[number]>;
}

function evidenceSortKey(item: NonNullable<CodeRelation["evidence"]>[number]): string {
  return JSON.stringify([item.location.path, item.location.startLine, item.location.startColumn,
    item.location.endLine, item.location.endColumn]);
}

function addRelation(
  output: Map<string, PendingRelation>,
  from: string,
  to: string,
  kind: CodeRelationKind,
  confidence = 1,
  evidence?: CodeRelation["evidence"],
  provenance?: CodeRelation["provenance"],
): void {
  // A verified self-call is recursion, not a malformed dependency. Preserve it
  // without allowing self-containment or self-structural relations.
  if (from === to && kind !== "calls") return;
  const identity = `${from}->${kind}->${to}`;
  let pending = output.get(identity);
  if (!pending) {
    pending = { id: stableId("relation", identity), from, to, kind, confidence };
    output.set(identity, pending);
  } else if (confidence > pending.confidence) {
    pending.confidence = confidence;
  }
  if (evidence?.length) {
    let byEvidence = pending.evidenceByKey;
    if (!byEvidence) {
      byEvidence = new Map();
      pending.evidenceByKey = byEvidence;
    }
    for (const item of evidence) {
      const key = evidenceSortKey(item);
      const previous = byEvidence.get(key);
      if (!previous) {
        byEvidence.set(key, item);
        continue;
      }
      const labels = [previous.label, item.label].filter((label): label is string => Boolean(label));
      const receiverClass = item.receiverClass ?? previous.receiverClass;
      byEvidence.set(key, {
        ...item,
        ...(receiverClass ? { receiverClass } : {}),
        ...(labels.length
          ? {
              label: previous.label === item.label
                ? item.label!
                : [...new Set(labels.flatMap((label) => label.split(" | ")))].sort().join(" | "),
            }
          : {}),
      });
    }
  }
  if (provenance?.length) {
    let byProvider = pending.provenanceByProvider;
    if (!byProvider) {
      byProvider = new Map();
      pending.provenanceByProvider = byProvider;
    }
    for (const item of provenance) byProvider.set(item.providerId, item);
  }
}

function finalizeRelations(pending: Map<string, PendingRelation>): CodeRelation[] {
  const result: CodeRelation[] = [];
  for (const entry of pending.values()) {
    let evidence: CodeRelation["evidence"];
    if (entry.evidenceByKey && entry.evidenceByKey.size > 0) {
      evidence = entry.evidenceByKey.size === 1
        ? [...entry.evidenceByKey.values()]
        : [...entry.evidenceByKey.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);
    }
    let provenance: CodeRelation["provenance"];
    if (entry.provenanceByProvider && entry.provenanceByProvider.size > 0) {
      provenance = entry.provenanceByProvider.size === 1
        ? [...entry.provenanceByProvider.values()]
        : [...entry.provenanceByProvider.values()].sort((a, b) => a.providerId.localeCompare(b.providerId));
    }
    result.push({
      id: entry.id,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      confidence: entry.confidence,
      ...(evidence ? { evidence } : {}),
      ...(provenance ? { provenance } : {}),
    });
  }
  return result;
}

/** Decode SCIP UTF8-byte columns once into JS/AST UTF16 code units. */
function normalizeScipEncoding(index: ScipJsonIndex, sources: ReadonlyMap<string, string> | undefined): ScipJsonIndex {
  const encoding = index.positionEncoding;
  if (String(encoding ?? "") !== "1" && !String(encoding ?? "").toLowerCase().includes("utf8")) return index;
  return {
    ...index,
    positionEncoding: 2,
    documents: index.documents.map((document) => {
      const source = sources?.get(document.relativePath);
      if (!source) return document;
      const lines = source.split("\n");
      const cached = new Map<string, number>();
      const column = (line: number, byte: number): number => {
        const key = line + ":" + byte;
        const previous = cached.get(key);
        if (previous !== undefined) return previous;
        const text = lines[line];
        if (text === undefined) return byte;
        const raw = Buffer.from(text, "utf8");
        if (byte > raw.length) return byte;
        const decoded = raw.subarray(0, byte).toString("utf8");
        if (Buffer.byteLength(decoded, "utf8") !== byte) return byte;
        cached.set(key, decoded.length);
        return decoded.length;
      };
      const transform = (range: ScipRange | undefined): ScipRange | undefined => range ? {
        startLine: range.startLine, startCharacter: column(range.startLine, range.startCharacter),
        endLine: range.endLine, endCharacter: column(range.endLine, range.endCharacter),
      } : undefined;
      return { ...document, occurrences: document.occurrences.map((occurrence) => ({
        ...occurrence,
        ...(occurrence.range ? { range: transform(occurrence.range)! } : {}),
        ...(occurrence.enclosingRange ? { enclosingRange: transform(occurrence.enclosingRange)! } : {}),
      })) };
    }),
  };
}

export function normalizeScipGraph(input: NormalizeScipGraphInput): CodeGraphSnapshot {
  input = { ...input, index: normalizeScipEncoding(input.index, input.sourceTextByPath) };
  const providerId = input.providerId?.trim() || "scip-typescript";
  const fidelity = input.fidelity ?? "semantic-call";
  const infoBySymbol = new Map<string, ScipSymbolInformation>();
  for (const info of input.index.externalSymbols) infoBySymbol.set(info.symbol, info);
  for (const document of input.index.documents) {
    for (const info of document.symbols) infoBySymbol.set(scopedSymbolKey(document, info.symbol), info);
  }

  const semanticFileCountByLanguage = new Map<string, number>();
  for (const document of input.index.documents) {
    if (isCodeMapPathExcluded(document.relativePath, input.excludedPaths)) continue;
    const language = normalizeCodeLanguage(document.language ?? inferCodeLanguageFromPath(document.relativePath));
    semanticFileCountByLanguage.set(language, (semanticFileCountByLanguage.get(language) ?? 0) + 1);
  }
  const eligiblePhpPaths = input.phpEligibleFilePaths
    ? new Set(input.phpEligibleFilePaths.filter(path => !isCodeMapPathExcluded(path, input.excludedPaths)).map((path) => path.replaceAll("\\", "/").replace(/^\.\//, "")))
    : undefined;
  const discoveredPhpPaths = input.phpDiscoveredFilePaths
    ? new Set(input.phpDiscoveredFilePaths.filter(path => !isCodeMapPathExcluded(path, input.excludedPaths)).map((path) => path.replaceAll("\\", "/").replace(/^\.\//, "")))
    : eligiblePhpPaths;
  const nativeIndexedFirstPartyPhpPaths = discoveredPhpPaths
    ? new Set(input.index.documents
      .filter((document) => normalizeCodeLanguage(
        document.language ?? inferCodeLanguageFromPath(document.relativePath),
      ) === "php" && discoveredPhpPaths.has(document.relativePath.replaceAll("\\", "/").replace(/^\.\//, "")))
      .map((document) => document.relativePath.replaceAll("\\", "/").replace(/^\.\//, "")))
    : undefined;
  // A real first-party native document is never excluded just because the
  // upstream indexer reached it outside a declared Composer autoload root.
  const effectiveEligiblePhpPaths = eligiblePhpPaths && nativeIndexedFirstPartyPhpPaths
    ? new Set([...eligiblePhpPaths, ...nativeIndexedFirstPartyPhpPaths])
    : eligiblePhpPaths;
  const parseFailures = new Map((input.phpParseFailures ?? [])
    .filter(item => !isCodeMapPathExcluded(item.path, input.excludedPaths))
    .map(item => [item.path, item] as const));
  for (const path of parseFailures.keys()) {
    if (discoveredPhpPaths?.has(path)) effectiveEligiblePhpPaths?.add(path);
  }
  const excludedPhpCount = discoveredPhpPaths && effectiveEligiblePhpPaths
    ? Math.max(0, discoveredPhpPaths.size - effectiveEligiblePhpPaths.size) : 0;
  const phpFileDiagnostics: NonNullable<import("../../application/code-intelligence.js").CodeLanguageCoverage["semanticFileDiagnostics"]>[number][] = [];
  if (providerId === "scip-php" && discoveredPhpPaths && effectiveEligiblePhpPaths) {
    for (const path of [...discoveredPhpPaths].sort()) {
      if (parseFailures.has(path)) continue;
      if (nativeIndexedFirstPartyPhpPaths?.has(path)) continue;
      phpFileDiagnostics.push({ path, reason: effectiveEligiblePhpPaths.has(path)
        ? "scip_php_document_missing" : path.endsWith(".blade.php")
          ? "scip_php_template_excluded" : "scip_php_outside_composer_scope",
        ...(effectiveEligiblePhpPaths.has(path) && input.phpNativeSelectionMode
          ? { nativeSelectionMode: input.phpNativeSelectionMode } : {}) });
    }
  }
  for (const failure of parseFailures.values()) {
    phpFileDiagnostics.push({ ...failure, reason: "scip_php_parse_failed" });
  }
  if ((eligiblePhpPaths || parseFailures.size) && !semanticFileCountByLanguage.has("php")) {
    semanticFileCountByLanguage.set("php", 0);
  }

  const definitions: DefinitionRecord[] = [];
  const nodeBySymbol = new Map<string, CodeNode>();
  for (const document of input.index.documents) {
    for (const occurrence of document.occurrences) {
      if ((occurrence.symbolRoles & SCIP_ROLE_DEFINITION) === 0 || !occurrence.range) continue;
      const symbolKey = scopedSymbolKey(document, occurrence.symbol);
      if (nodeBySymbol.has(symbolKey)) continue;
      const info = infoBySymbol.get(symbolKey);
      const canonicalIdentity = canonicalScipIdentity(document, occurrence.symbol);
      const nodeId = stableId("node", canonicalIdentity);
      const location = nativeLocation(document.relativePath, occurrence.range);
      const node: CodeNode = {
        id: nodeId,
        kind: normalizeKind(info, occurrence.symbol),
        name: info?.displayName
          ?? documentedDisplayName(documentationSignatureLine(info), occurrence.symbol)
          ?? fallbackDisplayName(occurrence.symbol),
        canonicalIdentity,
        ...(document.language ? { language: document.language } : {}),
        location,
        ...(occurrence.enclosingRange
          ? { lexicalExtent: nativeLocation(document.relativePath, occurrence.enclosingRange) } : {}),
        ...(info?.signature ? { signature: info.signature } : {}),
      };
      nodeBySymbol.set(symbolKey, node);
      definitions.push({ symbol: occurrence.symbol, document, occurrence, nodeId });
    }
  }

  const baselineNodeByExactSymbol = new Map<string, CodeNode>();
  const baselineNodeByVersionlessPhpSymbol = new Map<string, CodeNode>();
  const baselineNodeById = new Map<string, CodeNode>();
  if (input.baselineContext) {
    for (const node of input.baselineContext.nodes) {
      baselineNodeById.set(node.id, node);
      const sym = baselineSymbolFromCanonicalIdentity(node);
      if (sym.exactSymbol && !baselineNodeByExactSymbol.has(sym.exactSymbol)) {
        baselineNodeByExactSymbol.set(sym.exactSymbol, node);
      }
      if (sym.versionlessPhpSymbol && !baselineNodeByVersionlessPhpSymbol.has(sym.versionlessPhpSymbol)) {
        baselineNodeByVersionlessPhpSymbol.set(sym.versionlessPhpSymbol, node);
      }
    }
  }
  const resolveDefinedNode = (document: ScipDocument, symbol: string): CodeNode | undefined => {
    const fresh = nodeBySymbol.get(scopedSymbolKey(document, symbol));
    if (fresh) return fresh;
    if (symbol.startsWith("local ")) return undefined;
    const exact = baselineNodeByExactSymbol.get(symbol);
    if (exact) return exact;
    const versionless = versionlessPhpScipSymbol(symbol);
    return versionless ? baselineNodeByVersionlessPhpSymbol.get(versionless) : undefined;
  };

  const externalInfoBySymbol = new Map(input.index.externalSymbols.map((info) => [info.symbol, info]));
  const externalNodeBySymbol = new Map<string, CodeNode>();
  for (const document of input.index.documents) {
    for (const occurrence of document.occurrences) {
      if ((occurrence.symbolRoles & SCIP_ROLE_DEFINITION) !== 0) continue;
      if (resolveDefinedNode(document, occurrence.symbol)) continue;
      if (externalNodeBySymbol.has(occurrence.symbol)) continue;
      if (occurrence.symbol.startsWith("local ")) continue;
      const info = externalInfoBySymbol.get(occurrence.symbol);
      const canonicalIdentity = `scip-external:${occurrence.symbol}`;
      externalNodeBySymbol.set(occurrence.symbol, {
        id: stableId("node", canonicalIdentity),
        kind: normalizeKind(info, occurrence.symbol),
        name: info?.displayName
          ?? documentedDisplayName(documentationSignatureLine(info), occurrence.symbol)
          ?? fallbackDisplayName(occurrence.symbol),
        canonicalIdentity,
        ...(info?.signature ? { signature: info.signature } : {}),
        provenance: [{ providerId, fidelity: "semantic-reference", freshness: "fresh" }],
      });
    }
  }

  const definitionsByDocument = new Map<ScipDocument, DefinitionRecord[]>();
  for (const definition of definitions) {
    const items = definitionsByDocument.get(definition.document) ?? [];
    items.push(definition);
    definitionsByDocument.set(definition.document, items);
  }

  const registrationNodes: CodeNode[] = [];
  const registrationCallsByDocument = new Map<ScipDocument, Map<string, RegistrationCallSite>>();
  const registrationContainments: SourceRegistrations["containments"] = [];
  for (const document of input.index.documents) {
    const source = input.sourceTextByPath?.get(document.relativePath);
    if (!source) continue;
    const registrations = sourceRegistrationNodes(
      document,
      source,
      providerId,
      [...nodeBySymbol.values()],
    );
    registrationNodes.push(...registrations.nodes);
    registrationCallsByDocument.set(document, registrations.callSites);
    registrationContainments.push(...registrations.containments);
  }

  // PHP SCIP gives reliable symbol and reference positions, but not the
  // enclosing lexical ranges that the generic SCIP ownership path uses.
  // Pair a named PHP AST function/method with a native SCIP definition ONLY
  // when the name token matches the same file and source position. Anonymous
  // scopes are barriers: never credit their calls to an outer method.
  const phpOwnersByDocument = new Map<ScipDocument, Array<{
    range: ScipRange; ownerId: string | undefined;
  }>>();
  const phpClosureContainersByDocument = new Map<ScipDocument, Array<{
    range: ScipRange; ownerId: string | undefined;
  }>>();
  const phpInitializerOwnersByDocument = new Map<ScipDocument, Array<{
    range: ScipRange; ownerId: string;
  }>>();
  const phpMethodsByQualifiedName = new Map<string, string | null>();
  // Separate structural evidence from the existing native call resolver.
  type DispatchMethod = { id: string | undefined; scope: ScipPhpLexicalScope };
  const phpDispatchMethods = new Map<string, Map<string, DispatchMethod | null>>();
  const phpDispatchClasses = new Map<string, { scope: ScipPhpLexicalScope; location: CodeSourceLocation; kind: ScipPhpLexicalScope["classKind"] } | null>();
  const phpClassNodes = new Map<string, string | null>();
  const phpClassAncestors = new Map<string, readonly { className: string; relation: "extends" | "implements" | "trait" }[]>();
  const phpDocVirtualMethods = new Map<string, {
    className: string; methodName: string; classId: string; isStatic: boolean;
  }>();
  const phpVirtualByQualifiedName = new Map<string, string | null>();
  const phpFileConstantSites = new Map<ScipDocument, Set<string>>();
  const phpFileUnresolvedNativeSites = new Map<ScipDocument, Set<string>>();
  const tokenKey = (range: ScipRange): string => [range.startLine, range.startCharacter, range.endLine, range.endCharacter].join(":");
  const phpConstantNodeIds = new Set<string>();
  const phpConstantOwners = new Map<string, string>();
  const phpConcreteMethodFlags = new Map<string, { isStatic: boolean; isConcretePublic: boolean }>();
  const phpUnresolvedSites = new Map<string, { name: string; document: ScipDocument; range: ScipRange }>();
  const siteKey = (document: ScipDocument, range: ScipRange, name: string): string =>
    [document.relativePath, range.startLine, range.startCharacter, name.toLowerCase()].join(":");
  const phpTypedCalls: Array<{ document: ScipDocument; ownerId: string; call: ScipPhpTypedMethodCall }> = [];
  const phpFileCalls: Array<{ document: ScipDocument; call: ScipPhpTypedMethodCall }> = [];
  const phpFileInstantiations: Array<{
    document: ScipDocument; className: string; nameRange: readonly [number, number, number, number];
  }> = [];
  const phpPropertiesByQualifiedName = new Map<string, string | null>();
  const phpTypedPropertyAccesses: Array<{
    document: ScipDocument; ownerId: string; access: ScipPhpTypedPropertyAccess;
  }> = [];
  const phpSyntheticFileNodes = new Map<string, CodeNode>();
  const phpAnonymousNodes = new Map<string, CodeNode>();
  const phpAnonymousScopes: Array<{ document: ScipDocument; ownerId: string; range: ScipRange }> = [];
  const resolvedPhpSites = new Set<string>();
  const qualifiedMethodKey = (className: string, methodName: string): string =>
    className.replace(/^\\+/, "").toLowerCase() + "::" + methodName.toLowerCase();
  if (input.phpLexicalScopes) {
    for (const document of input.index.documents) {
      const scopes = input.phpLexicalScopes.get(document.relativePath);
      if (!scopes?.length) continue;
      const documentDefinitions = definitionsByDocument.get(document) ?? [];
      const owners = scopes.map((scope) => {
        const extent = tupleRange(scope.range);
        if (scope.type === "file") {
          phpFileConstantSites.set(document, new Set((scope.fileConstantReads ?? []).map(range => tokenKey(tupleRange(range)))));
          const typedSites = new Set((scope.calls ?? []).map(call => tokenKey(tupleRange(call.nameRange))));
          phpFileUnresolvedNativeSites.set(document, new Set((scope.unresolvedCalls ?? [])
            .map(call => tokenKey(tupleRange(call.nameRange))).filter(key => !typedSites.has(key))));
          for (const call of scope.calls ?? []) phpFileCalls.push({ document, call });
          for (const instantiation of scope.instantiations ?? []) {
            phpFileInstantiations.push({ document, ...instantiation });
          }
          for (const call of scope.unresolvedCalls ?? []) {
            const range = tupleRange(call.nameRange);
            phpUnresolvedSites.set(siteKey(document, range, call.name), { name: call.name, document, range });
          }
          return null;
        }
        if (scope.type === "class" && scope.className && scope.nameRange) {
          const classKey = scope.className.toLowerCase();
          const token = tupleRange(scope.nameRange);
          const matches = documentDefinitions.filter((definition) => {
            const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
            const position = definition.occurrence.range;
            // Native scip-php can omit the class kind. The exact SCIP class
            // descriptor plus the AST name token is still sufficient proof;
            // a same-named non-class symbol must never pass this check.
            const descriptor = definition.symbol.split(" ").at(-1)?.replaceAll("\\", "/");
            const qualifiedClass = scope.className!.replaceAll("\\", "/") + "#";
            const nativeClass = descriptor === qualifiedClass || descriptor?.endsWith("/" + qualifiedClass);
            return node && position && (["class", "interface", "type", "enum"].includes(node.kind)
              || (node.kind === "unknown" && definition.symbol.startsWith("scip-php ") && nativeClass))
              && position.startLine === token.startLine && position.startCharacter === token.startCharacter
              && position.endLine === token.endLine && position.endCharacter === token.endCharacter;
          });
          phpClassNodes.set(classKey, matches.length === 1 ? matches[0]!.nodeId : null);
          phpClassAncestors.set(classKey, scope.ancestors ?? []);
          const classId = matches.length === 1 ? matches[0]!.nodeId : undefined;
          const nativeKind = matches.length === 1 ? nodeBySymbol.get(scopedSymbolKey(document, matches[0]!.symbol))?.kind : undefined;
          phpDispatchClasses.set(classKey, classId && !phpDispatchClasses.has(classKey) ? {
            scope, location: nativeLocation(document.relativePath, token),
            kind: scope.classKind ?? (nativeKind === "class" || nativeKind === "interface" ? nativeKind : undefined),
          } : null);
          const classDescriptor = matches[0]?.symbol.split(" ").at(-1)?.replaceAll("\\", "/");
          const exactClass = scope.className.replaceAll("\\", "/") + "#";
          if (classId && (classDescriptor === exactClass || classDescriptor?.endsWith("/" + exactClass))) {
            // A member initializer has no executable lexical owner. Associate
            // it only with a unique SCIP definition at the exact AST name
            // token; never substitute the surrounding class as the owner.
            for (const member of [...(scope.constantDefinitions ?? []), ...(scope.propertyDefinitions ?? [])]) {
              if (!member.valueRange) continue;
              const name = tupleRange(member.nameRange);
              const value = tupleRange(member.valueRange);
              if (!rangeContains(extent, value) || !rangeContains(extent, name)
                || !rangeContains({ ...extent, startLine: name.endLine, startCharacter: name.endCharacter }, value)) {
                continue;
              }
              const isProperty = !("kind" in member);
              const aligned = documentDefinitions.filter((definition) => {
                const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
                const position = definition.occurrence.range;
                return node && position && position.startLine === name.startLine
                  && position.startCharacter === name.startCharacter
                  && position.endLine === name.endLine && position.endCharacter === name.endCharacter
                  && node.name.replace(/^\$/, "").toLowerCase() === member.name.toLowerCase()
                  && (isProperty ? ["property", "variable", "unknown"].includes(node.kind)
                    : ["variable", "property", "unknown"].includes(node.kind));
              });
              if (aligned.length !== 1) continue;
              const owners = phpInitializerOwnersByDocument.get(document) ?? [];
              owners.push({ range: value, ownerId: aligned[0]!.nodeId });
              phpInitializerOwnersByDocument.set(document, owners);
            }
          }
          if (classId) for (const constant of scope.constantDefinitions ?? []) {
            const location = tupleRange(constant.nameRange);
            const definitions = documentDefinitions.filter((definition) => {
              const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
              const position = definition.occurrence.range;
              return node && position && node.name.toLowerCase() === constant.name.toLowerCase()
                && position.startLine === location.startLine
                && position.startCharacter === location.startCharacter;
            });
            if (definitions.length !== 1) continue;
            const id = definitions[0]!.nodeId;
            const node = nodeBySymbol.get(scopedSymbolKey(document, definitions[0]!.symbol));
            if (!node) continue;
            if (node.kind === "unknown") {
              node.kind = constant.kind === "constant" ? "variable" : "property";
            }
            phpConstantNodeIds.add(id);
            phpConstantOwners.set(id, classId);
          }
          if (classId) for (const declaration of scope.docMethods ?? []) {
            // Require one PHPDoc declaration and one SCIP definition at the
            // exact name token. A same-named method elsewhere is not evidence.
            if (scope.docMethods?.filter((entry) =>
              entry.name.toLowerCase() === declaration.name.toLowerCase()).length !== 1) continue;
            const position = tupleRange(declaration.nameRange);
            const virtual = documentDefinitions.filter((definition) => {
              const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
              const range = definition.occurrence.range;
              return node?.kind === "method" && node.name.toLowerCase() === declaration.name.toLowerCase()
                && range?.startLine === position.startLine
                && range.startCharacter === position.startCharacter;
            });
            if (virtual.length !== 1) continue;
            const nodeId = virtual[0]!.nodeId;
            phpDocVirtualMethods.set(nodeId, {
              className: scope.className, methodName: declaration.name, classId, isStatic: declaration.isStatic,
            });
            const key = qualifiedMethodKey(scope.className, declaration.name);
            const previous = phpVirtualByQualifiedName.get(key);
            phpVirtualByQualifiedName.set(key, previous === undefined || previous === nodeId ? nodeId : null);
            const node = nodeBySymbol.get(scopedSymbolKey(document, virtual[0]!.symbol));
            if (node) node.signature = node.signature
              ? node.signature + " [PHPDoc @method virtual declaration]"
              : "PHPDoc @method virtual declaration (not an executable method)";
          }
          for (const property of scope.propertyDefinitions ?? []) {
            const token = tupleRange(property.nameRange);
            const matches = documentDefinitions.filter((definition) => {
              const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
              const position = definition.occurrence.range;
              return node && position && ["property", "variable", "unknown"].includes(node.kind)
                && node.name.replace(/^\$/, "").toLowerCase() === property.name.toLowerCase()
                && position.startLine === token.startLine && position.startCharacter === token.startCharacter;
            });
            const qualified = qualifiedMethodKey(scope.className, property.name);
            const previous = phpPropertiesByQualifiedName.get(qualified);
            const current = matches.length === 1 ? matches[0]!.nodeId : null;
            phpPropertiesByQualifiedName.set(qualified,
              previous === undefined ? current : previous === current ? current : null);
          }
          return null;
        }
        if (scope.type === "anonymous" || !scope.nameRange || !scope.name) {
          let ownerId: string | undefined;
          if (scope.type === "anonymous") {
            const canonicalIdentity = "php-anonymous:" + [
              document.relativePath, extent.startLine, extent.startCharacter,
              extent.endLine, extent.endCharacter,
            ].join(":");
            ownerId = stableId("node", canonicalIdentity);
            phpAnonymousNodes.set(ownerId, {
              id: ownerId, kind: "function",
              name: "closure@" + (extent.startLine + 1) + ":" + (extent.startCharacter + 1),
              canonicalIdentity, language: "php",
              location: nativeLocation(document.relativePath, extent),
              lexicalExtent: nativeLocation(document.relativePath, extent),
              signature: "PHP AST anonymous lexical function",
              provenance: [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }],
            });
            phpAnonymousScopes.push({ document, ownerId, range: extent });
            for (const call of scope.calls ?? []) {
              if (rangeContains(extent, tupleRange(call.nameRange))) {
                phpTypedCalls.push({ document, ownerId, call });
              }
            }
          }
          for (const call of scope.unresolvedCalls ?? []) {
            const range = tupleRange(call.nameRange);
            if (rangeContains(extent, range)) phpUnresolvedSites.set(siteKey(document, range, call.name),
              { name: call.name, document, range });
          }
          return { range: extent, ownerId };
        }
        const nameRange = tupleRange(scope.nameRange);
        const candidates = documentDefinitions.filter((definition) => {
          const definitionRange = definition.occurrence.range;
          const node = nodeBySymbol.get(scopedSymbolKey(document, definition.symbol));
          return definitionRange && node
            && (node.kind === "method" || node.kind === "function" || node.kind === "constructor")
            && definitionRange.startLine === nameRange.startLine
            && definitionRange.startCharacter === nameRange.startCharacter
            && rangeContains(nameRange, definitionRange)
            && node.name.toLowerCase() === scope.name!.toLowerCase();
        });
        const ownerId = candidates.length === 1 ? candidates[0]!.nodeId : undefined;
        if (scope.type === "method" && scope.className) {
          const classKey = scope.className.replace(/^\\+/, "").toLowerCase();
          const methodKey = scope.name.toLowerCase();
          let methods = phpDispatchMethods.get(classKey);
          if (!methods) phpDispatchMethods.set(classKey, methods = new Map());
          // Unmatched or duplicate AST declarations must block inheritance fallback.
          methods.set(methodKey, methods.has(methodKey) ? null : { id: ownerId, scope });
        }
        if (ownerId && scope.type === "method"
          && scope.isStatic !== undefined && scope.isConcretePublic !== undefined) {
          phpConcreteMethodFlags.set(ownerId, {
            isStatic: scope.isStatic, isConcretePublic: scope.isConcretePublic,
          });
        }
        if (ownerId && scope.type === "method" && scope.className) {
          const key = qualifiedMethodKey(scope.className, scope.name);
          const previous = phpMethodsByQualifiedName.get(key);
          phpMethodsByQualifiedName.set(key, previous === undefined ? ownerId : previous === ownerId ? ownerId : null);
        }
        if (ownerId && scope.propertyAccesses) {
          for (const access of scope.propertyAccesses) {
            if (rangeContains(extent, tupleRange(access.nameRange))) {
              phpTypedPropertyAccesses.push({ document, ownerId, access });
            }
          }
        }
        if (ownerId && scope.calls) {
          for (const call of scope.calls) {
            if (rangeContains(extent, tupleRange(call.nameRange))) {
              phpTypedCalls.push({ document, ownerId, call });
            }
          }
        }
        for (const call of scope.unresolvedCalls ?? []) {
          const range = tupleRange(call.nameRange);
          if (rangeContains(extent, range)) phpUnresolvedSites.set(siteKey(document, range, call.name),
            { name: call.name, document, range });
        }
        return { range: extent, ownerId };
      }).filter((scope): scope is { range: ScipRange; ownerId: string | undefined } => Boolean(scope))
        .sort((left, right) => rangeSpan(left.range) - rangeSpan(right.range));
      phpOwnersByDocument.set(document, owners);
      if (scopes.some(scope => scope.type === "anonymous")) {
        // Named classes are containment barriers, but do not change existing
        // native call-site ownership resolution.
        phpClosureContainersByDocument.set(document, [...owners, ...scopes
          .filter(scope => scope.type === "class")
          .map(scope => ({ range: tupleRange(scope.range), ownerId: undefined }))]);
      }
    }
  }

  const reparsedPhpClassKeys = new Set<string>(phpClassNodes.keys());
  const reparsedPhpDispatchClassKeys = new Set<string>(phpDispatchClasses.keys());
  const reparsedPhpDocVirtualMethodIds = new Set<string>(phpDocVirtualMethods.keys());
  if (input.baselineContext && input.phpLexicalScopes) {
    if (input.phpBaselineAncestorScopes?.size) {
      const baselineNodesByPath = new Map<string, CodeNode[]>();
      for (const node of input.baselineContext.nodes) {
        const path = node.location?.path;
        if (!path || !input.phpBaselineAncestorScopes.has(path)) continue;
        const bucket = baselineNodesByPath.get(path) ?? [];
        bucket.push(node);
        baselineNodesByPath.set(path, bucket);
      }
      for (const [path, scopes] of input.phpBaselineAncestorScopes) {
        const pathNodes = baselineNodesByPath.get(path);
        if (!pathNodes?.length) continue;
        for (const scope of scopes) {
          if (scope.type === "class" && scope.className && scope.nameRange) {
            const classKey = scope.className.toLowerCase();
            if (reparsedPhpClassKeys.has(classKey)) continue;
            const token = tupleRange(scope.nameRange);
            const matches = pathNodes.filter((node) => {
              const loc = node.location;
              const sym = baselineSymbolFromCanonicalIdentity(node);
              const parsed = parsePhpBaselineDescriptor(sym.versionlessPhpSymbol ?? sym.exactSymbol ?? "");
              return loc && parsed?.kind === "class"
                && parsed.className.toLowerCase() === classKey
                && loc.startLine === token.startLine + 1 && loc.startColumn === token.startCharacter + 1
                && loc.endLine === token.endLine + 1 && loc.endColumn === token.endCharacter + 1;
            });
            const classId = matches.length === 1 ? matches[0]!.id : undefined;
            if (!phpClassNodes.has(classKey)) phpClassNodes.set(classKey, classId ?? null);
            if (!phpClassAncestors.has(classKey)) phpClassAncestors.set(classKey, scope.ancestors ?? []);
            const nativeKind = matches.length === 1 ? matches[0]!.kind : undefined;
            if (!phpDispatchClasses.has(classKey)) {
              phpDispatchClasses.set(classKey, classId ? {
                scope, location: nativeLocation(path, token),
                kind: scope.classKind ?? (nativeKind === "class" || nativeKind === "interface" ? nativeKind : undefined),
              } : null);
            }
            if (classId) {
              for (const constant of scope.constantDefinitions ?? []) {
                const loc = tupleRange(constant.nameRange);
                const matched = pathNodes.filter((node) =>
                  node.name.toLowerCase() === constant.name.toLowerCase()
                  && node.location?.startLine === loc.startLine + 1
                  && node.location?.startColumn === loc.startCharacter + 1);
                if (matched.length === 1) phpConstantNodeIds.add(matched[0]!.id);
              }
              for (const declaration of scope.docMethods ?? []) {
                if (scope.docMethods?.filter((entry) =>
                  entry.name.toLowerCase() === declaration.name.toLowerCase()).length !== 1) continue;
                const pos = tupleRange(declaration.nameRange);
                const virtual = pathNodes.filter((node) =>
                  node.kind === "method" && node.name.toLowerCase() === declaration.name.toLowerCase()
                  && node.location?.startLine === pos.startLine + 1
                  && node.location?.startColumn === pos.startCharacter + 1);
                if (virtual.length !== 1) continue;
                const nodeId = virtual[0]!.id;
                if (!phpDocVirtualMethods.has(nodeId)) {
                  phpDocVirtualMethods.set(nodeId, {
                    className: scope.className, methodName: declaration.name, classId, isStatic: declaration.isStatic,
                  });
                }
                const key = qualifiedMethodKey(scope.className, declaration.name);
                const previous = phpVirtualByQualifiedName.get(key);
                phpVirtualByQualifiedName.set(key, previous === undefined || previous === nodeId ? nodeId : null);
              }
            }
          } else if (scope.type === "method" && scope.className && scope.name && scope.nameRange) {
            const classKey = scope.className.replace(/^\\+/, "").toLowerCase();
            if (reparsedPhpDispatchClassKeys.has(classKey)) continue;
            const nameRange = tupleRange(scope.nameRange);
            const candidates = pathNodes.filter((node) =>
              (node.kind === "method" || node.kind === "function" || node.kind === "constructor")
              && node.location?.startLine === nameRange.startLine + 1
              && node.location?.startColumn === nameRange.startCharacter + 1
              && node.name.toLowerCase() === scope.name!.toLowerCase());
            const ownerId = candidates.length === 1 ? candidates[0]!.id : undefined;
            const methodKey = scope.name.toLowerCase();
            let methods = phpDispatchMethods.get(classKey);
            if (!methods) phpDispatchMethods.set(classKey, methods = new Map());
            methods.set(methodKey, methods.has(methodKey) ? null : { id: ownerId, scope });
            if (ownerId && scope.isStatic !== undefined && scope.isConcretePublic !== undefined) {
              phpConcreteMethodFlags.set(ownerId, {
                isStatic: scope.isStatic, isConcretePublic: scope.isConcretePublic,
              });
            }
            if (ownerId) {
              const key = qualifiedMethodKey(scope.className, scope.name);
              const previous = phpMethodsByQualifiedName.get(key);
              phpMethodsByQualifiedName.set(key, previous === undefined ? ownerId : previous === ownerId ? ownerId : null);
            }
          }
        }
      }
    }

    // Populate remaining untouched PHP class, method, property, constant, and hierarchy maps
    // from baseline nodes & relations so cross-file AST/SCIP resolution matches full indexing.
    const baselineClassById = new Map<string, string>();
    const baselineContainedInClass = new Set<string>();
    for (const rel of input.baselineContext.relations) {
      if (rel.kind === "contains") baselineContainedInClass.add(rel.to);
    }
    const baselineClasses = new Map<string, string | null>();
    const baselineMethods = new Map<string, string | null>();
    const baselineProperties = new Map<string, string | null>();
    const recordUnique = (map: Map<string, string | null>, key: string, id: string) => {
      const prev = map.get(key);
      map.set(key, prev === undefined ? id : prev === id ? id : null);
    };
    for (const node of input.baselineContext.nodes) {
      const sym = baselineSymbolFromCanonicalIdentity(node);
      const parsed = parsePhpBaselineDescriptor(sym.versionlessPhpSymbol ?? sym.exactSymbol ?? "");
      if (!parsed) continue;
      if (parsed.kind === "class") {
        const classKey = parsed.className.toLowerCase();
        baselineClassById.set(node.id, parsed.className);
        if (!phpClassNodes.has(classKey)) recordUnique(baselineClasses, classKey, node.id);
      } else if (parsed.kind === "method") {
        if (node.kind === "method" || node.kind === "constructor") {
          const key = qualifiedMethodKey(parsed.className, parsed.memberName);
          const isVirtualDoc = Boolean(
            node.signature?.includes("[PHPDoc @method virtual declaration]")
            || node.signature?.startsWith("PHPDoc @method virtual declaration"),
          );
          if (isVirtualDoc) {
            if (!phpVirtualByQualifiedName.has(key)) {
              const prev = phpVirtualByQualifiedName.get(key);
              phpVirtualByQualifiedName.set(key, prev === undefined || prev === node.id ? node.id : null);
            }
          } else if (!phpMethodsByQualifiedName.has(key)) {
            recordUnique(baselineMethods, key, node.id);
          }
        }
      } else if (parsed.kind === "property") {
        if (node.kind === "property" || node.kind === "variable" || node.kind === "unknown") {
          const key = qualifiedMethodKey(parsed.className, parsed.memberName);
          if (!phpPropertiesByQualifiedName.has(key)) recordUnique(baselineProperties, key, node.id);
        }
      } else if (parsed.kind === "constant") {
        if ((node.kind === "variable" || node.kind === "property") && baselineContainedInClass.has(node.id)) {
          phpConstantNodeIds.add(node.id);
        }
      }
    }
    for (const [k, v] of baselineClasses) phpClassNodes.set(k, v);
    for (const [k, v] of baselineMethods) phpMethodsByQualifiedName.set(k, v);
    for (const [k, v] of baselineProperties) phpPropertiesByQualifiedName.set(k, v);

    const baselineAncestorsByClass = new Map<string, Array<{ className: string; relation: "extends" | "implements" | "trait" }>>();
    for (const rel of input.baselineContext.relations) {
      if (rel.kind !== "extends" && rel.kind !== "implements" && rel.kind !== "depends_on") continue;
      const fromClass = baselineClassById.get(rel.from);
      const toClass = baselineClassById.get(rel.to);
      if (!fromClass || !toClass) continue;
      const fromKey = fromClass.toLowerCase();
      if (phpClassAncestors.has(fromKey)) continue;
      const list = baselineAncestorsByClass.get(fromKey) ?? [];
      list.push({
        className: toClass,
        relation: rel.kind === "implements" ? "implements" : rel.kind === "extends" ? "extends" : "trait",
      });
      baselineAncestorsByClass.set(fromKey, list);
    }
    for (const [k, v] of baselineAncestorsByClass) phpClassAncestors.set(k, v);
  }

  const relations = new Map<string, PendingRelation>();
  for (const anonymous of phpAnonymousScopes) {
    const parent = immediateLexicalContainer(phpClosureContainersByDocument.get(anonymous.document) ?? [], anonymous.range);
    if (parent?.ownerId && parent.ownerId !== anonymous.ownerId) {
      addRelation(relations, parent.ownerId, anonymous.ownerId, "contains", 1,
        [{ location: nativeLocation(anonymous.document.relativePath, anonymous.range), label: PHP_AST_CLOSURE_OWNER_EVIDENCE }],
        [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
    }
  }
  for (const [id, classId] of phpConstantOwners) {
    addRelation(relations, classId, id, "contains");
  }
  // PHPDoc methods are documentation members of the class, not file functions.
  for (const [nodeId, declaration] of phpDocVirtualMethods) {
    addRelation(relations, declaration.classId, nodeId, "contains", 1,
      undefined, [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
  }
  for (const [className, ancestors] of phpClassAncestors) {
    if (input.baselineContext && !reparsedPhpClassKeys.has(className)) continue;
    const child = phpClassNodes.get(className);
    if (!child) continue;
    for (const ancestor of ancestors) {
      const parent = phpClassNodes.get(ancestor.className.toLowerCase());
      if (!parent || parent === child) continue;
      addRelation(relations, child, parent,
        ancestor.relation === "implements" ? "implements" : ancestor.relation === "extends" ? "extends" : "depends_on",
        1, undefined, [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
    }
  }
  const visibility = (method: DispatchMethod) => method.scope.visibility
    ?? (method.scope.isConcretePublic === true ? "public" : undefined);
  // A unique class-only chain is sufficient for inherited method lookup. Trait
  // adaptations are not represented here; fail closed instead of guessing.
  function classMethod(className: string, name: string): { method: DispatchMethod; declaringClass: string } | undefined {
    const visited = new Set<string>();
    let current = className;
    while (!visited.has(current) && visited.size < 24) {
      visited.add(current);
      const declaration = phpDispatchClasses.get(current);
      if (!declaration || (declaration.kind !== "class"
        && !(current === className && declaration.kind === "enum"))) return undefined;
      const methods = phpDispatchMethods.get(current);
      if (methods?.has(name)) {
        const method = methods.get(name);
        return method?.id ? { method, declaringClass: current } : undefined;
      }
      // Enums may implement interfaces directly, but cannot inherit a class.
      if (declaration.kind === "enum") return undefined;
      const ancestors = declaration.scope.ancestors ?? [];
      if (ancestors.some(entry => entry.relation === "trait")) return undefined;
      const parents = ancestors.filter(entry => entry.relation === "extends");
      if (parents.length !== 1) return undefined;
      current = parents[0]!.className.toLowerCase();
    }
    return undefined;
  }
  const hierarchyProvenance = [{ providerId: "questboard-php-ast", fidelity: "syntax" as const, freshness: "fresh" as const }];
  for (const [className, declaration] of phpDispatchClasses) {
    if (input.baselineContext && !reparsedPhpDispatchClassKeys.has(className)) continue;
    if (!declaration || (declaration.kind !== "class" && declaration.kind !== "enum")) continue;
    const ancestors = declaration.scope.ancestors ?? [];
    const parents = declaration.kind === "class" ? ancestors.filter(entry => entry.relation === "extends") : [];
    if (parents.length === 1) for (const [name, method] of phpDispatchMethods.get(className) ?? []) {
      if (!method?.id || name === "__construct" || name === "__destruct") continue;
      const parent = classMethod(parents[0]!.className.toLowerCase(), name)?.method;
      const childVisibility = visibility(method);
      if (!parent?.id || !childVisibility || childVisibility === "private"
        || !visibility(parent) || visibility(parent) === "private"
        || (visibility(parent) === "public" && childVisibility !== "public")
        || method.scope.isStatic === undefined || method.scope.isStatic !== parent.scope.isStatic) continue;
      addRelation(relations, method.id, parent.id, "overrides", 1, undefined, hierarchyProvenance);
    }
    // Interface contracts may be inherited from another interface. Associate
    // the actual declaring method, not a fabricated method on the child class.
    const contracts = ancestors.filter(entry => entry.relation === "implements")
      .map(entry => ({ name: entry.className.toLowerCase(), depth: 0, declaredOn: className, traitBarrier: false }));
    // A contextual binding on a shared base cannot be followed through all
    // overrides. Recover direct declarations on actual descendants of the
    // implementing class using the verified class chain, not method names.
    if (phpDispatchMethods.get(className)?.size) {
      const seenClasses = new Set([className]);
      let nextParents = parents;
      let traitBarrier = false;
      while (nextParents.length === 1 && seenClasses.size < 24) {
        const parentName = nextParents[0]!.className.toLowerCase();
        if (seenClasses.has(parentName)) break;
        seenClasses.add(parentName);
        const parent = phpDispatchClasses.get(parentName);
        if (!parent || parent.kind !== "class") break;
        const entries = parent.scope.ancestors ?? [];
        for (const entry of entries) if (entry.relation === "implements") {
          contracts.push({ name: entry.className.toLowerCase(), depth: 0, declaredOn: parentName, traitBarrier });
        }
        traitBarrier ||= entries.some(entry => entry.relation === "trait");
        nextParents = entries.filter(entry => entry.relation === "extends");
      }
    }
    const visited = new Set<string>();
    for (let cursor = 0; cursor < contracts.length; cursor++) {
      const contract = contracts[cursor]!;
      if (visited.has(contract.name) || contract.depth >= 24) continue;
      visited.add(contract.name);
      const iface = phpDispatchClasses.get(contract.name);
      if (!iface || iface.kind !== "interface") continue;
      for (const [name, method] of phpDispatchMethods.get(contract.name) ?? []) {
        if (!method?.id || name === "__construct" || name === "__destruct" || visibility(method) !== "public") continue;
        if (contract.declaredOn !== className) {
          // A trait barrier can prevent a verified override path even when
          // the ancestor declares the method. The child's own public method
          // and inherited interface contract still prove a direct binding.
          if (!phpDispatchMethods.get(className)?.get(name)?.id
            || (!contract.traitBarrier && phpDispatchMethods.get(contract.declaredOn)?.get(name)?.id)) continue;
        }
        const implementation = classMethod(className, name);
        if (!implementation?.method.id
          || visibility(implementation.method) !== "public" || method.scope.isStatic === undefined
          || implementation.method.scope.isStatic !== method.scope.isStatic) continue;
        const inherited = implementation.declaringClass !== className;
        // A directly declared abstract method is a contract navigation bridge,
        // not a confirmed call. Inherited bindings still require a concrete method.
        if (inherited && implementation.method.scope.isConcretePublic !== true) continue;
        addRelation(relations, implementation.method.id, method.id, "implements", 1,
          [{ location: declaration.location, label: inherited ? PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE : PHP_AST_DIRECT_IMPLEMENTATION_EVIDENCE,
            ...(inherited ? { receiverClass: declaration.scope.className! } : {}) }], hierarchyProvenance);
      }
      for (const parent of iface.scope.ancestors ?? []) if (parent.relation === "extends") {
        contracts.push({ name: parent.className.toLowerCase(), depth: contract.depth + 1, declaredOn: contract.declaredOn, traitBarrier: contract.traitBarrier });
      }
    }
  }
  for (const containment of registrationContainments) {
    addRelation(relations, containment.from, containment.to, "contains", 1,
      [{ location: containment.location, label: "AST verified inline callback lexical scope" }],
      [{ providerId, fidelity: "syntax", freshness: "fresh" }]);
  }
  // A PHPDoc facade may name an inherited executable method. Redirect calls
  // only when the AST hierarchy yields exactly one real SCIP method definition.
  const phpDocImplementationById = new Map<string, string>();
  for (const [virtualId, declaration] of phpDocVirtualMethods) {
    const implementation = verifiedPhpMethodTarget(declaration.className, declaration.methodName);
    const flags = implementation ? phpConcreteMethodFlags.get(implementation) : undefined;
    if (implementation && implementation !== virtualId && flags?.isConcretePublic
      && flags.isStatic === declaration.isStatic) {
      phpDocImplementationById.set(virtualId, implementation);
      if (!input.baselineContext || reparsedPhpDocVirtualMethodIds.has(virtualId)) {
        addRelation(relations, virtualId, implementation, "depends_on", 1,
          undefined, [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
      }
    }
  }
  function verifiedPhpCallTarget(call: ScipPhpTypedMethodCall): string | undefined {
    const concrete = verifiedPhpMethodTarget(call.className, call.name);
    if (concrete) return concrete;
    // No guessing through dynamic receivers, duplicate declarations or ancestor
    // ambiguity. A direct, exact class PHPDoc declaration is a virtual target,
    // not an executable implementation.
    const classKey = call.className.replace(/^\\+/, "").toLowerCase();
    const classId = phpClassNodes.get(classKey);
    if (!call.callStyle || !classId) return undefined;
    const key = qualifiedMethodKey(call.className, call.name);
    const id = phpVirtualByQualifiedName.get(key);
    const declaration = id ? phpDocVirtualMethods.get(id) : undefined;
    if (!id || !declaration || declaration.classId !== classId
      || declaration.isStatic !== (call.callStyle === "static")) return undefined;
    // A failed concrete lookup may mean ambiguity, rather than absence.
    // Do not hide that ambiguity by switching to a documentation declaration.
    const visited = new Set<string>();
    let frontier = [classKey];
    for (let depth = 0; depth < 24 && frontier.length; depth++) {
      const next: string[] = [];
      for (const current of frontier) {
        if (visited.has(current)) continue;
        visited.add(current);
        if (phpMethodsByQualifiedName.has(qualifiedMethodKey(current, call.name))) return undefined;
        next.push(...(phpClassAncestors.get(current) ?? []).map(entry => entry.className.toLowerCase()));
      }
      frontier = next;
    }
    return frontier.length ? undefined : id;
  }
  const nativeReferenceCounts = new Map<string, number>();
  for (const node of nodeBySymbol.values()) nativeReferenceCounts.set(node.canonicalIdentity, 0);
  for (const node of externalNodeBySymbol.values()) nativeReferenceCounts.set(node.canonicalIdentity, 0);
  // Count native references before owner/target/range filtering so a filtered
  // call is distinguishable from a provider that emitted no reference at all.
  for (const document of input.index.documents) {
    for (const occurrence of document.occurrences) {
      if ((occurrence.symbolRoles & SCIP_ROLE_DEFINITION) !== 0) continue;
      const targetNode = resolveDefinedNode(document, occurrence.symbol)
        ?? externalNodeBySymbol.get(occurrence.symbol);
      if (targetNode) nativeReferenceCounts.set(targetNode.canonicalIdentity,
        (nativeReferenceCounts.get(targetNode.canonicalIdentity) ?? 0) + 1);
    }
  }

  // SCIP carries explicit lexical ownership on SymbolInformation. Preserve it
  // as real code containment before adding usage relationships. When an
  // indexer omits enclosingSymbol, use the narrowest enclosing definition
  // range in the same document as conservative structural evidence.
  const directlyContained = new Set<string>([...phpDocVirtualMethods.keys(), ...phpConstantNodeIds]);
  for (const document of input.index.documents) {
    for (const info of document.symbols) {
      if (!info.enclosingSymbol) continue;
      const child = nodeBySymbol.get(scopedSymbolKey(document, info.symbol))?.id;
      if (child && phpDocVirtualMethods.has(child)) continue;
      const parent = resolveDefinedNode(document, info.enclosingSymbol)?.id;
      if (!child || !parent) continue;
      addRelation(relations, parent, child, "contains");
      directlyContained.add(child);
    }
  }

  // Pre-index definitions with enclosing ranges once per document, sorted by ascending
  // span so both containment and occurrence-owner resolution find the smallest enclosing
  // definition in a zero-allocation linear scan instead of re-filtering and sorting per site.
  const enclosingDefsByDocument = new Map<ScipDocument, readonly { nodeId: string; enclosingRange: ScipRange }[]>();
  for (const [doc, docDefs] of definitionsByDocument) {
    const sorted = docDefs
      .filter((def): def is typeof def & { occurrence: { enclosingRange: ScipRange } } => Boolean(def.occurrence.enclosingRange))
      .map((def) => ({ nodeId: def.nodeId, enclosingRange: def.occurrence.enclosingRange, span: rangeSpan(def.occurrence.enclosingRange) }))
      .sort((left, right) => left.span - right.span)
      .map(({ nodeId, enclosingRange }) => ({ nodeId, enclosingRange }));
    enclosingDefsByDocument.set(doc, sorted);
  }

  for (const definition of definitions) {
    if (directlyContained.has(definition.nodeId) || !definition.occurrence.range) continue;
    const targetRange = definition.occurrence.range;
    const enclosingDefs = enclosingDefsByDocument.get(definition.document) ?? [];
    let parentId: string | undefined;
    for (const candidate of enclosingDefs) {
      if (candidate.nodeId === definition.nodeId) continue;
      if (targetRange.startLine < candidate.enclosingRange.startLine
        || targetRange.startLine > candidate.enclosingRange.endLine) continue;
      if (rangeContains(candidate.enclosingRange, targetRange)) {
        parentId = candidate.nodeId;
        break;
      }
    }
    if (parentId) addRelation(relations, parentId, definition.nodeId, "contains");
  }

  // SCIP resolves an inherited static call to the *declaring* method.
  // Preserve the exact AST-verified receiver separately per call-site evidence;
  // never manufacture child method symbols or collapse receivers into a label.
  const phpReceiverBySite = new Map<string, { className: string; target: string }>();
  const ambiguousPhpReceiverSites = new Set<string>();
  const phpUnionTargetsBySite = new Map<string, Set<string>>();
  for (const { document, ownerId, call } of phpTypedCalls) {
    const target = verifiedPhpCallTarget(call);
    if (!target) continue;
    const key = siteKey(document, tupleRange(call.nameRange), call.name);
    if (call.evidenceSource === "native-union" || call.evidenceSource === "docblock-union") {
      const unionKey = ownerId + ":" + key;
      const targets = phpUnionTargetsBySite.get(unionKey) ?? new Set<string>();
      targets.add(target);
      phpUnionTargetsBySite.set(unionKey, targets);
    }
    const existing = phpReceiverBySite.get(key);
    if (existing && (existing.target !== target || existing.className !== call.className)) {
      ambiguousPhpReceiverSites.add(key);
    } else if (!existing) {
      phpReceiverBySite.set(key, { className: call.className, target });
    }
  }
  for (const key of ambiguousPhpReceiverSites) phpReceiverBySite.delete(key);

  for (const document of input.index.documents) {
    for (const info of document.symbols) {
      const from = nodeBySymbol.get(scopedSymbolKey(document, info.symbol))?.id;
      if (!from) continue;
      for (const relationship of info.relationships) {
        const to = resolveDefinedNode(document, relationship.symbol)?.id;
        if (!to) continue;
        if (relationship.isImplementation) addRelation(relations, from, to, "implements");
        if (relationship.isTypeDefinition) addRelation(relations, from, to, "references_type");
        if (relationship.isReference && !relationship.isImplementation) addRelation(relations, from, to, "depends_on");
        if (relationship.isDefinition) addRelation(relations, from, to, "depends_on");
      }
    }
  }

  for (const document of input.index.documents) {
    const enclosingDefs = enclosingDefsByDocument.get(document) ?? [];
    const source = input.sourceTextByPath?.get(document.relativePath);
    const lineStarts = source ? lineStartOffsets(source) : undefined;
    const fileNativeSites = phpFileUnresolvedNativeSites.get(document);
    const uniqueFileTargets = new Map<string, string | null>();
    if (fileNativeSites?.size) for (const occurrence of document.occurrences) {
      if ((occurrence.symbolRoles & (SCIP_ROLE_DEFINITION | SCIP_ROLE_IMPORT | SCIP_ROLE_WRITE)) !== 0 || !occurrence.range) continue;
      const key = tokenKey(occurrence.range);
      if (!fileNativeSites.has(key)) continue;
      const target = resolveDefinedNode(document, occurrence.symbol)
        ?? externalNodeBySymbol.get(occurrence.symbol);
      const id = target && ["method", "function"].includes(target.kind) ? target.id : null;
      uniqueFileTargets.set(key, uniqueFileTargets.has(key) && uniqueFileTargets.get(key) !== id ? null : id);
    }
    for (const occurrence of document.occurrences) {
      if ((occurrence.symbolRoles & SCIP_ROLE_DEFINITION) !== 0 || !occurrence.range) continue;
      const targetNode = resolveDefinedNode(document, occurrence.symbol)
        ?? externalNodeBySymbol.get(occurrence.symbol);
      const target = targetNode?.id;
      if (!target) continue;
      const occurrenceStart = lineStarts?.[occurrence.range.startLine];
      const occurrenceEnd = lineStarts?.[occurrence.range.endLine];
      const registrationCall = occurrenceStart !== undefined && occurrenceEnd !== undefined
        ? registrationCallsByDocument.get(document)?.get(`${occurrenceStart + occurrence.range.startCharacter}:${occurrenceEnd + occurrence.range.endCharacter}`)
        : undefined;
      if (registrationCall) {
        addRelation(relations, registrationCall.ownerId, target, registrationCall.kind, 1, [{
          location: nativeLocation(document.relativePath, occurrence.range),
          label: "SCIP-resolved direct handler call",
        }], [{ providerId, fidelity: "semantic-call", freshness: "fresh" }]);
        continue;
      }
      const phpOwners = phpOwnersByDocument.get(document);
      const lexical = phpOwners?.find((scope) => rangeContains(scope.range, occurrence.range!));
      // A native reference at an exact, AST-proven top-level call token does
      // not need a second type inference. Never borrow a nested owner's call.
      if (!lexical && (occurrence.symbolRoles & (SCIP_ROLE_IMPORT | SCIP_ROLE_WRITE)) === 0
        && uniqueFileTargets.get(tokenKey(occurrence.range)) === target) {
        resolvedPhpSites.add(siteKey(document, occurrence.range, targetNode?.name ?? ""));
        addRelation(relations, phpFileNode(document).id, target, "calls", 1,
          [{ location: nativeLocation(document.relativePath, occurrence.range),
            label: "PHP AST file-level call token; SCIP native resolved target" }],
          [{ providerId, fidelity, freshness: "fresh" },
            { providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
        continue;
      }
      if (!lexical && phpFileConstantSites.get(document)?.has(tokenKey(occurrence.range))
        && phpConstantNodeIds.has(target) && (occurrence.symbolRoles & (SCIP_ROLE_IMPORT | SCIP_ROLE_WRITE)) === 0) {
        addRelation(relations, phpFileNode(document).id, target, "reads", 0.9,
          [{ location: nativeLocation(document.relativePath, occurrence.range), label: "SCIP native constant reference in AST-verified file code" }],
          [{ providerId, fidelity, freshness: "fresh" }]);
        continue;
      }
      // Restrict initializer recovery to resolved native constant/enum reads.
      // A missing or ambiguous member owner never becomes a class-level edge,
      // and calls/imports/writes remain subject to their existing paths.
      if (!lexical && phpOwners) {
        const initializers = (phpInitializerOwnersByDocument.get(document) ?? [])
          .filter((item) => rangeContains(item.range, occurrence.range!));
        if (initializers.length) {
          if (initializers.length === 1 && initializers[0]!.ownerId !== target
            && phpConstantNodeIds.has(target)
            && (occurrence.symbolRoles & (SCIP_ROLE_IMPORT | SCIP_ROLE_WRITE)) === 0) {
            addRelation(relations, initializers[0]!.ownerId, target, "reads", 0.9,
              [{ location: nativeLocation(document.relativePath, occurrence.range),
                label: "SCIP native constant reference in AST-verified member initializer" }],
              [{ providerId, fidelity, freshness: "fresh" }]);
          }
          continue;
        }
      }
      // If PHP AST knows this reference belongs to an anonymous function or
      // an unmatched function, fail closed rather than using an outer owner.
      let owner: string | undefined;
      if (lexical) {
        owner = lexical.ownerId;
      } else if (!phpOwners) {
        const occRange = occurrence.range!;
        for (const candidate of enclosingDefs) {
          if (occRange.startLine < candidate.enclosingRange.startLine
            || occRange.startLine > candidate.enclosingRange.endLine) continue;
          if (rangeContains(candidate.enclosingRange, occRange)) {
            owner = candidate.nodeId;
            break;
          }
        }
      }
      if (!owner) continue;
      const baseRelationKind = source && lineStarts && isInstantiationOccurrence(source, lineStarts, occurrence.range)
        ? "instantiates"
        : source && lineStarts && isCallOccurrence(source, lineStarts, occurrence.range)
          ? "calls"
          : relationKindForRoles(occurrence.symbolRoles);
      const relationKind = phpConstantNodeIds.has(target) && baseRelationKind === "depends_on"
        ? "reads" : baseRelationKind;
      if (relationKind === "calls") {
        resolvedPhpSites.add(siteKey(document, occurrence.range, targetNode?.name ?? ""));
      }
      const resolvedTarget = relationKind === "calls"
        ? (phpDocImplementationById.get(target) ?? target) : target;
      const receiver = relationKind === "calls"
        ? phpReceiverBySite.get(siteKey(document, occurrence.range, targetNode?.name ?? ""))
        : undefined;
      const receiverClass = receiver?.target === resolvedTarget ? receiver.className : undefined;
      addRelation(relations, owner, resolvedTarget, relationKind, relationKind === "calls" || relationKind === "instantiates" ? 1 : 0.9,
        [{ location: nativeLocation(document.relativePath, occurrence.range),
          ...(receiverClass ? { receiverClass } : {}),
          label: (resolvedTarget === target ? "SCIP native reference occurrence"
            : "SCIP native call; PHPDoc facade resolved to verified executable method")
            + (receiverClass ? "; receiverClass: " + receiverClass : "") }],
        [{ providerId, fidelity, freshness: "fresh" }]);
    }
  }

  function verifiedPhpMethodTarget(className: string, methodName: string): string | undefined {
    type AncestorPath = "class" | "interface" | "trait";
    let frontier: Array<{ name: string; via: AncestorPath }> = [{ name: className.toLowerCase(), via: "class" }];
    const visited = new Set<string>();
    for (let depth = 0; depth < 24 && frontier.length; depth += 1) {
      const next: typeof frontier = [];
      const candidates = new Set<string>();
      const classCandidates = new Set<string>();
      const traitCandidates = new Set<string>();
      for (const { name: current, via } of frontier) {
        const visit = current + ":" + via;
        if (visited.has(visit)) continue;
        visited.add(visit);
        const direct = phpMethodsByQualifiedName.get(qualifiedMethodKey(current, methodName));
        if (direct) {
          candidates.add(direct);
          if (via === "class") classCandidates.add(direct);
          if (via === "trait") traitCandidates.add(direct);
        }
        // Ambiguous SCIP definitions cannot be recovered through their parents.
        else if (direct === null && phpMethodsByQualifiedName.has(qualifiedMethodKey(current, methodName))) return undefined;
        else for (const entry of phpClassAncestors.get(current) ?? []) {
          next.push({ name: entry.className.toLowerCase(),
            via: via !== "class" ? via : entry.relation === "implements" ? "interface" : entry.relation === "trait" ? "trait" : "class" });
        }
      }
      // An inherited class declaration implements the same-depth interface
      // contract. A competing trait or multiple class declarations remains ambiguous.
      if (candidates.size > 1) return classCandidates.size === 1 && traitCandidates.size === 0
        ? [...classCandidates][0] : undefined;
      if (candidates.size === 1) return [...candidates][0];
      frontier = next;
    }
    return undefined;
  }

  // Recover only AST-proven receiver calls whose individual target is a single
  // native SCIP method definition. A declared class union can prove multiple
  // possible targets at the same site, not a unique runtime dispatch. Do not manufacture target nodes or treat
  // an unresolved/dynamic receiver as a semantic call.
  for (const { document, ownerId, call } of phpTypedCalls) {
    const target = verifiedPhpCallTarget(call);
    const location = tupleRange(call.nameRange);
    if (!target) {
      phpUnresolvedSites.set(siteKey(document, location, call.name), { name: call.name, document, range: location });
      continue;
    }
    // Self calls are valid recursion evidence; the normalizer deduplicates
    // the SCIP and AST observations by exact source position.
    const innermost = phpOwnersByDocument.get(document)?.find((entry) => rangeContains(entry.range, location));
    if (!innermost || innermost.ownerId !== ownerId) continue;
    const unionTargets = call.evidenceSource === "native-union" || call.evidenceSource === "docblock-union"
      ? phpUnionTargetsBySite.get(ownerId + ":" + siteKey(document, location, call.name))
      : undefined;
    const competingNative = document.occurrences.some((occurrence) =>
      (occurrence.symbolRoles & SCIP_ROLE_DEFINITION) === 0 && occurrence.range
      && occurrence.range.startLine === location.startLine
      && occurrence.range.startCharacter === location.startCharacter
      && (() => {
        const native = resolveDefinedNode(document, occurrence.symbol)?.id
          ?? externalNodeBySymbol.get(occurrence.symbol)?.id;
        const resolvedNative = native ? phpDocImplementationById.get(native) ?? native : undefined;
        return resolvedNative !== target && !(resolvedNative && unionTargets?.has(resolvedNative));
      })());
    if (competingNative) continue;
    resolvedPhpSites.add(siteKey(document, location, call.name));
    addRelation(relations, ownerId, target, "calls", 1, [{
      location: nativeLocation(document.relativePath, location),
      receiverClass: call.className,
      label: call.evidenceSource === "docblock"
        ? "PHP AST docblock-derived array element; SCIP-verified method definition; receiverClass: " + call.className
        : call.evidenceSource === "docblock-union"
        ? "PHP AST docblock union receiver; possible dispatch; SCIP-verified method definition; receiverClass: " + call.className
        : call.evidenceSource === "native-union"
        ? "PHP AST declared union receiver; possible dispatch; SCIP-verified method definition; receiverClass: " + call.className
        : "PHP AST statically typed receiver; SCIP-verified method definition; receiverClass: " + call.className,
    }], [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
  }

  // B2. Recover only type-proven property references whose exact target
  // matches one unambiguous SCIP property definition.
  for (const { document, ownerId, access } of phpTypedPropertyAccesses) {
    const target = phpPropertiesByQualifiedName.get(qualifiedMethodKey(access.className, access.name));
    if (!target || target === ownerId) continue;
    const location = tupleRange(access.nameRange);
    const owner = phpOwnersByDocument.get(document)?.find((scope) => rangeContains(scope.range, location));
    if (!owner || owner.ownerId !== ownerId) continue;
    addRelation(relations, ownerId, target, access.kind, 1,
      [{ location: nativeLocation(document.relativePath, location),
        label: access.evidenceSource === "docblock" ? "PHP AST docblock-derived property access"
          : "PHP AST type-proven property access" }],
      [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
  }

  // A2. The file itself is the owner for executable PHP top-level statements.
  // Only exact SCIP-verified method targets become call relations.
  function phpFileNode(document: ScipDocument): CodeNode {
    const existing = phpSyntheticFileNodes.get(document.relativePath);
    if (existing) return existing;
    const canonicalIdentity = "file:" + document.relativePath;
    const node: CodeNode = {
      id: stableId("node", canonicalIdentity), kind: "file",
      name: document.relativePath.split("/").at(-1)!,
      canonicalIdentity, language: "php", location: { path: document.relativePath },
      provenance: [{ providerId, fidelity: "syntax", freshness: "fresh" }],
    };
    phpSyntheticFileNodes.set(document.relativePath, node);
    return node;
  }
  for (const { document, call } of phpFileCalls) {
    const location = tupleRange(call.nameRange);
    const target = verifiedPhpCallTarget(call);
    if (!target) {
      phpUnresolvedSites.set(siteKey(document, location, call.name), { name: call.name, document, range: location });
      continue;
    }
    // Never override a conflicting native SCIP reference at this exact token.
    // A type-proven receiver does not authorize replacing another target.
    const competingNative = document.occurrences.some((occurrence) =>
      (occurrence.symbolRoles & SCIP_ROLE_DEFINITION) === 0 && occurrence.range
      && occurrence.range.startLine === location.startLine
      && occurrence.range.startCharacter === location.startCharacter
      && (resolveDefinedNode(document, occurrence.symbol)?.id
        ?? externalNodeBySymbol.get(occurrence.symbol)?.id) !== target);
    if (competingNative) continue;
    const fileNode = phpFileNode(document);
    resolvedPhpSites.add(siteKey(document, location, call.name));
    addRelation(relations, fileNode.id, target, "calls", 1,
      [{ location: nativeLocation(document.relativePath, location),
        receiverClass: call.className,
        label: (call.callStyle === "object" ? "PHP AST file-level typed object call"
          : "PHP AST file-level static call") + "; receiverClass: " + call.className }],
      [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
  }
  for (const { document, className, nameRange } of phpFileInstantiations) {
    // The class must have one AST/SCIP-matched first-party definition.
    // Dynamic class names and unindexed external classes are never invented.
    const target = phpClassNodes.get(className.replace(/^\\+/, "").toLowerCase());
    if (!target) continue;
    const fileNode = phpFileNode(document);
    const location = tupleRange(nameRange);
    addRelation(relations, fileNode.id, target, "instantiates", 1,
      [{ location: nativeLocation(document.relativePath, location),
        label: "PHP AST file-level new with verified class declaration" }],
      [{ providerId: "questboard-php-ast", fidelity: "syntax", freshness: "fresh" }]);
  }
  // Omitted documents never gain native semantic coverage. Only their
  // verified top-level calls to native declarations may add syntax facts.
  const phpSyntaxOnlyNodes: CodeNode[] = [];
  const phpSyntaxOnlyFiles: CodeNode[] = [];
  const omittedUnresolvedSites = new Map<string, string>();
  if (providerId === "scip-php" && input.phpSyntaxOnlyScopes) {
    const nativePaths = new Set(input.index.documents.map((document) => document.relativePath));
    for (const [path, scopes] of input.phpSyntaxOnlyScopes) {
      if (nativePaths.has(path) || !path.toLowerCase().endsWith(".php") || path.toLowerCase().endsWith(".blade.php")) continue;
      const structural = scopes.filter((scope) => scope.type !== "file");
      const fileIdentity = "file:" + path;
      const fileId = stableId("node", fileIdentity);
      const syntaxProvenance = [{ providerId: "questboard-php-ast", fidelity: "syntax" as const, freshness: "fresh" as const }];
      const fileScopes = scopes.filter(scope => scope.type === "file");
      const fileScope = fileScopes.length === 1 ? fileScopes[0] : undefined;
      let hasFileCalls = false;
      if (fileScope) {
        const extent = tupleRange(fileScope.range);
        const barriers = structural.map(scope => tupleRange(scope.range));
        const topLevel = (range: ScipRange) => rangeContains(extent, range)
          && !barriers.some(barrier => rangeContains(barrier, range));
        const bySite = new Map<string, ScipPhpTypedMethodCall[]>();
        for (const call of fileScope.calls ?? []) {
          const range = tupleRange(call.nameRange);
          if (!topLevel(range)) continue;
          const key = tokenKey(range);
          const list = bySite.get(key) ?? [];
          list.push(call);
          bySite.set(key, list);
        }
        const unresolved = (name: string, range: ScipRange) =>
          omittedUnresolvedSites.set([path, tokenKey(range), name.toLowerCase()].join(":"), name.toLowerCase());
        for (const call of fileScope.unresolvedCalls ?? []) {
          const range = tupleRange(call.nameRange);
          if (topLevel(range)) unresolved(call.name, range);
        }
        for (const calls of bySite.values()) {
          const call = calls[0]!;
          const range = tupleRange(call.nameRange);
          // An omitted document has no native occurrence to arbitrate ambiguity.
          // Require a single native-declared receiver and direct public method,
          // explicit dispatch style, and a PHP AST/SCIP-aligned definition.
          const classKey = call.className.replace(/^\\+/, "").toLowerCase();
          const declaration = phpDispatchClasses.get(classKey);
          const method = phpDispatchMethods.get(classKey)?.get(call.name.toLowerCase());
          const target = method?.id;
          if (calls.length !== 1 || call.evidenceSource !== "native" || !call.callStyle
            || !declaration || declaration.kind === "trait" || !method || !target
            || method.scope.visibility !== "public"
            || method.scope.isStatic !== (call.callStyle === "static")
            || phpMethodsByQualifiedName.get(qualifiedMethodKey(call.className, call.name)) !== target) {
            unresolved(call.name, range);
            continue;
          }
          omittedUnresolvedSites.delete([path, tokenKey(range), call.name.toLowerCase()].join(":"));
          hasFileCalls = true;
          addRelation(relations, fileId, target, "calls", 1,
            [{ location: nativeLocation(path, range), receiverClass: call.className,
              label: "PHP AST file-level call in non-SCIP document; native-verified method target" }],
            syntaxProvenance);
        }
      }
      const structuralPath = /^(?:(?:database\/migrations|routes|bootstrap|dev|public)\/).+\.php$/.test(path);
      if (!hasFileCalls && (!structuralPath || !structural.length)) continue;
      phpSyntaxOnlyFiles.push({ id: fileId, kind: "file", name: path.split("/").at(-1)!,
        canonicalIdentity: fileIdentity, language: "php", location: { path }, provenance: syntaxProvenance });
      const entries = structural.map((scope) => {
        const range = tupleRange(scope.range);
        const token = scope.nameRange ? tupleRange(scope.nameRange) : range;
        const canonicalIdentity = ["php-syntax", path, scope.type, ...scope.range].join(":");
        const node: CodeNode = {
          id: stableId("node", canonicalIdentity), canonicalIdentity, language: "php",
          kind: scope.type === "class" || scope.type === "anonymous_class" ? "class"
            : scope.type === "method" ? "method" : "function",
          name: scope.type === "anonymous_class" ? `anonymous-class@${range.startLine + 1}:${range.startCharacter + 1}`
            : scope.type === "anonymous" ? `closure@${range.startLine + 1}:${range.startCharacter + 1}`
              : scope.type === "class" ? scope.className!.split("\\").at(-1)! : scope.name!,
          location: nativeLocation(path, token), lexicalExtent: nativeLocation(path, range),
          signature: "PHP AST syntax-only scope (not native SCIP semantic coverage)",
          provenance: syntaxProvenance,
        };
        phpSyntaxOnlyNodes.push(node);
        return { node, range, type: scope.type };
      });
      for (const entry of entries) {
        const parent = entry.type === "anonymous" ? immediateLexicalContainer(entries, entry.range) : entries.filter((candidate) => candidate !== entry
          && rangeSpan(candidate.range) > rangeSpan(entry.range)
          && rangeContains(candidate.range, entry.range))
          .sort((left, right) => rangeSpan(left.range) - rangeSpan(right.range))[0];
        const executableOwner = entry.type === "anonymous" && parent
          && ["anonymous", "method", "function"].includes(parent.type);
        addRelation(relations, parent?.node.id ?? fileId, entry.node.id, "contains", 1,
          executableOwner ? [{ location: nativeLocation(path, entry.range), label: PHP_AST_CLOSURE_OWNER_EVIDENCE }] : undefined,
          syntaxProvenance);
      }
    }
  }
  const unresolvedCounts = new Map<string, number>();
  for (const [key, site] of phpUnresolvedSites) {
    if (resolvedPhpSites.has(key)) continue;
    const name = site.name.toLowerCase();
    unresolvedCounts.set(name, (unresolvedCounts.get(name) ?? 0) + 1);
  }
  for (const name of omittedUnresolvedSites.values()) {
    unresolvedCounts.set(name, (unresolvedCounts.get(name) ?? 0) + 1);
  }
  const finalizedRelations = finalizeRelations(relations);
  const localNodes: CodeNode[] = [
    ...nodeBySymbol.values(), ...registrationNodes, ...externalNodeBySymbol.values(),
    ...phpSyntheticFileNodes.values(), ...phpAnonymousNodes.values(), ...phpSyntaxOnlyFiles, ...phpSyntaxOnlyNodes,
  ];
  const referencedBaselineNodes: CodeNode[] = [];
  if (baselineNodeById.size > 0) {
    const localNodeIds = new Set(localNodes.map((node) => node.id));
    const addedBaselineIds = new Set<string>();
    for (const relation of finalizedRelations) {
      for (const endpoint of [relation.from, relation.to]) {
        if (localNodeIds.has(endpoint) || addedBaselineIds.has(endpoint)) continue;
        const baselineNode = baselineNodeById.get(endpoint);
        if (baselineNode) {
          addedBaselineIds.add(endpoint);
          referencedBaselineNodes.push(baselineNode);
        }
      }
    }
  }
  const snapshot: CodeGraphSnapshot = {
    schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
    projectId: input.projectId,
    rootPath: input.rootPath,
    indexedAt: input.indexedAt,
    nodes: [...localNodes, ...referencedBaselineNodes],
    relations: finalizedRelations,
    ...(providerId === "scip-php" ? {
      unresolvedPhpMethodCalls: [...unresolvedCounts].sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => ({ name, count })),
    } : {}),
    ...(input.indexArtifactSha256 ? {
      providerRuns: [{
        providerId,
        nativeArtifactSha256: input.indexArtifactSha256,
        indexedAt: input.indexedAt,
        fingerprint: createHash("sha256").update(JSON.stringify([providerId, input.indexArtifactSha256, input.indexedAt])).digest("hex"),
        nativeReferences: [...nativeReferenceCounts.entries()].sort(([a], [b]) => a.localeCompare(b))
          .map(([canonicalIdentity, referenceOccurrenceCount]) => ({ canonicalIdentity, referenceOccurrenceCount })),
      }],
    } : {}),
    coverage: {
      degraded: parseFailures.size > 0,
      providers: [{
        providerId,
        status: "fresh",
        fidelity,
        languages: [...semanticFileCountByLanguage.keys()].sort(),
        nodeCount: nodeBySymbol.size + registrationNodes.length + externalNodeBySymbol.size + phpAnonymousNodes.size
          + phpSyntaxOnlyFiles.length + phpSyntaxOnlyNodes.length,
        relationCount: relations.size,
      }],
      languages: [...semanticFileCountByLanguage.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([language, fileCount]) => ({
          language,
          fileCount: language === "php" && discoveredPhpPaths ? discoveredPhpPaths.size : fileCount,
          semanticEligibleFileCount: language === "php" && effectiveEligiblePhpPaths
            ? effectiveEligiblePhpPaths.size : fileCount,
          semanticIndexedFileCount: language === "php" && nativeIndexedFirstPartyPhpPaths
            ? nativeIndexedFirstPartyPhpPaths.size : fileCount,
          ...(language === "php" && discoveredPhpPaths ? {
            semanticExcludedFileCount: excludedPhpCount,
            ...(excludedPhpCount ? { semanticExclusionReason: "provider_project_scope" as const } : {}),
          } : {}),
          ...(language === "php" && (discoveredPhpPaths || parseFailures.size)
            ? { semanticFileDiagnostics: phpFileDiagnostics } : {}),
          fidelity,
          providerIds: [providerId],
          degraded: language === "php" && parseFailures.size > 0,
        })),
    },
  };
  assertValidCodeGraphSnapshot(snapshot);
  if (!input.excludedPaths?.length) return snapshot;
  const scoped = scopedCodeMapGraph(snapshot, input);
  // This is the native provider contribution, before inventory/lexical enrichment.
  // Do not replace these counts with composite graph totals in later scope passes.
  return { ...scoped, coverage: { ...snapshot.coverage!, providers: snapshot.coverage!.providers.map(provider => ({
    ...provider, nodeCount: scoped.nodes.length, relationCount: scoped.relations.length,
  })) } };
}
