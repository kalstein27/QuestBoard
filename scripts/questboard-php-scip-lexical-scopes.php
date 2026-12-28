<?php
declare(strict_types=1);

// Trusted, read-only PHP Parser 5 bridge for the QuestBoard SCIP PHP adapter.
// Input (stdin): JSON path list, or document paths plus verified factory returns.
// Output (stdout): lexical scopes and bounded, type-proven method call sites; never code text.
// Keep all untrusted project files within the caller's canonical project root.
if ((count($argv) !== 2 && !(count($argv) === 3 && $argv[2] === '--daemon')) || !is_dir($argv[1])) {
    fwrite(STDERR, "Missing canonical PHP project root\n");
    exit(2);
}
$daemonMode = count($argv) === 3 && $argv[2] === '--daemon';
$root = realpath($argv[1]);
if ($root === false || $root !== $argv[1]) {
    fwrite(STDERR, "Noncanonical PHP project root\n");
    exit(2);
}
require $root . '/vendor/autoload.php';
$parser = (new PhpParser\ParserFactory())->createForNewestSupportedVersion();

class QbPhpScopeError extends RuntimeException {
    public function __construct(string $message, public readonly int $exitCode = 2) {
        parent::__construct($message);
    }
}

// Read declarations first. Return types can live in any other indexed file.
function qbPhpParsedFile(string $root, mixed $relative, PhpParser\Parser $parser): ?array {
    if (!is_string($relative) || strlen($relative) > 1024 || str_contains($relative, "\0")
        || !str_ends_with(strtolower($relative), '.php')) return null;
    $full = realpath($root . '/' . $relative);
    if ($full === false || !str_starts_with($full, $root . DIRECTORY_SEPARATOR)
        || !is_file($full) || filesize($full) > 3_000_000) return null;
    $source = file_get_contents($full);
    if (!is_string($source) || strlen($source) > 3_000_000) return null;
    $ast = $parser->parse($source);
    if ($ast === null) return null;
    $names = new PhpParser\NodeTraverser();
    $names->addVisitor(new PhpParser\NodeVisitor\NameResolver());
    return [$source, $names->traverse($ast)];
}
function qbPhpName(PhpParser\Node|null $type, ?string $owner = null): ?string {
    if ($type instanceof PhpParser\Node\NullableType) $type = $type->type;
    if (!$type instanceof PhpParser\Node\Name) return null;
    $name = ltrim($type->toString(), '\\');
    if (in_array(strtolower($name), ['self','static'], true)) return $owner;
    if (strtolower($name) === 'parent') return null;
    return $name === '' ? null : $name;
}
function qbPhpDocArray(?string $doc, string $tag, string $namespace, array $aliases): ?string {
    if (!$doc || !preg_match('/@' . preg_quote($tag, '/') .
        '\s+((?:(?:array|list)\s*<[^>\r\n]{1,200}>|\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*(?:\[\]){1,4}))(?:\s*\|\s*null)?/i', $doc, $match)) return null;
    $suffix = substr($doc, strpos($doc, $match[0]) + strlen($match[0]));
    if (preg_match('/^\s*\|/', $suffix)) return null; // multi-class union has no single element type
    $expression = $match[1];
    if (preg_match('/^(?:array|list)\s*<\s*(?:(?:int|string|array-key)\s*,\s*)?(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*)(\s*(?:\[\s*\]){0,3})\s*>$/i',
        $expression, $inner)) {
        $name = $inner[1];
        $depth = 1 + substr_count($inner[2], '[');
    } elseif (preg_match('/^(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*)((?:\[\]){1,4})$/', $expression, $inner)) {
        $name = $inner[1];
        $depth = substr_count($inner[2], '[');
    } else return null;
    if ($depth < 1 || $depth > 4) return null;
    if ($name[0] === '\\') return substr($name, 1) . str_repeat('[]', $depth - 1);
    $pieces = explode('\\', $name);
    $alias = $aliases[strtolower($pieces[0])] ?? null;
    $resolved = $alias !== null
        ? $alias . (count($pieces) > 1 ? '\\' . implode('\\', array_slice($pieces, 1)) : '')
        : ($namespace !== '' ? $namespace . '\\' . $name : $name);
    return $resolved . str_repeat('[]', $depth - 1);
}
// Accept a single exact class (not a union, intersection, or scalar).
function qbPhpDocClass(string $type, string $namespace, array $aliases): ?string {
    $type=trim($type);
    if (!preg_match('/^\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*$/D',$type)
        || in_array(strtolower($type),['int','integer','float','double','string','bool','boolean','array',
            'object','mixed','null','false','true','void','never','iterable','callable','resource','self','static','parent'],true))
        return null;
    return qbPhpDocArray('/** @return '.$type.'[] */','return',$namespace,$aliases);
}
function qbPhpNamedVar(?string $doc, string $name): ?string {
    if (!$doc || preg_match_all('/@var\s+([^\r\n$]{1,160}?)\s+\$([A-Za-z_][A-Za-z0-9_]*)\b/i',
        $doc,$matches,PREG_SET_ORDER) < 1) return null;
    $matching=array_values(array_filter($matches,static fn($m)=>$m[2]===$name));
    return count($matching)===1 ? trim($matching[0][1]) : null;
}
function qbPhpVarDoc(PhpParser\Node $node): ?string {
    // PHP tokenizes /**@var ... */ as a normal comment, not T_DOC_COMMENT.
    // Accept only that exact compact tag on the attached last comment.
    $comments=$node->getComments();
    $last=$comments ? $comments[count($comments)-1]->getText() : null;
    if ($last!==null && preg_match('/^\/\*\*@var\s/i',$last)) return $last;
    return $node->getDocComment()?->getText();
}
function qbPhpDocUnion(string $type, string $namespace, array $aliases): ?string {
    $classes=[];
    foreach (explode('|',$type) as $arm) {
        $class=qbPhpDocClass($arm,$namespace,$aliases);
        if ($class===null) return null;
        $classes[strtolower($class)]=$class;
    }
    if (count($classes)<1 || count($classes)>8) return null;
    ksort($classes);
    return implode('|',$classes);
}
function qbPhpIsSubtype(string $child, string $base, array $ancestors): bool {
    $base=strtolower($base);
    $frontier=[strtolower($child)]; $seen=[];
    for ($i=0; $i<24 && $frontier; $i++) {
        $next=[];
        foreach ($frontier as $class) {
            if ($class===$base) return true;
            if (isset($seen[$class])) continue;
            $seen[$class]=true;
            foreach ($ancestors[$class] ?? [] as $parent) $next[]=strtolower($parent);
        }
        $frontier=$next;
    }
    return false;
}
function qbPhpAliases(array $statements): array {
    $aliases = [];
    foreach ($statements as $statement) {
        if ($statement instanceof PhpParser\Node\Stmt\Use_) {
            foreach ($statement->uses as $use) {
                if ($statement->type !== PhpParser\Node\Stmt\Use_::TYPE_NORMAL) continue;
                $alias = $use->alias?->toString() ?? $use->name->getLast();
                $aliases[strtolower($alias)] = ltrim($use->name->toString(), '\\');
            }
        }
    }
    return $aliases;
}
function qbPhpExtractFileDeclarations(array $decls): array {
    $functions = [];
    $classes = [];
    foreach ($decls as $namespaceNode) {
        $statements = $namespaceNode instanceof PhpParser\Node\Stmt\Namespace_ ? $namespaceNode->stmts : [$namespaceNode];
        $namespace = $namespaceNode instanceof PhpParser\Node\Stmt\Namespace_
            ? ($namespaceNode->name?->toString() ?? '') : '';
        $aliases = qbPhpAliases($statements);
        foreach ($statements as $declaration) {
            if ($declaration instanceof PhpParser\Node\Stmt\Function_) {
                $qualified = $declaration->namespacedName ?? $declaration->getAttribute('namespacedName');
                $functionName = $qualified instanceof PhpParser\Node\Name
                    ? $qualified->toString()
                    : ($namespace === '' ? '' : $namespace . '\\') . $declaration->name->toString();
                $key = strtolower($functionName);
                $byRef = [];
                foreach ($declaration->getParams() as $position => $parameter) {
                    if ($parameter->byRef && $parameter->var instanceof PhpParser\Node\Expr\Variable
                        && is_string($parameter->var->name)) {
                        $byRef[] = [$position, $parameter->var->name];
                    }
                }
                $functions[] = $byRef ? [$key, $byRef] : [$key];
            }
            if (!$declaration instanceof PhpParser\Node\Stmt\ClassLike || $declaration->name === null) continue;
            $qualified = $declaration->namespacedName ?? $declaration->getAttribute('namespacedName');
            $class = $qualified instanceof PhpParser\Node\Name ? $qualified->toString() : $declaration->name->toString();
            $classKey = strtolower($class);
            $parent = ($declaration instanceof PhpParser\Node\Stmt\Class_
                && $declaration->extends instanceof PhpParser\Node\Name)
                ? $declaration->extends->toString() : null;
            $parents = [];
            if ($declaration instanceof PhpParser\Node\Stmt\Class_) {
                if ($declaration->extends !== null) $parents[] = $declaration->extends->toString();
                foreach ($declaration->implements as $iface) $parents[] = $iface->toString();
            } elseif ($declaration instanceof PhpParser\Node\Stmt\Interface_) {
                foreach ($declaration->extends as $iface) $parents[] = $iface->toString();
            } elseif ($declaration instanceof PhpParser\Node\Stmt\Enum_) {
                foreach ($declaration->implements as $iface) $parents[] = $iface->toString();
            }
            // Unknown/duplicate declarations and trait composition can hide an
            // inherited method. Do not guess its return type.
            $hasTrait = count(array_filter($declaration->stmts, static fn($m) => $m instanceof PhpParser\Node\Stmt\TraitUse)) > 0;
            $props = [];
            foreach ($declaration->stmts as $member) {
                if (!$member instanceof PhpParser\Node\Stmt\Property) continue;
                $propertyType = qbPhpName($member->type, $class);
                $nullable = $member->type instanceof PhpParser\Node\NullableType;
                $doc = $member->getDocComment()?->getText();
                $nativeArray = $member->type instanceof PhpParser\Node\Identifier
                    && strtolower($member->type->toString()) === 'array';
                $element = count($member->props) === 1 && !$member->isStatic()
                    && ($nativeArray || $member->type === null)
                    && $doc && !preg_match('/\|\s*null\b/i', $doc)
                    ? qbPhpDocArray($doc, 'var', $namespace, $aliases) : null;
                foreach ($member->props as $property) {
                    $propName = $property->name->toString();
                    $entry = [$propName, $propertyType, $nullable ? 1 : 0, $element];
                    while (count($entry) > 1 && ($entry[count($entry) - 1] === null || $entry[count($entry) - 1] === 0)) {
                        array_pop($entry);
                    }
                    $props[] = $entry;
                }
            }
            $methods = [];
            foreach ($declaration->getMethods() as $method) {
                $methodName = strtolower($method->name->toString());
                $byRef = [];
                foreach ($method->getParams() as $position => $parameter) {
                    if ($parameter->byRef && $parameter->var instanceof PhpParser\Node\Expr\Variable
                        && is_string($parameter->var->name)) {
                        $byRef[] = [$position, $parameter->var->name];
                    }
                }
                $return = qbPhpName($method->returnType, $class);
                $returnNode = $method->returnType instanceof PhpParser\Node\NullableType
                    ? $method->returnType->type : $method->returnType;
                $kindCode = $method->isPrivate()
                    ? 2
                    : ($returnNode instanceof PhpParser\Node\Name && strtolower($returnNode->toString()) === 'static' ? 1 : 0);
                // Keep the existing A2 method-return narrowing, but remember
                // nullability separately so a closure cannot treat ?T as T.
                $nullable = $method->returnType instanceof PhpParser\Node\NullableType;
                // File-level X::factory()->method() may use only one native,
                // non-nullable, non-union return class from a static method.
                // Late static binding and duplicate signatures are ambiguous.
                $fileReturn = $method->isStatic() && $method->isPublic() && !$method->isAbstract()
                    && $method->returnType instanceof PhpParser\Node\Name
                    && strtolower($method->returnType->toString()) !== 'static'
                    && strtolower($method->returnType->toString()) !== 'parent'
                    ? $return : null;
                // Docblock arrays are accepted only for an array or absent native return type.
                $nativeArray = $method->returnType instanceof PhpParser\Node\Identifier
                    && strtolower($method->returnType->toString()) === 'array';
                $element = ($nativeArray || $method->returnType === null)
                    ? qbPhpDocArray($method->getDocComment()?->getText(), 'return', $namespace, $aliases) : null;
                $entry = [$methodName, $return, $kindCode, $nullable ? 1 : 0, $fileReturn, $element, $byRef ?: null];
                while (count($entry) > 1 && ($entry[count($entry) - 1] === null || $entry[count($entry) - 1] === 0)) {
                    array_pop($entry);
                }
                $methods[] = $entry;
            }
            $classEntry = ['k' => $classKey];
            if ($parent !== null) $classEntry['p'] = $parent;
            if ($parents) $classEntry['a'] = $parents;
            if ($hasTrait) $classEntry['t'] = 1;
            if ($props) $classEntry['pr'] = $props;
            if ($methods) $classEntry['m'] = $methods;
            $classes[] = $classEntry;
        }
    }
    $summary = [];
    if ($functions) $summary['f'] = $functions;
    if ($classes) $summary['c'] = $classes;
    return $summary;
}
function qbPhpApplyFileDeclarations(
    array $summary,
    array &$methodReturns,
    array &$methodReturnKinds,
    array &$classTraitBarriers,
    array &$methodNullableReturns,
    array &$methodArrayElements,
    array &$propertyTypes,
    array &$propertyNullableTypes,
    array &$propertyArrayElements,
    array &$functionByRefArgs,
    array &$methodByRefArgs,
    array &$classParents,
    array &$classAncestors,
    array &$fileStaticReturns,
): void {
    foreach ($summary['f'] ?? [] as $fn) {
        if (!is_array($fn) || !isset($fn[0]) || !is_string($fn[0])) continue;
        $key = $fn[0];
        $byRef = [];
        foreach ($fn[1] ?? [] as $param) {
            if (is_array($param) && isset($param[0], $param[1]) && is_int($param[0]) && is_string($param[1])) {
                $byRef[] = ['position' => $param[0], 'name' => $param[1]];
            }
        }
        $functionByRefArgs[$key] = array_key_exists($key, $functionByRefArgs) ? null : $byRef;
    }
    foreach ($summary['c'] ?? [] as $cls) {
        if (!is_array($cls) || !isset($cls['k']) || !is_string($cls['k'])) continue;
        $classKey = $cls['k'];
        if (isset($cls['p']) && is_string($cls['p'])) {
            $classParents[$classKey] = $cls['p'];
        }
        $parents = is_array($cls['a'] ?? null) ? $cls['a'] : [];
        $hasTrait = ($cls['t'] ?? 0) === 1;
        $classTraitBarriers[$classKey] = array_key_exists($classKey, $classTraitBarriers) || $hasTrait;
        $classAncestors[$classKey] = array_key_exists($classKey, $classAncestors) ? [] : $parents;
        foreach ($cls['pr'] ?? [] as $prop) {
            if (!is_array($prop) || !isset($prop[0]) || !is_string($prop[0])) continue;
            $propName = $prop[0];
            $propertyType = isset($prop[1]) && is_string($prop[1]) ? $prop[1] : null;
            $nullable = ($prop[2] ?? 0) === 1;
            $element = isset($prop[3]) && is_string($prop[3]) ? $prop[3] : null;
            $key = $classKey . '::' . strtolower($propName);
            $propertyTypes[$key] = array_key_exists($key, $propertyTypes) ? null : $propertyType;
            $propertyNullableTypes[$key] = array_key_exists($key, $propertyNullableTypes) || $nullable;
            $propertyArrayElements[$classKey][$propName] = array_key_exists($propName, $propertyArrayElements[$classKey] ?? [])
                ? null : $element;
        }
        foreach ($cls['m'] ?? [] as $method) {
            if (!is_array($method) || !isset($method[0]) || !is_string($method[0])) continue;
            $methodName = $method[0];
            $return = isset($method[1]) && is_string($method[1]) ? $method[1] : null;
            $kindCode = is_int($method[2] ?? null) ? $method[2] : 0;
            $nullable = ($method[3] ?? 0) === 1;
            $fileReturn = isset($method[4]) && is_string($method[4]) ? $method[4] : null;
            $element = isset($method[5]) && is_string($method[5]) ? $method[5] : null;
            $byRef = [];
            foreach ($method[6] ?? [] as $param) {
                if (is_array($param) && isset($param[0], $param[1]) && is_int($param[0]) && is_string($param[1])) {
                    $byRef[] = ['position' => $param[0], 'name' => $param[1]];
                }
            }
            $key = $classKey . '::' . $methodName;
            $methodByRefArgs[$key] = array_key_exists($key, $methodByRefArgs) ? null : $byRef;
            $methodReturnKinds[$key] = array_key_exists($key, $methodReturnKinds) || $kindCode === 2
                ? 'blocked'
                : ($kindCode === 1 ? 'static' : 'declared');
            $methodNullableReturns[$key] = array_key_exists($key, $methodReturns) || $nullable;
            $fileStaticReturns[$key] = array_key_exists($key, $fileStaticReturns) ? null : $fileReturn;
            if (array_key_exists($key, $methodReturns)) {
                $methodReturns[$key] = null;
                $methodArrayElements[$key] = null;
            } else {
                $methodReturns[$key] = $return;
                $methodArrayElements[$key] = $element;
            }
        }
    }
}
function qbPhpExecuteRequest(
    string $root,
    PhpParser\Parser $parser,
    string $input,
    array &$residentDeclCache,
): array {
    if (strlen($input) > 1024 * 1024) {
        throw new QbPhpScopeError("PHP scope input too large", 2);
    }
    $paths = json_decode($input, true, 32, JSON_THROW_ON_ERROR);
    $externalFileReturns = [];
    $declarationCache = null;
    if (is_array($paths) && !array_is_list($paths)) {
        $externalFileReturns = array_key_exists('fileStaticReturns', $paths) ? $paths['fileStaticReturns'] : [];
        $declarationCache = array_key_exists('declarationCache', $paths) ? $paths['declarationCache'] : null;
        $paths = $paths['paths'] ?? null;
    }
    if (!is_array($paths) || !array_is_list($paths) || count($paths) > 10000) {
        throw new QbPhpScopeError("Invalid PHP scope document list", 2);
    }
    if (!is_array($externalFileReturns) || count($externalFileReturns) > 150000) {
        throw new QbPhpScopeError("Invalid PHP factory return context", 2);
    }
    $cacheReadPath = null;
    $cacheWritePath = null;
    $cacheDropPaths = [];
    if ($declarationCache !== null) {
        $validCachePath = static fn(mixed $value): bool =>
            is_string($value) && $value !== '' && strlen($value) <= 4096 && !str_contains($value, "\0")
            && (str_ends_with(strtolower($value), '.json') || str_ends_with(strtolower($value), '.tmp'));
        if (!is_array($declarationCache) || ($declarationCache !== [] && array_is_list($declarationCache))) {
            throw new QbPhpScopeError("Invalid PHP declaration cache config", 2);
        }
        if (array_key_exists('readPath', $declarationCache) && $declarationCache['readPath'] !== null) {
            if (!$validCachePath($declarationCache['readPath'])) {
                throw new QbPhpScopeError("Invalid PHP declaration cache readPath", 2);
            }
            $cacheReadPath = $declarationCache['readPath'];
        }
        if (array_key_exists('writePath', $declarationCache) && $declarationCache['writePath'] !== null) {
            if (!$validCachePath($declarationCache['writePath'])) {
                throw new QbPhpScopeError("Invalid PHP declaration cache writePath", 2);
            }
            $cacheWritePath = $declarationCache['writePath'];
        }
        if (array_key_exists('dropPaths', $declarationCache) && $declarationCache['dropPaths'] !== null) {
            if (!is_array($declarationCache['dropPaths']) || !array_is_list($declarationCache['dropPaths'])
                || count($declarationCache['dropPaths']) > 50000) {
                throw new QbPhpScopeError("Invalid PHP declaration cache dropPaths", 2);
            }
            foreach ($declarationCache['dropPaths'] as $dropPath) {
                if (!is_string($dropPath) || strlen($dropPath) > 1024 || str_contains($dropPath, "\0")) {
                    throw new QbPhpScopeError("Invalid PHP declaration cache dropPath entry", 2);
                }
                $cacheDropPaths[$dropPath] = true;
            }
        }
    }

    $result = [];
    $failures = [];
    $parsed = 0;
    $globalScopes = 0;
    $globalCallReferenceSites = 0;
    $maxCallReferenceSites = 250000;
    $methodReturns = [];
    $methodReturnKinds = [];
    $classTraitBarriers = [];
    $methodNullableReturns = [];
    $methodArrayElements = [];
    $propertyTypes = [];
    $propertyNullableTypes = [];
    $propertyArrayElements = [];
    $functionByRefArgs = [];
    $methodByRefArgs = [];
    $classParents = [];
    $classAncestors = [];
    $fileStaticReturns = [];
    $cacheEnabled = $cacheReadPath !== null || $cacheWritePath !== null;
    $cacheFiles = [];
    if ($cacheReadPath !== null) {
        clearstatcache(true, $cacheReadPath);
        if (!is_file($cacheReadPath) || ($cacheBytes = filesize($cacheReadPath)) === false || $cacheBytes > 64 * 1024 * 1024) {
            throw new QbPhpScopeError("PHP declaration cache unreadable or exceeds size limit", 2);
        }
        $cacheMtime = filemtime($cacheReadPath);
        $cacheHit = ($residentDeclCache['path'] ?? null) === $cacheReadPath
            && ($residentDeclCache['size'] ?? null) === $cacheBytes
            && ($residentDeclCache['mtime'] ?? null) === $cacheMtime
            && is_array($residentDeclCache['files'] ?? null);
        if ($cacheHit) {
            $cacheFiles = $residentDeclCache['files'];
        } else {
            $rawCache = file_get_contents($cacheReadPath);
            if (!is_string($rawCache)) {
                throw new QbPhpScopeError("PHP declaration cache read failed", 2);
            }
            $decodedCache = json_decode($rawCache, true, 16, JSON_THROW_ON_ERROR);
            if (!is_array($decodedCache) || ($decodedCache['schemaVersion'] ?? null) !== 1
                || !is_array($decodedCache['files'] ?? null)) {
                throw new QbPhpScopeError("Invalid PHP declaration cache schema", 2);
            }
            $cacheFiles = $decodedCache['files'];
            $residentDeclCache = [
                'path' => $cacheReadPath,
                'size' => $cacheBytes,
                'mtime' => $cacheMtime,
                'files' => $cacheFiles,
            ];
            unset($rawCache, $decodedCache);
        }
        foreach ($cacheDropPaths as $dropPath => $_) unset($cacheFiles[$dropPath]);
        foreach ($paths as $relative) {
            if (is_string($relative)) unset($cacheFiles[$relative]);
        }
    }
    // Keep parsed ASTs in memory for small incremental batches to avoid parsing every file twice.
    $reuseParsedAst = count($paths) <= 64;
    $parsedAstCache = [];
    foreach ($paths as $relative) {
        try {
            $parsedFile = qbPhpParsedFile($root, $relative, $parser);
        } catch (PhpParser\Error $error) {
            // No declaration from a failed file may enter shared type context.
            $failures[$relative] = [
                'path' => $relative,
                'line' => max(1, $error->getStartLine()),
                'message' => substr(preg_replace('/[\x00-\x1f\x7f]/', ' ', $error->getRawMessage()), 0, 300),
            ];
            continue;
        }
        if ($parsedFile === null) {
            throw new QbPhpScopeError("PHP AST input unreadable, outside root, or exceeds file limit", 2);
        }
        [, $decls] = $parsedFile;
        if ($reuseParsedAst) {
            $parsedAstCache[$relative] = $parsedFile;
        }
        // Traverse class declarations without keeping ASTs from other documents in memory.
        $summary = qbPhpExtractFileDeclarations($decls);
        if ($cacheEnabled) {
            $cacheFiles[$relative] = $summary;
        } else {
            qbPhpApplyFileDeclarations(
                $summary,
                $methodReturns, $methodReturnKinds, $classTraitBarriers,
                $methodNullableReturns, $methodArrayElements,
                $propertyTypes, $propertyNullableTypes, $propertyArrayElements,
                $functionByRefArgs, $methodByRefArgs,
                $classParents, $classAncestors, $fileStaticReturns,
            );
            if (count($methodReturns) > 150000) {
                throw new QbPhpScopeError("PHP method signature cap exceeded", 3);
            }
        }
    }
    if ($cacheEnabled) {
        ksort($cacheFiles, SORT_STRING);
        foreach ($cacheFiles as $cachedSummary) {
            if (!is_array($cachedSummary)) continue;
            qbPhpApplyFileDeclarations(
                $cachedSummary,
                $methodReturns, $methodReturnKinds, $classTraitBarriers,
                $methodNullableReturns, $methodArrayElements,
                $propertyTypes, $propertyNullableTypes, $propertyArrayElements,
                $functionByRefArgs, $methodByRefArgs,
                $classParents, $classAncestors, $fileStaticReturns,
            );
            if (count($methodReturns) > 150000) {
                throw new QbPhpScopeError("PHP method signature cap exceeded", 3);
            }
        }
        if ($cacheWritePath !== null) {
            if (!is_dir(dirname($cacheWritePath))) {
                throw new QbPhpScopeError("PHP declaration cache output directory missing", 2);
            }
            $outFiles = [];
            foreach ($cacheFiles as $path => $entry) {
                $outFiles[$path] = is_array($entry) && $entry !== [] ? $entry : (object)[];
            }
            $encoded = json_encode(
                ['schemaVersion' => 1, 'files' => (object)$outFiles],
                JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE,
            );
            if (file_put_contents($cacheWritePath, $encoded) === false) {
                throw new QbPhpScopeError("PHP declaration cache write failed", 3);
            }
            clearstatcache(true, $cacheWritePath);
            if ($cacheReadPath !== null) {
                // Pre-warm resident declaration cache for the renamed live cache path (rename preserves size & mtime).
                $residentDeclCache = [
                    'path' => $cacheReadPath,
                    'size' => strlen($encoded),
                    'mtime' => filemtime($cacheWritePath),
                    'files' => $cacheFiles,
                ];
            }
            unset($outFiles, $encoded);
        }
        unset($cacheFiles);
    }

    // Reuse the first extraction's explicit factory returns without re-reading
    // every native document. Local declarations cannot shadow external facts.
    foreach ($externalFileReturns as $key => $return) {
        if (!is_string($key) || !is_string($return) || $return === ''
            || strlen($key) > 1280 || strlen($return) > 1024 || !str_contains($key, '::')) {
            throw new QbPhpScopeError("Invalid PHP factory return entry", 2);
        }
        $classKey = explode('::', $key, 2)[0];
        $fileStaticReturns[$key] = array_key_exists($classKey, $classAncestors)
            || array_key_exists($key, $fileStaticReturns) ? null : $return;
    }
    foreach ($paths as $relative) {
        if (isset($failures[$relative])) continue;
        if (!is_string($relative) || strlen($relative) > 1024
            || str_contains($relative, "\0")
            || !str_ends_with(strtolower($relative), '.php')) {
            continue;
        }
        if (isset($parsedAstCache[$relative])) {
            [$source, $resolved] = $parsedAstCache[$relative];
            unset($parsedAstCache[$relative]);
        } else {
            $fullPath = realpath($root . '/' . $relative);
            if ($fullPath === false || !str_starts_with($fullPath, $root . DIRECTORY_SEPARATOR)
                || !is_file($fullPath) || filesize($fullPath) > 3_000_000) {
                continue;
            }
            $source = file_get_contents($fullPath);
            if (!is_string($source) || strlen($source) > 3_000_000) continue;
            // A new error after the declaration pass may mean the source changed.
            // Fail the whole operation rather than retain inconsistent type evidence.
            $ast = $parser->parse($source);
            if ($ast === null) continue;
            $resolver = new PhpParser\NodeTraverser();
            $resolver->addVisitor(new PhpParser\NodeVisitor\NameResolver());
            $resolved = $resolver->traverse($ast);
        }
        $parsed++;
        $lineStarts = [0];
        $offset = -1;
        while (($offset = strpos($source, "\n", $offset + 1)) !== false) {
            $lineStarts[] = $offset + 1;
        }
        $visitor = new class($source, $lineStarts, $methodReturns, $methodNullableReturns, $methodArrayElements, $propertyTypes, $propertyNullableTypes, $functionByRefArgs, $methodByRefArgs, $classParents, $fileStaticReturns, $classAncestors, $propertyArrayElements, $methodReturnKinds, $classTraitBarriers) extends PhpParser\NodeVisitorAbstract {
        public array $scopes = [];
        public int $callCount = 0;
        public int $unresolvedCount = 0;
        private array $classStack = [];
        // AST-node-local snapshots: never promote a closure's captured types
        // into its enclosing method or a sibling anonymous function.
        private array $closureCaptures = [];
        private string $namespace = '';
        private array $aliases = [];
        public function __construct(
            private readonly string $source, private readonly array $lineStarts,
            private readonly array $methodReturns, private readonly array $methodNullableReturns,
            private readonly array $methodArrayElements,
            private readonly array $propertyTypes, private readonly array $propertyNullableTypes,
            private readonly array $functionByRefArgs, private readonly array $methodByRefArgs,
            private readonly array $classParents,
            private readonly array $fileStaticReturns,
            private readonly array $classAncestors, private readonly array $propertyArrayElements,
            private readonly array $methodReturnKinds, private readonly array $classTraitBarriers,
        ) {}

        private function inheritedObjectReturn(string $receiver, string $method): ?array {
            if (str_contains($receiver,'|')) return null;
            $class=strtolower(ltrim($receiver,'\\')); $seen=[];
            for ($depth=0; $depth<24 && !isset($seen[$class]); $depth++) {
                $seen[$class]=true;
                $key=$class.'::'.strtolower($method);
                if (array_key_exists($key,$this->methodReturns)) {
                    $kind=$this->methodReturnKinds[$key] ?? 'blocked';
                    $type=$this->methodReturns[$key];
                    // Preserve existing direct private method inference, but
                    // never inherit a private or ambiguous declaration.
                    if ($type===null || ($kind==='blocked' && $depth>0)) return null;
                    return ['className'=>$kind==='static' ? $receiver : $type,
                        'nullable'=>$this->methodNullableReturns[$key] ?? false];
                }
                if (($this->classTraitBarriers[$class] ?? true) || !isset($this->classParents[$class])) return null;
                $class=strtolower($this->classParents[$class]);
            }
            return null;
        }

        private function range(PhpParser\Node $node): ?array {
            $first = $node->getStartFilePos();
            $last = $node->getEndFilePos();
            if ($first < 0 || $last < $first || $last >= strlen($this->source)) return null;
            $start = $this->point($node->getStartLine(), $first);
            $end = $this->point($node->getEndLine(), $last + 1);
            if ($start === null || $end === null) return null;
            return [$start[0], $start[1], $end[0], $end[1]];
        }

        private function point(int $line, int $offset): ?array {
            if ($line < 1 || !isset($this->lineStarts[$line - 1])) return null;
            $lineStart = $this->lineStarts[$line - 1];
            if ($offset < $lineStart || $offset > strlen($this->source)) return null;
            // SCIP columns are Unicode UTF-16 positions; PHP parser offsets are bytes.
            $prefix = substr($this->source, $lineStart, $offset - $lineStart);
            if (function_exists('mb_check_encoding') && function_exists('mb_convert_encoding')) {
                if (!mb_check_encoding($prefix, 'UTF-8')) return null;
                $utf16 = mb_convert_encoding($prefix, 'UTF-16LE', 'UTF-8');
                return [$line - 1, intdiv(strlen($utf16), 2)];
            }
            // A PHP installation without ext-mbstring can still prove ASCII
            // source columns. Non-ASCII offsets are excluded, never guessed.
            if (preg_match('/[^\\x00-\\x7F]/', $prefix) === 1) return null;
            return [$line - 1, strlen($prefix)];
        }

        private function initializerRange(?PhpParser\Node\Expr $value, array $nameRange): ?array {
            if ($value === null || ($range = $this->range($value)) === null) return null;
            // Keep only the expression owned by this member. In particular, a
            // multi-constant/property statement must not own the next member.
            if ($range[0] < $nameRange[2]
                || ($range[0] === $nameRange[2] && $range[1] < $nameRange[3])) return null;
            return $range;
        }


        private function resolvedType(?PhpParser\Node $type): ?string {
            if ($type instanceof PhpParser\Node\NullableType) $type = $type->type;
            return qbPhpName($type, $this->classStack
                ? ($this->classStack[count($this->classStack) - 1]['class'] ?? null) : null);
        }

        private function classContext(PhpParser\Node\Stmt\ClassLike $node): array {
            $qualified = $node->namespacedName ?? $node->getAttribute('namespacedName');
            $class = $qualified instanceof PhpParser\Node\Name ? $qualified->toString() : null;
            if ($class === null && $node->name !== null) $class = $node->name->toString();
            $properties = [];
            $propertyDefinitions = [];
            $constantDefinitions = [];
            $docMethods = [];
            $comment = $node->getDocComment();
            if ($comment !== null) {
                $text = $comment->getText();
                // Only explicit class-level @method annotations qualify.
                if (preg_match_all('/(?:^|\n)[ \t]*\*?[ \t]*(@method[^\r\n(]{0,256})\(/',
                    $text, $annotations, PREG_OFFSET_CAPTURE)) {
                    foreach ($annotations[1] as [$annotation, $offset]) {
                        if (count($docMethods) >= 1024) break;
                        $prefix = rtrim(substr($annotation, strlen('@method')));
                        if (!preg_match('/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)$/', $prefix, $name)) continue;
                        $namePosition = strrpos($annotation, $name[1]);
                        if ($namePosition === false) continue;
                        $absolute = $comment->getStartFilePos() + $offset + $namePosition;
                        $before = substr($this->source, 0, $absolute);
                        $line = substr_count($before, "\n") + 1;
                        $start = $this->point($line, $absolute);
                        $end = $this->point($line, $absolute + strlen($name[1]));
                        if ($start === null || $end === null) continue;
                        $docMethods[] = [
                            'name'=>$name[1],
                            'nameRange'=>[$start[0],$start[1],$end[0],$end[1]],
                            'isStatic'=>preg_match('/^\s*static\b/i', $prefix) === 1,
                        ];
                    }
                }
            }
            foreach ($node->stmts as $member) {
                if (!$member instanceof PhpParser\Node\Stmt\Property) continue;
                $type = $this->resolvedType($member->type);
                foreach ($member->props as $prop) {
                    if (($range = $this->range($prop->name)) !== null) {
                        $valueRange = $this->initializerRange($prop->default, $range);
                        $propertyDefinitions[] = ['name'=>$prop->name->toString(), 'nameRange'=>$range,
                            ...($valueRange === null ? [] : ['valueRange'=>$valueRange])];
                    }
                    if ($type !== null) $properties[$prop->name->toString()] = $type;
                }
            }
            foreach ($node->stmts as $member) {
                if ($member instanceof PhpParser\Node\Stmt\ClassConst) {
                    foreach ($member->consts as $const) {
                        if (($range = $this->range($const->name)) !== null) {
                            $valueRange = $this->initializerRange($const->value, $range);
                            $constantDefinitions[] = [
                                'name'=>$const->name->toString(), 'nameRange'=>$range, 'kind'=>'constant',
                                ...($valueRange === null ? [] : ['valueRange'=>$valueRange]),
                            ];
                        }
                    }
                } elseif ($member instanceof PhpParser\Node\Stmt\EnumCase) {
                    if (($range = $this->range($member->name)) !== null) {
                        $valueRange = $this->initializerRange($member->expr, $range);
                        $constantDefinitions[] = [
                            'name'=>$member->name->toString(), 'nameRange'=>$range, 'kind'=>'enum_case',
                            ...($valueRange === null ? [] : ['valueRange'=>$valueRange]),
                        ];
                    }
                }
                if (count($constantDefinitions) > 15000) break;
            }
            $ancestors = [];
            if ($node instanceof PhpParser\Node\Stmt\Class_ && $node->extends instanceof PhpParser\Node\Name) {
                $ancestors[] = ['relation'=>'extends','className'=>$node->extends->toString()];
            }
            if ($node instanceof PhpParser\Node\Stmt\Class_ || $node instanceof PhpParser\Node\Stmt\Enum_) {
                foreach ($node->implements as $iface) $ancestors[] = ['relation'=>'implements','className'=>$iface->toString()];
            }
            if ($node instanceof PhpParser\Node\Stmt\Interface_) {
                foreach ($node->extends as $iface) $ancestors[] = ['relation'=>'extends','className'=>$iface->toString()];
            }
            foreach ($node->stmts as $member) {
                if ($member instanceof PhpParser\Node\Stmt\TraitUse) {
                    foreach ($member->traits as $trait) $ancestors[] = ['relation'=>'trait','className'=>$trait->toString()];
                }
            }
            return ['class'=>$class,'properties'=>$properties,'ancestors'=>$ancestors,
                'propertyDefinitions'=>$propertyDefinitions,'constantDefinitions'=>$constantDefinitions,
                'docMethods'=>$docMethods];
        }

        private function methodCalls(PhpParser\Node $function, array $properties): array {
            $known = []; $arrayTypes = []; $calls = []; $unresolved = []; $propertyAccesses = [];
            // Reference aliases outlive assignments. Once an alias exists,
            // reassigning either name does not prove a stable receiver type.
            $referenceTainted = [];
            if ($function instanceof PhpParser\Node\Expr\Closure) {
                $known = $this->closureCaptures[spl_object_id($function)] ?? [];
                unset($this->closureCaptures[spl_object_id($function)]);
            }
            $doc = $function->getDocComment()?->getText();
            $paramClasses=[];
            if ($doc) {
                preg_match_all('/@param\\s+([^\\r\\n$]{1,160}?)\\s+\\$([A-Za-z_][A-Za-z0-9_]*)/i', $doc, $paramMatches, PREG_SET_ORDER);
                foreach ($paramMatches as $match) {
                    $docType=trim($match[1]);
                    $nullableDoc=preg_match('/^(?:null\s*\|\s*(.+)|(.+?)\s*\|\s*null)$/iD',$docType,$nullableParts)===1;
                    $class=qbPhpDocClass($nullableDoc ? ($nullableParts[1]!=='' ? $nullableParts[1] : $nullableParts[2]) : $docType,$this->namespace,$this->aliases);
                    $paramClasses[$match[2]]=array_key_exists($match[2],$paramClasses) || $class===null ? null : ['class'=>$class,'nullable'=>$nullableDoc];
                    $type = qbPhpDocArray('/** @return ' . $match[1] . ' */', 'return', $this->namespace, $this->aliases);
                    // An array-or-null annotation cannot prove that indexing
                    // will yield a single receiver. Element unions/shapes
                    // already fail closed in qbPhpDocArray().
                    if ($type !== null && !preg_match('/\|\s*null\b/i', $match[1]))
                        $arrayTypes[$match[2]] = $type;
                }
            }
            $currentClass = $this->classStack ? ($this->classStack[count($this->classStack)-1]['class'] ?? null) : null;
            $arrayParams = [];
            $inlineHintParams = [];
            foreach ($function->getParams() as $param) {
                $name = $param->var instanceof PhpParser\Node\Expr\Variable ? $param->var->name : null;
                $type = $this->resolvedType($param->type);
                if (is_string($name) && $type !== null) $known[$name] = [
                    'className'=>$type, 'source'=>'native',
                    'nullable'=>$param->type instanceof PhpParser\Node\NullableType,
                ];
                $docFact=is_string($name) ? ($paramClasses[$name] ?? null) : null;
                $docClass=$docFact['class'] ?? null;
                if ($type!==null && $docClass!==null && !$param->byRef
                    && (!($docFact['nullable'] ?? false) || $param->type instanceof PhpParser\Node\NullableType)
                    && strcasecmp($type,$docClass)!==0
                    && qbPhpIsSubtype($docClass,$type,$this->classAncestors)) {
                    $known[$name]['className']=$docClass;
                    $known[$name]['source']='docblock';
                }
                // A bounded native class union is one flow fact. Keep all
                // alternatives together until a direct receiver is emitted.
                // Never let a scalar/intersection arm masquerade as a class.
                if (is_string($name) && !$param->byRef && $param->type instanceof PhpParser\Node\UnionType) {
                    $classes=[]; $nullable=false; $valid=true;
                    foreach ($param->type->types as $arm) {
                        if ($arm instanceof PhpParser\Node\Identifier && strtolower($arm->toString())==='null') {
                            $nullable=true; continue;
                        }
                        $armClass=$this->resolvedType($arm);
                        if ($armClass===null) { $valid=false; break; }
                        $classes[strtolower($armClass)]=$armClass;
                    }
                    if ($valid && count($classes)>=2 && count($classes)<=8) {
                        ksort($classes);
                        $known[$name]=['className'=>implode('|',$classes),'source'=>'native','nullable'=>$nullable];
                    }
                }
                if (is_string($name)) $arrayParams[$name] = true;
                if (is_string($name) && !$param->byRef && ($param->type === null
                    || ($param->type instanceof PhpParser\Node\Identifier
                        && in_array(strtolower($param->type->toString()), ['object','mixed'], true))
                    || ($param->type instanceof PhpParser\Node\UnionType
                        && count(array_filter($param->type->types, static fn($item) =>
                            $item instanceof PhpParser\Node\Identifier && strtolower($item->toString()) === 'object')) > 0)))
                    $inlineHintParams[$name] = true;
                // An array-element docblock must not contradict a native
                // scalar/object/nullable/union parameter declaration.
                if (is_string($name) && isset($arrayTypes[$name])
                    && $param->type !== null
                    && !($param->type instanceof PhpParser\Node\Identifier
                        && strtolower($param->type->toString()) === 'array'))
                    unset($arrayTypes[$name]);
            }
            // A @param tag alone cannot introduce a phantom local variable.
            foreach (array_keys($arrayTypes) as $name) {
                if (!isset($arrayParams[$name])) unset($arrayTypes[$name]);
            }
            $key = static fn(string $class, string $name): string => strtolower(ltrim($class, '\\').'::'.$name);
            // Property docs are declarations, not flow facts. Do not rely on
            // them in a method that writes or may pass that property by reference.
            $unsafeProperties=[];
            if ($currentClass!==null && array_filter($this->propertyArrayElements[strtolower($currentClass)] ?? [])) {
                $body=$function instanceof PhpParser\Node\Expr\ArrowFunction ? [$function->expr] : ($function->getStmts() ?? []);
                $finder=new PhpParser\NodeFinder();
                foreach ($finder->find($body, static fn($n) => $n instanceof PhpParser\Node\Expr\Assign
                    || $n instanceof PhpParser\Node\Expr\AssignOp || $n instanceof PhpParser\Node\Expr\AssignRef
                    || $n instanceof PhpParser\Node\Stmt\Unset_ || $n instanceof PhpParser\Node\Arg
                    || $n instanceof PhpParser\Node\Stmt\Foreach_ && $n->byRef) as $mutation) {
                    $values=$mutation instanceof PhpParser\Node\Expr\AssignRef ? [$mutation->var,$mutation->expr]
                        : ($mutation instanceof PhpParser\Node\Stmt\Unset_ ? $mutation->vars
                            : ($mutation instanceof PhpParser\Node\Arg ? [$mutation->value]
                                : ($mutation instanceof PhpParser\Node\Stmt\Foreach_ ? [$mutation->expr] : [$mutation->var])));
                    foreach ($values as $value) {
                        while ($value instanceof PhpParser\Node\Expr\ArrayDimFetch) $value=$value->var;
                        if ($value instanceof PhpParser\Node\Expr\PropertyFetch
                            && $value->var instanceof PhpParser\Node\Expr\Variable && $value->var->name==='this'
                            && $value->name instanceof PhpParser\Node\Identifier)
                            $unsafeProperties[$value->name->toString()]=true;
                    }
                }
            }
            $infer = function($expr, array $known) use (&$infer, $properties, $currentClass, $key, &$referenceTainted): ?array {
                if ($expr instanceof PhpParser\Node\Expr\CallLike && $expr->isFirstClassCallable()) return null;
                if ($expr instanceof PhpParser\Node\Expr\Variable && is_string($expr->name)) {
                    if (isset($referenceTainted[$expr->name])) return null;
                    return $expr->name === 'this' && $currentClass !== null
                        ? ['className'=>$currentClass,'source'=>'native'] : ($known[$expr->name] ?? null);
                }
                if ($expr instanceof PhpParser\Node\Expr\New_) {
                    $type = qbPhpName($expr->class,$currentClass);
                    return $type === null ? null : ['className'=>$type,'source'=>'native'];
                }
                if ($expr instanceof PhpParser\Node\Expr\Clone_) return $infer($expr->expr,$known);
                if ($expr instanceof PhpParser\Node\Expr\BinaryOp\Coalesce) {
                    $left=$infer($expr->left,$known); $right=$infer($expr->right,$known);
                    if ($left !== null && !($left['nullable'] ?? false)) return $left;
                    return $left !== null && $right !== null
                        && strcasecmp($left['className'],$right['className']) === 0
                        ? ['className'=>$left['className'],
                            'source'=>$left['source'] === 'docblock' || $right['source'] === 'docblock'
                                ? 'docblock' : 'native',
                            'nullable'=>$right['nullable'] ?? false] : null;
                }
                if ($expr instanceof PhpParser\Node\Expr\Ternary) {
                    $left=$infer($expr->if ?? $expr->cond,$known); $right=$infer($expr->else,$known);
                    return $left !== null && $right !== null
                        && strcasecmp($left['className'],$right['className']) === 0
                        ? ['className'=>$left['className'],
                            'source'=>$left['source'] === 'docblock' || $right['source'] === 'docblock'
                                ? 'docblock' : 'native',
                            'nullable'=>($left['nullable'] ?? false) || ($right['nullable'] ?? false)] : null;
                }
                if ($expr instanceof PhpParser\Node\Expr\PropertyFetch
                    && $expr->var instanceof PhpParser\Node\Expr\Variable && $expr->var->name === 'this'
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $type = $properties[$expr->name->toString()] ?? null;
                    return $type === null ? null : ['className'=>$type,'source'=>'native',
                        'nullable'=>$currentClass !== null
                            && ($this->propertyNullableTypes[$key($currentClass,$expr->name->toString())] ?? false)];
                }
                if (($expr instanceof PhpParser\Node\Expr\PropertyFetch
                    || $expr instanceof PhpParser\Node\Expr\NullsafePropertyFetch)
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $receiver=$infer($expr->var,$known);
                    $propertyKey = $receiver === null ? null : $key($receiver['className'],$expr->name->toString());
                    $type=$propertyKey === null ? null : ($this->propertyTypes[$propertyKey] ?? null);
                    return $type === null ? null
                        : ['className'=>$type,'source'=>$receiver['source'],
                            'nullable'=>($receiver['nullable'] ?? false)
                                || ($this->propertyNullableTypes[$propertyKey] ?? false)];
                }
                if ($expr instanceof PhpParser\Node\Expr\StaticCall
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $class = qbPhpName($expr->class,$currentClass);
                    $methodKey = $class === null ? null : $key($class,$expr->name->toString());
                    $type = $methodKey === null ? null : ($this->methodReturns[$methodKey] ?? null);
                    return $type === null ? null : ['className'=>$type,'source'=>'native',
                        'nullable'=>$this->methodNullableReturns[$methodKey] ?? false];
                }
                if (($expr instanceof PhpParser\Node\Expr\MethodCall
                    || $expr instanceof PhpParser\Node\Expr\NullsafeMethodCall)
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $receiver = $infer($expr->var,$known);
                    $returned=$receiver===null ? null : $this->inheritedObjectReturn($receiver['className'],$expr->name->toString());
                    return $returned === null ? null : ['className'=>$returned['className'],'source'=>$receiver['source'],
                        'nullable'=>($receiver['nullable'] ?? false)
                            || $returned['nullable']];
                }
                return null;
            };
            $inferArray = function($expr,array $known,array $arrays) use (&$inferArray,$infer,$key,$currentClass,&$referenceTainted,$unsafeProperties): ?string {
                if ($expr instanceof PhpParser\Node\Expr\CallLike && $expr->isFirstClassCallable()) return null;
                if ($expr instanceof PhpParser\Node\Expr\Variable && is_string($expr->name))
                    return isset($referenceTainted[$expr->name]) || !isset($arrays[$expr->name])
                        ? null : ltrim($arrays[$expr->name],'@');
                if ($currentClass!==null && $expr instanceof PhpParser\Node\Expr\PropertyFetch
                    && $expr->var instanceof PhpParser\Node\Expr\Variable && $expr->var->name==='this'
                    && $expr->name instanceof PhpParser\Node\Identifier
                    && !isset($unsafeProperties[$expr->name->toString()]))
                    return $this->propertyArrayElements[strtolower($currentClass)][$expr->name->toString()] ?? null;
                if ($expr instanceof PhpParser\Node\Expr\ArrayDimFetch) {
                    $element=$inferArray($expr->var,$known,$arrays);
                    return $element !== null && str_ends_with($element,'[]')
                        ? substr($element,0,-2) : null;
                }
                if ($expr instanceof PhpParser\Node\Expr\FuncCall
                    && $expr->name instanceof PhpParser\Node\Name
                    && in_array(strtolower($expr->name->toString()),
                        ['array_pop','array_shift','current','end','reset'],true)
                    && count($expr->args) === 1) {
                    $element=$inferArray($expr->args[0]->value,$known,$arrays);
                    return $element !== null && str_ends_with($element,'[]')
                        ? substr($element,0,-2) : null;
                }
                if (($expr instanceof PhpParser\Node\Expr\StaticCall || $expr instanceof PhpParser\Node\Expr\MethodCall)
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $class = $expr instanceof PhpParser\Node\Expr\StaticCall
                        ? qbPhpName($expr->class,$currentClass)
                        : ($infer($expr->var,$known)['className'] ?? null);
                    return $class === null ? null : ($this->methodArrayElements[$key($class,$expr->name->toString())] ?? null);
                }
                return null;
            };
            $arrayElementReceiver = function($expr, array $types, array $arrays) use ($inferArray): ?array {
                if (!$expr instanceof PhpParser\Node\Expr\ArrayDimFetch) return null;
                // An ordinary variable index is valid with a proven
                // homogeneous array element type. Arbitrary index
                // expressions, append syntax and dynamic array bases are not.
                for ($part = $expr; $part instanceof PhpParser\Node\Expr\ArrayDimFetch; $part = $part->var) {
                    if ($part->dim === null
                        || !($part->dim instanceof PhpParser\Node\Expr\Variable
                            && is_string($part->dim->name))
                        && !$part->dim instanceof PhpParser\Node\Scalar\Int_
                        && !$part->dim instanceof PhpParser\Node\Scalar\String_) return null;
                }
                if (!($part instanceof PhpParser\Node\Expr\Variable && is_string($part->name))
                    && !($part instanceof PhpParser\Node\Expr\PropertyFetch
                        && $part->var instanceof PhpParser\Node\Expr\Variable && $part->var->name==='this'
                        && $part->name instanceof PhpParser\Node\Identifier)) return null;
                $element = $inferArray($expr->var, $types, $arrays);
                if ($element === null || str_ends_with($element, '[]')
                    || !preg_match('/^\\\\?[A-Za-z_][A-Za-z0-9_]*(?:\\\\[A-Za-z_][A-Za-z0-9_]*)*$/D', $element))
                    return null;
                return ['className'=>$element,'source'=>'docblock'];
            };
            // These builtins can replace or add elements through an array
            // argument. They invalidate homogeneous element-type evidence.
            $arrayMutationTargets = function($part, array $types = []) use ($infer,$currentClass,$key): array {
                $byRef = [];
                if ($part instanceof PhpParser\Node\Expr\FuncCall
                    && $part->name instanceof PhpParser\Node\Name) {
                    $name = strtolower(ltrim($part->name->toString(), '\\'));
                    $byRef = in_array($name,
                        ['array_push', 'array_unshift', 'array_splice', 'array_walk', 'array_walk_recursive'], true)
                        ? [['position'=>0,'name'=>'array']] : null;
                    if ($byRef === null) {
                        $qualified = $part->name instanceof PhpParser\Node\Name\FullyQualified
                            ? $name : ($this->namespace === '' ? $name : strtolower($this->namespace) . '\\' . $name);
                        $byRef = $this->functionByRefArgs[$qualified] ?? $this->functionByRefArgs[$name] ?? [];
                    }
                } elseif (($part instanceof PhpParser\Node\Expr\MethodCall
                    || $part instanceof PhpParser\Node\Expr\NullsafeMethodCall)
                    && $part->name instanceof PhpParser\Node\Identifier) {
                    $receiver = $infer($part->var, $types);
                    $class = $receiver['className'] ?? null;
                } elseif ($part instanceof PhpParser\Node\Expr\StaticCall
                    && $part->name instanceof PhpParser\Node\Identifier) {
                    $class = qbPhpName($part->class,$currentClass);
                } else return [];
                if (isset($class) && $class !== null) {
                    // A child may inherit an implementation with by-reference
                    // parameters. A declared override takes precedence.
                    foreach (explode('|',$class) as $receiverClass) {
                        for ($depth = 0; $depth < 24; $depth++) {
                            $signature = $key($receiverClass,$part->name->toString());
                            if (array_key_exists($signature,$this->methodByRefArgs)) {
                                $byRef = array_merge($byRef,$this->methodByRefArgs[$signature] ?? []);
                                break;
                            }
                            $receiverClass = $this->classParents[strtolower(ltrim($receiverClass,'\\'))] ?? null;
                            if ($receiverClass === null) break;
                        }
                    }
                }
                $names = [];
                foreach ($part->args as $index => $arg) {
                    if (!$arg instanceof PhpParser\Node\Arg
                        || !$arg->value instanceof PhpParser\Node\Expr\Variable
                        || !is_string($arg->value->name)) continue;
                    foreach ($byRef as $parameter) {
                        if ($arg->name !== null
                            ? strcasecmp($arg->name->toString(), $parameter['name']) !== 0
                            : $index !== $parameter['position']) continue;
                        $names[] = $arg->value->name;
                    }
                }
                return array_values(array_unique($names));
            };
            $modified = function($part,array &$names,array $types = []) use (&$modified,$arrayMutationTargets): void {
                if (is_array($part)) { foreach ($part as $entry) $modified($entry,$names,$types); return; }
                if (!$part instanceof PhpParser\Node || $part instanceof PhpParser\Node\FunctionLike
                    || $part instanceof PhpParser\Node\Stmt\ClassLike) return;
                foreach ($arrayMutationTargets($part,$types) as $name) $names[$name] = true;
                if ($part instanceof PhpParser\Node\Expr\AssignRef) {
                    foreach ([$part->var,$part->expr] as $value)
                        if ($value instanceof PhpParser\Node\Expr\Variable && is_string($value->name))
                            $names[$value->name] = true;
                }
                if ($part instanceof PhpParser\Node\Stmt\Unset_) {
                    foreach ($part->vars as $value) {
                        while ($value instanceof PhpParser\Node\Expr\ArrayDimFetch) $value=$value->var;
                        if ($value instanceof PhpParser\Node\Expr\Variable && is_string($value->name))
                            $names[$value->name] = true;
                    }
                }
                if (($part instanceof PhpParser\Node\Expr\Assign || $part instanceof PhpParser\Node\Expr\AssignOp)
                    && $part->var instanceof PhpParser\Node\Expr\Variable && is_string($part->var->name)) $names[$part->var->name]=true;
                if (($part instanceof PhpParser\Node\Expr\Assign || $part instanceof PhpParser\Node\Expr\AssignOp)
                    && $part->var instanceof PhpParser\Node\Expr\ArrayDimFetch) {
                    $base = $part->var;
                    while ($base instanceof PhpParser\Node\Expr\ArrayDimFetch) $base = $base->var;
                    if ($base instanceof PhpParser\Node\Expr\Variable && is_string($base->name))
                        $names[$base->name] = true;
                }
                if ($part instanceof PhpParser\Node\Stmt\Foreach_) {
                    foreach ([$part->valueVar,$part->keyVar] as $bound)
                        if ($bound instanceof PhpParser\Node\Expr\Variable && is_string($bound->name)) $names[$bound->name]=true;
                    if ($part->byRef) {
                        $base=$part->expr;
                        while ($base instanceof PhpParser\Node\Expr\ArrayDimFetch) $base=$base->var;
                        if ($base instanceof PhpParser\Node\Expr\Variable && is_string($base->name))
                            $names[$base->name]=true;
                    }
                }
                foreach ($part->getSubNodeNames() as $field) $modified($part->$field,$names,$types);
            };
            $activeInlineHints = [];
            $unknownForeachValues=[];
            $adjacentInitializers=[]; $loopCarriedElse=[];
            $walk = function($part,array &$types,array &$arrays) use (&$walk,$infer,$inferArray,$arrayElementReceiver,$arrayMutationTargets,$modified,&$referenceTainted,&$calls,&$unresolved,&$propertyAccesses,$currentClass,$function,$inlineHintParams,&$activeInlineHints,&$unknownForeachValues,&$adjacentInitializers,&$loopCarriedElse): void {
                if (is_array($part)) {
                    $previous=null;
                    foreach ($part as $entry) {
                        if ($previous instanceof PhpParser\Node\Stmt\Expression
                            && $previous->expr instanceof PhpParser\Node\Expr\Assign
                            && $previous->expr->var instanceof PhpParser\Node\Expr\Variable
                            && is_string($previous->expr->var->name) && $entry instanceof PhpParser\Node\Stmt) {
                            $rhs=$previous->expr->expr;
                            if (($rhs instanceof PhpParser\Node\Expr\ConstFetch && strtolower($rhs->name->toString())==='null')
                                || ($rhs instanceof PhpParser\Node\Expr\New_ && $rhs->class instanceof PhpParser\Node\Expr\Variable))
                                $adjacentInitializers[spl_object_id($entry)]=[$previous->expr->var->name,$rhs];
                        }
                        $walk($entry,$types,$arrays);
                        if ($entry instanceof PhpParser\Node\Stmt) unset($adjacentInitializers[spl_object_id($entry)]);
                        $previous=$entry;
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\Closure) {
                    $captured = [];
                    $changed = [];
                    $modified($part->stmts,$changed,$types);
                    foreach ($part->uses as $use) {
                        $name = $use->var instanceof PhpParser\Node\Expr\Variable ? $use->var->name : null;
                        if ($use->byRef && is_string($name)) {
                            // A by-ref capture that can write this variable
                            // can mutate it after a later assignment. Merely
                            // observing an object through a reference does not
                            // invalidate a subsequent by-value capture.
                            if (isset($changed[$name])) {
                                $referenceTainted[$name] = true;
                                unset($types[$name],$arrays[$name]);
                            }
                            continue;
                        }
                        if (!$use->byRef && is_string($name) && !isset($referenceTainted[$name])
                            && isset($types[$name]) && !($types[$name]['nullable'] ?? false))
                            $captured[$name] = $types[$name];
                    }
                    $this->closureCaptures[spl_object_id($part)] = $captured;
                    return;
                }
                if (!$part instanceof PhpParser\Node || $part instanceof PhpParser\Node\FunctionLike
                    || $part instanceof PhpParser\Node\Stmt\ClassLike) return;
                // H6: a documented dynamic construction immediately before a
                // direct call can establish a bounded union for that call only.
                if ($part instanceof PhpParser\Node\Stmt\Expression
                    && $part->expr instanceof PhpParser\Node\Expr\MethodCall
                    && $part->expr->var instanceof PhpParser\Node\Expr\Variable
                    && is_string($part->expr->var->name)) {
                    $id=spl_object_id($part); $name=$part->expr->var->name;
                    $init=$adjacentInitializers[$id] ?? null;
                    if ($init!==null && $init[0]===$name && $init[1] instanceof PhpParser\Node\Expr\New_
                        && !isset($referenceTainted[$name]) && !isset($activeInlineHints[$id])
                        && !isset($types[$name]) && !isset($arrays[$name])) {
                        $annotation=qbPhpNamedVar(qbPhpVarDoc($part),$name);
                        $union=$annotation!==null && str_contains($annotation,'|') ? qbPhpDocUnion($annotation,$this->namespace,$this->aliases) : null;
                        if ($union!==null && str_contains($union,'|')) {
                            $activeInlineHints[$id]=true;
                            $types[$name]=['className'=>$union,'source'=>'docblock'];
                            $walk($part,$types,$arrays);
                            unset($activeInlineHints[$id],$types[$name],$arrays[$name]);
                            return;
                        }
                    }
                }
                // An explicit single-class @var on a non-assignment statement
                // can narrow an otherwise unknown object parameter throughout
                // that statement (including conditions and nested blocks).
                // Never export that temporary assumption to sibling paths.
                if ($part instanceof PhpParser\Node\Stmt
                    && !($part instanceof PhpParser\Node\Stmt\Expression && $part->expr instanceof PhpParser\Node\Expr\Assign)
                    && !$part instanceof PhpParser\Node\Stmt\Foreach_
                    && !isset($activeInlineHints[spl_object_id($part)])) {
                    $doc=qbPhpVarDoc($part);
                    if ($doc !== null && preg_match_all('/@var\s+(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*)\s+\$([A-Za-z_][A-Za-z0-9_]*)\b/i',
                        $doc,$annotations,PREG_SET_ORDER) === 1) {
                        $name=$annotations[0][2];
                        if (isset($inlineHintParams[$name]) && !isset($referenceTainted[$name])
                            && !isset($types[$name]) && !isset($arrays[$name])) {
                            $type=qbPhpDocArray('/** @return '.$annotations[0][1].'[] */','return',$this->namespace,$this->aliases);
                            if ($type !== null && !str_ends_with($type,'[]')) {
                                $id=spl_object_id($part);
                                $activeInlineHints[$id]=true;
                                $types[$name]=['className'=>$type,'source'=>'docblock'];
                                $walk($part,$types,$arrays);
                                unset($activeInlineHints[$id],$types[$name],$arrays[$name]);
                                return;
                            }
                        }
                    }
                }
                if ($part instanceof PhpParser\Node\Expr\FuncCall) {
                    foreach ($part->getSubNodeNames() as $field) $walk($part->$field,$types,$arrays);
                    foreach ($arrayMutationTargets($part,$types) as $name) unset($types[$name],$arrays[$name]);
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\AssignRef) {
                    $walk($part->expr,$types,$arrays);
                    // Both roots can be mutated through the other alias even
                    // after a later assignment or a flow-branch join.
                    foreach ([$part->var,$part->expr] as $value) {
                        while ($value instanceof PhpParser\Node\Expr\ArrayDimFetch) $value=$value->var;
                        if ($value instanceof PhpParser\Node\Expr\Variable && is_string($value->name)) {
                            $referenceTainted[$value->name] = true;
                            unset($arrays[$value->name],$types[$value->name]);
                        }
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\Unset_) {
                    $changed=[]; $modified($part,$changed,$types);
                    foreach ($changed as $name=>$_) unset($types[$name],$arrays[$name]);
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\Expression && $part->expr instanceof PhpParser\Node\Expr\Assign) {
                    $walk($part->expr,$types,$arrays);
                    $name = $part->expr->var instanceof PhpParser\Node\Expr\Variable ? $part->expr->var->name : null;
                    $doc=qbPhpVarDoc($part);
                    $hint = qbPhpDocArray($doc,'var',$this->namespace,$this->aliases);
                    if (is_string($name) && $hint !== null) {
                        // Only an explicitly annotated local empty array may
                        // trust subsequent unknown variable elements. Keep this
                        // provenance in the fact through existing branch joins.
                        $named=qbPhpNamedVar($doc,$name);
                        $explicit=$named!==null && !str_contains($named,'|')
                            && qbPhpDocArray('/** @var '.$named.' */','var',$this->namespace,$this->aliases)===$hint
                            && $part->expr->expr instanceof PhpParser\Node\Expr\Array_
                            && !$part->expr->expr->items && !isset($referenceTainted[$name]);
                        $arrays[$name]=($explicit ? '@' : '').$hint;
                    }
                    if (is_string($name) && !isset($referenceTainted[$name]) && $doc !== null
                        && preg_match('/@var\s+(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*)\s+\$([A-Za-z_][A-Za-z0-9_]*)/i',
                            $doc,$annotation)
                        && $annotation[2] === $name) {
                        $type=qbPhpDocArray('/** @return '.$annotation[1].'[] */',
                            'return',$this->namespace,$this->aliases);
                        if ($type !== null && !str_ends_with($type,'[]')
                            && (!str_starts_with($doc,'/**@var') || !isset($types[$name])
                                || qbPhpIsSubtype($type,$types[$name]['className'],$this->classAncestors)))
                            $types[$name]=['className'=>$type,'source'=>'docblock'];
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\Assign) {
                    if ($part->var instanceof PhpParser\Node\Expr\ArrayDimFetch) {
                        $walk($part->expr,$types,$arrays);
                        $walk($part->var,$types,$arrays);
                        $base=$part->var;
                        while ($base instanceof PhpParser\Node\Expr\ArrayDimFetch) $base=$base->var;
                        if ($base instanceof PhpParser\Node\Expr\Variable && is_string($base->name)) {
                            $name=$base->name;
                            $fact=$arrays[$name] ?? '';
                            $value=$infer($part->expr,$types);
                            $expected=ltrim($fact,'@');
                            $direct=$part->var->var===$base;
                            $compatible=$direct && $fact!=='' && !isset($referenceTainted[$name])
                                && !str_ends_with($expected,'[]') && $value!==null && !($value['nullable'] ?? false)
                                && qbPhpIsSubtype($value['className'],$expected,$this->classAncestors);
                            $trustedUnknown=$direct && str_starts_with($fact,'@') && $value===null
                                && $part->expr instanceof PhpParser\Node\Expr\Variable && is_string($part->expr->name)
                                && isset($unknownForeachValues[$part->expr->name])
                                && !isset($referenceTainted[$part->expr->name]) && !isset($arrays[$part->expr->name])
                                && !isset($referenceTainted[$name]) && !str_ends_with($expected,'[]');
                            if (!$compatible && !$trustedUnknown) unset($arrays[$name]);
                        }
                        return;
                    }
                    if ($part->var instanceof PhpParser\Node\Expr\PropertyFetch
                        && $part->var->name instanceof PhpParser\Node\Identifier) {
                        $receiver = $infer($part->var->var, $types);
                        $range = $this->range($part->var->name);
                        if ($receiver !== null && !str_contains($receiver['className'],'|') && $range !== null) {
                            $propertyAccesses[] = ['className'=>$receiver['className'],
                                'name'=>$part->var->name->toString(),'nameRange'=>$range,'kind'=>'writes',
                                'evidenceSource'=>$receiver['source']];
                        }
                        $walk($part->var->var, $types, $arrays);
                    }
                    $walk($part->expr,$types,$arrays);
                    if ($part->var instanceof PhpParser\Node\Expr\Variable && is_string($part->var->name)) {
                        $name=$part->var->name; $type=$infer($part->expr,$types);
                        $item = null;
                        if ($part->expr instanceof PhpParser\Node\Expr\ArrayDimFetch) {
                            $item=$inferArray($part->expr->var,$types,$arrays);
                        } elseif ($part->expr instanceof PhpParser\Node\Expr\FuncCall
                            && $part->expr->name instanceof PhpParser\Node\Name
                            && in_array(strtolower($part->expr->name->toString()),
                                ['array_pop','array_shift','current','end','reset'],true)
                            && count($part->expr->args) === 1) {
                            $item=$inferArray($part->expr->args[0]->value,$types,$arrays);
                        }
                        if ($item !== null && !str_ends_with($item,'[]')) {
                            $type=['className'=>$item,'source'=>'docblock'];
                        }
                        if ($type!==null) $types[$name]=$type; else unset($types[$name]);
                        $element=$inferArray($part->expr,$types,$arrays);
                        if ($item !== null && str_ends_with($item,'[]')) $element=substr($item,0,-2);
                        if ($element!==null) $arrays[$name]=$element; else unset($arrays[$name]);
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\If_) {
                    $walk($part->cond,$types,$arrays);
                    $before=$types; $beforeArrays=$arrays; $beforeTaint=$referenceTainted;
                    $then=$before; $thenArrays=$beforeArrays;
                    $otherwise=$before;
                    $carried=$loopCarriedElse[spl_object_id($part)] ?? null;
                    if ($carried!==null) $otherwise[$carried[0]]=$carried[1];
                    // A false instanceof test has the positive class fact on
                    // the opposite path. Join only facts that survive every
                    // branch; the create path must independently establish it.
                    $negativeInstanceof=null;
                    if ($part->cond instanceof PhpParser\Node\Expr\BooleanNot
                        && $part->cond->expr instanceof PhpParser\Node\Expr\Instanceof_)
                        $negativeInstanceof=$part->cond->expr;
                    elseif ($part->cond instanceof PhpParser\Node\Expr\BinaryOp\Identical) {
                        $left=$part->cond->left; $right=$part->cond->right;
                        if ($left instanceof PhpParser\Node\Expr\ConstFetch) { $swap=$left; $left=$right; $right=$swap; }
                        if ($left instanceof PhpParser\Node\Expr\Instanceof_
                            && $right instanceof PhpParser\Node\Expr\ConstFetch
                            && strtolower($right->name->toString()) === 'false') $negativeInstanceof=$left;
                    }
                    if (!$part->elseifs && $negativeInstanceof !== null
                        && $negativeInstanceof->expr instanceof PhpParser\Node\Expr\Variable
                        && is_string($negativeInstanceof->expr->name)) {
                        $name=$negativeInstanceof->expr->name;
                        $narrow=qbPhpName($negativeInstanceof->class,$currentClass);
                        if ($narrow !== null && isset($before[$name]) && !isset($beforeTaint[$name])
                            && strcasecmp($before[$name]['className'],$narrow) === 0) {
                            unset($then[$name]);
                            $otherwise[$name]=$before[$name];
                            $otherwise[$name]['nullable']=false;
                        }
                    }
                    if ($part->cond instanceof PhpParser\Node\Expr\Instanceof_
                        && $part->cond->expr instanceof PhpParser\Node\Expr\Variable
                        && is_string($part->cond->expr->name)) {
                        $narrow=qbPhpName($part->cond->class,$currentClass);
                        if ($narrow!==null) $then[$part->cond->expr->name]=['className'=>$narrow,'source'=>'native'];
                    }
                    $walk($part->stmts,$then,$thenArrays);
                    $branches=[$then]; $arrayBranches=[$thenArrays]; $taintBranches=[$referenceTainted];
                    foreach ($part->elseifs as $arm) {
                        $tmp=$before; $tmpArrays=$beforeArrays;
                        $referenceTainted=$beforeTaint;
                        $walk($arm,$tmp,$tmpArrays);
                        $branches[]=$tmp; $arrayBranches[]=$tmpArrays;
                        $taintBranches[]=$referenceTainted;
                    }
                    if ($part->else!==null) {
                        $tmp=$otherwise; $tmpArrays=$beforeArrays;
                        $referenceTainted=$beforeTaint;
                        $walk($part->else,$tmp,$tmpArrays);
                        $branches[]=$tmp; $arrayBranches[]=$tmpArrays;
                        $taintBranches[]=$referenceTainted;
                    } else {
                        $branches[]=$otherwise; $arrayBranches[]=$beforeArrays;
                        $taintBranches[]=$beforeTaint;
                    }
                    $referenceTainted=$beforeTaint;
                    $changed=[]; $modified($part,$changed,$before);
                    // Branch-local receivers can invalidate a known variable
                    // through a by-reference call missed by the pre-branch scan.
                    foreach (array_unique([...array_keys($changed), ...array_keys($before)]) as $name) {
                        $candidate=$branches[0][$name] ?? null;
                        foreach ($branches as $branch) {
                            $other=$branch[$name] ?? null;
                            if ($candidate===null || $other===null
                                || strcasecmp($candidate['className'],$other['className']) !== 0) {
                                $candidate=null; break;
                            }
                            if ($other['source']==='docblock') $candidate['source']='docblock';
                            if ($other['nullable'] ?? false) $candidate['nullable']=true;
                        }
                        if ($candidate!==null) $types[$name]=$candidate; else unset($types[$name]);
                    }
                    // Join array element evidence once, including mutations
                    // through receivers first created inside a branch.
                    foreach (array_unique([...array_keys($changed), ...array_keys($beforeArrays)]) as $name) {
                        $element=$arrayBranches[0][$name] ?? null;
                        foreach ($arrayBranches as $branch) {
                            if ($element===null || !isset($branch[$name])
                                || strcasecmp($branch[$name],$element) !== 0) { $element=null; break; }
                        }
                        if ($element!==null) $arrays[$name]=$element; else unset($arrays[$name]);
                    }
                    foreach ($taintBranches as $tainted) $referenceTainted += $tainted;
                    foreach ($referenceTainted as $name=>$_) unset($types[$name],$arrays[$name]);
                    // A directly terminating guard has no fallthrough fact
                    // from its rejected arm. Restore only the checked variable,
                    // not unrelated mutations (notably on loop exits).
                    $last=$part->stmts ? $part->stmts[count($part->stmts)-1] : null;
                    $terminal=$last instanceof PhpParser\Node\Stmt\Return_
                        || ($last instanceof PhpParser\Node\Stmt\Expression
                            && ($last->expr instanceof PhpParser\Node\Expr\Throw_
                                || $last->expr instanceof PhpParser\Node\Expr\Exit_));
                    // Only straight-line prefixes are proven to reach a direct
                    // return/throw/exit. Loop transfers with earlier mutations
                    // need separate loop-exit facts, so remain conservative.
                    if ($terminal) {
                        foreach (array_slice($part->stmts,0,-1) as $prefix) {
                            if (!$prefix instanceof PhpParser\Node\Stmt\Expression
                                && !$prefix instanceof PhpParser\Node\Stmt\Nop) { $terminal=false; break; }
                        }
                    } elseif (count($part->stmts) === 1
                        && ($last instanceof PhpParser\Node\Stmt\Continue_ || $last instanceof PhpParser\Node\Stmt\Break_)) {
                        $terminal=$last->num === null || $last->num instanceof PhpParser\Node\Scalar\Int_;
                    }
                    if (!$part->elseifs && $part->else === null && $terminal) {
                        $cond=$part->cond;
                        if ($negativeInstanceof !== null
                            && $negativeInstanceof->expr instanceof PhpParser\Node\Expr\Variable
                            && is_string($negativeInstanceof->expr->name)) {
                            $name=$negativeInstanceof->expr->name;
                            $narrow=qbPhpName($negativeInstanceof->class,$currentClass);
                            if ($narrow!==null && !isset($referenceTainted[$name])) {
                                $types[$name]=['className'=>$narrow,'source'=>'native','nullable'=>false];
                            }
                        } elseif ($cond instanceof PhpParser\Node\Expr\BinaryOp\Identical) {
                            $left=$cond->left; $right=$cond->right;
                            if ($left instanceof PhpParser\Node\Expr\ConstFetch) { $tmp=$left; $left=$right; $right=$tmp; }
                            if ($left instanceof PhpParser\Node\Expr\Variable && is_string($left->name)
                                && $right instanceof PhpParser\Node\Expr\ConstFetch
                                && strtolower($right->name->toString()) === 'null'
                                && isset($before[$left->name]) && !isset($referenceTainted[$left->name])) {
                                $types[$left->name]=$before[$left->name];
                                $types[$left->name]['nullable']=false;
                            }
                        }
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\Foreach_) {
                    $walk($part->expr,$types,$arrays);
                    $tmp=$types; $tmpArrays=$arrays;
                    $outerUnknown=$unknownForeachValues;
                    if ($part->valueVar instanceof PhpParser\Node\Expr\Variable && is_string($part->valueVar->name)) {
                        $name=$part->valueVar->name; $element=$inferArray($part->expr,$types,$arrays);
                        unset($unknownForeachValues[$name]);
                        if ($element===null && !$part->byRef && !isset($referenceTainted[$name])) {
                            $annotation=qbPhpNamedVar($part->getDocComment()?->getText(),$name);
                            // First executable non-assignment expression can
                            // document the newly bound unknown loop value.
                            $first=$part->stmts[0] ?? null;
                            if ($annotation===null && $first instanceof PhpParser\Node\Stmt\Expression
                                && $first->expr instanceof PhpParser\Node\Expr\MethodCall
                                && $first->expr->var instanceof PhpParser\Node\Expr\Variable
                                && $first->expr->var->name===$name)
                                $annotation=qbPhpNamedVar($first->getDocComment()?->getText(),$name);
                            if ($annotation!==null) {
                                $class=qbPhpDocUnion($annotation,$this->namespace,$this->aliases);
                                $nested=str_contains($annotation,'|') ? null : qbPhpDocArray('/** @var '.$annotation.' */','var',$this->namespace,$this->aliases);
                                $element=$class ?? ($nested===null ? null : $nested.'[]');
                            }
                        }
                        if ($element!==null && !str_ends_with($element,'[]')) {
                            $tmp[$name]=['className'=>$element,'source'=>'docblock'];
                            unset($tmpArrays[$name]);
                        } elseif ($element!==null) {
                            unset($tmp[$name]);
                            $tmpArrays[$name]=substr($element,0,-2);
                        } else {
                            unset($tmp[$name],$tmpArrays[$name]);
                            // A local documented empty array is a contract for
                            // collecting untouched values from an untyped input
                            // loop, not for arbitrary unknown/scalar assignments.
                            if (!$part->byRef && !isset($referenceTainted[$name])
                                && array_filter($arrays,static fn($fact)=>str_starts_with($fact,'@'))) {
                                $bodyChanges=[]; $modified($part->stmts,$bodyChanges,$tmp);
                                $escaped=(new PhpParser\NodeFinder())->findFirst($part->stmts,static fn($n)=>
                                    ($n instanceof PhpParser\Node\Arg && $n->value instanceof PhpParser\Node\Expr\Variable
                                        && $n->value->name===$name));
                                if (!isset($bodyChanges[$name]) && $escaped===null) $unknownForeachValues[$name]=true;
                            }
                        }
                    }
                    if ($part->keyVar instanceof PhpParser\Node\Expr\Variable && is_string($part->keyVar->name))
                        unset($tmp[$part->keyVar->name],$tmpArrays[$part->keyVar->name],$unknownForeachValues[$part->keyVar->name]);
                    if ($part->byRef && $part->expr instanceof PhpParser\Node\Expr\Variable
                        && is_string($part->expr->name))
                        unset($tmpArrays[$part->expr->name]);
                    // H4: prove the exact null accumulator shape. The first
                    // iteration enters the assignment arm; subsequent ones
                    // can enter else only with the same documented element.
                    $init=$adjacentInitializers[spl_object_id($part)] ?? null;
                    $guard=count($part->stmts)===1 ? $part->stmts[0] : null;
                    $guardId=null;
                    if ($init!==null && $init[1] instanceof PhpParser\Node\Expr\ConstFetch
                        && !$part->byRef && $guard instanceof PhpParser\Node\Stmt\If_
                        && !$guard->elseifs && $guard->else!==null
                        && $guard->cond instanceof PhpParser\Node\Expr\BinaryOp\Identical
                        && $part->valueVar instanceof PhpParser\Node\Expr\Variable && is_string($part->valueVar->name)) {
                        $base=$init[0]; $valueName=$part->valueVar->name;
                        $left=$guard->cond->left; $right=$guard->cond->right;
                        if ($left instanceof PhpParser\Node\Expr\ConstFetch) { $swap=$left; $left=$right; $right=$swap; }
                        $first=$guard->stmts[0] ?? null;
                        $assignment=$first instanceof PhpParser\Node\Stmt\Expression ? $first->expr : null;
                        $fact=$tmp[$valueName] ?? null;
                        if ($base!==$valueName && !isset($referenceTainted[$base]) && !isset($referenceTainted[$valueName])
                            && !($part->keyVar instanceof PhpParser\Node\Expr\Variable && $part->keyVar->name===$base)
                            && $fact!==null && !str_contains($fact['className'],'|') && !($fact['nullable'] ?? false)
                            && $left instanceof PhpParser\Node\Expr\Variable && $left->name===$base
                            && $right instanceof PhpParser\Node\Expr\ConstFetch && strtolower($right->name->toString())==='null'
                            && $assignment instanceof PhpParser\Node\Expr\Assign
                            && $assignment->var instanceof PhpParser\Node\Expr\Variable && $assignment->var->name===$base
                            && $assignment->expr instanceof PhpParser\Node\Expr\Variable && $assignment->expr->name===$valueName) {
                            $rest=[...array_slice($guard->stmts,1),...$guard->else->stmts];
                            $changed=[]; $modified($rest,$changed,$tmp+[$base=>$fact]);
                            $escaped=(new PhpParser\NodeFinder())->findFirst($rest,static fn($n)=>
                                ($n instanceof PhpParser\Node\Arg && $n->value instanceof PhpParser\Node\Expr\Variable && $n->value->name===$base)
                                || ($n instanceof PhpParser\Node\ClosureUse && $n->byRef && $n->var->name===$base));
                            if (!isset($changed[$base]) && $escaped===null) {
                                $guardId=spl_object_id($guard);
                                $loopCarriedElse[$guardId]=[$base,$fact];
                            }
                        }
                    }
                    $walk($part->stmts,$tmp,$tmpArrays);
                    if ($guardId!==null) unset($loopCarriedElse[$guardId]);
                    $unknownForeachValues=$outerUnknown;
                    $changed=[]; $modified($part,$changed,$types);
                    foreach ($changed as $name=>$_) {
                        if (!isset($types[$name],$tmp[$name])
                            || strcasecmp($types[$name]['className'],$tmp[$name]['className']) !== 0) {
                            unset($types[$name]);
                        }
                        if (!isset($arrays[$name],$tmpArrays[$name])
                            || strcasecmp($arrays[$name],$tmpArrays[$name]) !== 0) unset($arrays[$name]);
                    }
                    foreach (array_keys($arrays) as $name) {
                        if (!isset($tmpArrays[$name]) || strcasecmp($arrays[$name],$tmpArrays[$name])!==0)
                            unset($arrays[$name]);
                    }
                    if ($part->byRef && $part->expr instanceof PhpParser\Node\Expr\Variable
                        && is_string($part->expr->name)) unset($arrays[$part->expr->name]);
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\TryCatch) {
                    // Catch may execute before any assignment inside try.
                    // Re-analyze every arm from the pre-try facts, and discard
                    // facts touched anywhere before continuing after try.
                    $beforeTaint=$referenceTainted;
                    $tryTypes=$types; $tryArrays=$arrays;
                    foreach ($part->stmts as $stmt) {
                        $walk($stmt,$tryTypes,$tryArrays);
                        // An unconditional throw makes later try statements
                        // unreachable, including reference aliases.
                        if ($stmt instanceof PhpParser\Node\Stmt\Expression
                            && $stmt->expr instanceof PhpParser\Node\Expr\Throw_) break;
                    }
                    $taintArms=[$referenceTainted];
                    foreach ($part->catches as $catch) {
                        $catchTypes=$types; $catchArrays=$arrays;
                        $referenceTainted=$taintArms[0];
                        $walk($catch,$catchTypes,$catchArrays);
                        $taintArms[]=$referenceTainted;
                    }
                    if ($part->finally !== null) {
                        $finallyTypes=$types; $finallyArrays=$arrays;
                        $referenceTainted=$beforeTaint;
                        foreach ($taintArms as $taint) $referenceTainted += $taint;
                        $walk($part->finally,$finallyTypes,$finallyArrays);
                        $taintArms[]=$referenceTainted;
                    }
                    $referenceTainted=$beforeTaint;
                    foreach ($taintArms as $taint) $referenceTainted += $taint;
                    $changed=[]; $modified($part,$changed,$types);
                    foreach ($changed as $name=>$_) unset($types[$name],$arrays[$name]);
                    foreach ($referenceTainted as $name=>$_) unset($types[$name],$arrays[$name]);
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\Switch_) {
                    $walk($part->cond,$types,$arrays);
                    $beforeTypes=$types; $beforeArrays=$arrays;
                    $beforeTaint=$referenceTainted;
                    $fallthrough=false;
                    $fallthroughTypes=[]; $fallthroughArrays=[]; $fallthroughTaint=$beforeTaint;
                    $taintArms=[$beforeTaint];
                    $exitTypes=[]; $simpleSwitch=true; $hasDefault=false;
                    foreach ($part->cases as $case) {
                        if ($case->cond===null) $hasDefault=true;
                        elseif (!$case->cond instanceof PhpParser\Node\Scalar) $simpleSwitch=false;
                        $caseTypes=$beforeTypes; $caseArrays=$beforeArrays;
                        if ($fallthrough) {
                            // Each case is directly enterable, or reachable
                            // from the previous case without a break.
                            foreach ($caseTypes as $name=>$type) {
                                if (!isset($fallthroughTypes[$name])
                                    || strcasecmp($type['className'],$fallthroughTypes[$name]['className'])!==0)
                                    unset($caseTypes[$name]);
                            }
                            foreach ($caseArrays as $name=>$element) {
                                if (!isset($fallthroughArrays[$name])
                                    || strcasecmp($element,$fallthroughArrays[$name])!==0)
                                    unset($caseArrays[$name]);
                            }
                        }
                        $referenceTainted=$fallthrough ? ($beforeTaint + $fallthroughTaint) : $beforeTaint;
                        if ($case->cond !== null) $walk($case->cond,$caseTypes,$caseArrays);
                        $walk($case->stmts,$caseTypes,$caseArrays);
                        $taintArms[]=$referenceTainted;
                        $last=$case->stmts ? $case->stmts[count($case->stmts)-1] : null;
                        // Only straight-line, explicitly terminating cases
                        // have proven exits; leave complex switches unchanged.
                        foreach (array_slice($case->stmts,0,-1) as $prefix)
                            if (!$prefix instanceof PhpParser\Node\Stmt\Expression && !$prefix instanceof PhpParser\Node\Stmt\Nop) $simpleSwitch=false;
                        if ($last instanceof PhpParser\Node\Stmt\Break_ && $last->num===null) {
                            $exitTypes[]=$caseTypes;
                        } elseif (!$last instanceof PhpParser\Node\Stmt\Return_
                            && !($last instanceof PhpParser\Node\Stmt\Expression
                                && ($last->expr instanceof PhpParser\Node\Expr\Throw_ || $last->expr instanceof PhpParser\Node\Expr\Exit_))) $simpleSwitch=false;
                        $fallthrough=!($last instanceof PhpParser\Node\Stmt\Break_
                            || $last instanceof PhpParser\Node\Stmt\Return_
                            || ($last instanceof PhpParser\Node\Stmt\Expression
                                && $last->expr instanceof PhpParser\Node\Expr\Throw_));
                        $fallthroughTypes=$caseTypes;
                        $fallthroughArrays=$caseArrays;
                        $fallthroughTaint=$referenceTainted;
                    }
                    $referenceTainted=$beforeTaint;
                    $changed=[]; $modified($part,$changed,$types);
                    foreach ($changed as $name=>$_) unset($types[$name],$arrays[$name]);
                    if (!$hasDefault) $exitTypes[]=$beforeTypes;
                    if ($simpleSwitch && $exitTypes) {
                        foreach (array_keys($beforeTypes) as $name) {
                            $candidate=$exitTypes[0][$name] ?? null;
                            foreach ($exitTypes as $branch) {
                                $other=$branch[$name] ?? null;
                                if ($candidate===null || $other===null || strcasecmp($candidate['className'],$other['className'])!==0) { $candidate=null; break; }
                                if ($other['source']==='docblock') $candidate['source']='docblock';
                                if ($other['nullable'] ?? false) $candidate['nullable']=true;
                            }
                            if ($candidate!==null) $types[$name]=$candidate;
                        }
                    }
                    foreach ($taintArms as $taint) $referenceTainted += $taint;
                    foreach ($referenceTainted as $name=>$_) unset($types[$name],$arrays[$name]);
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\For_ || $part instanceof PhpParser\Node\Stmt\While_
                    || $part instanceof PhpParser\Node\Stmt\Do_
                ) {
                    $tmp=$types; $tmpArrays=$arrays;
                    foreach ($part->getSubNodeNames() as $field) $walk($part->$field,$tmp,$tmpArrays);
                    $changed=[]; $modified($part,$changed,$types);
                    $loop = $part instanceof PhpParser\Node\Stmt\For_
                        || $part instanceof PhpParser\Node\Stmt\While_
                        || $part instanceof PhpParser\Node\Stmt\Do_;
                    foreach ($changed as $name=>$_) {
                        if (!$loop || !isset($types[$name],$tmp[$name])
                            || strcasecmp($types[$name]['className'],$tmp[$name]['className']) !== 0) {
                            unset($types[$name]);
                        }
                        if (!$loop || !isset($arrays[$name],$tmpArrays[$name])
                            || strcasecmp($arrays[$name],$tmpArrays[$name]) !== 0) unset($arrays[$name]);
                    }
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\PropertyFetch
                    && $part->name instanceof PhpParser\Node\Identifier) {
                    $receiver = $infer($part->var, $types);
                    $range = $this->range($part->name);
                    if ($receiver !== null && !str_contains($receiver['className'],'|') && $range !== null) {
                        $propertyAccesses[] = ['className'=>$receiver['className'],
                            'name'=>$part->name->toString(),'nameRange'=>$range,'kind'=>'reads',
                            'evidenceSource'=>$receiver['source']];
                    }
                }
                if ($part instanceof PhpParser\Node\Expr\AssignOp && $part->var instanceof PhpParser\Node\Expr\Variable
                    && is_string($part->var->name)) unset($types[$part->var->name],$arrays[$part->var->name]);
                if ($part instanceof PhpParser\Node\Expr\AssignOp
                    && $part->var instanceof PhpParser\Node\Expr\ArrayDimFetch) {
                    $base=$part->var;
                    while ($base instanceof PhpParser\Node\Expr\ArrayDimFetch) $base=$base->var;
                    if ($base instanceof PhpParser\Node\Expr\Variable && is_string($base->name))
                        unset($arrays[$base->name]);
                }
                if ($part instanceof PhpParser\Node\Expr\StaticCall
                    && !$part->isFirstClassCallable()
                    && $part->name instanceof PhpParser\Node\Identifier
                    && ($range = $this->range($part->name)) !== null) {
                    $special = $part->class instanceof PhpParser\Node\Name
                        ? strtolower($part->class->toString()) : null;
                    // Late static binding and dynamic class names do not have
                    // one proved receiver. Parent/self are statically bound.
                    $class = $special === 'static' ? null
                        : ($special === 'parent'
                            ? ($this->classStack
                                ? (array_values(array_filter(
                                    $this->classStack[count($this->classStack)-1]['ancestors'] ?? [],
                                    static fn($entry) => $entry['relation'] === 'extends'))[0]['className'] ?? null)
                                : null)
                            : qbPhpName($part->class, $currentClass));
                    if ($class !== null) $calls[] = ['className'=>$class,
                        'name'=>$part->name->toString(),'nameRange'=>$range,'evidenceSource'=>'native','callStyle'=>'static'];
                    else $unresolved[] = ['name'=>$part->name->toString(),'nameRange'=>$range];
                }
                if (($part instanceof PhpParser\Node\Expr\MethodCall || $part instanceof PhpParser\Node\Expr\NullsafeMethodCall)
                    && !$part->isFirstClassCallable()
                    && $part->name instanceof PhpParser\Node\Identifier) {
                    $type=$arrayElementReceiver($part->var,$types,$arrays) ?? $infer($part->var,$types);
                    $range=$this->range($part->name);
                    if ($range!==null) {
                        if ($type!==null) {
                            $classes=explode('|',$type['className']);
                            foreach ($classes as $class) $calls[]=['className'=>$class,'name'=>$part->name->toString(),
                                'nameRange'=>$range,'evidenceSource'=>count($classes)>1 ? ($type['source']==='docblock' ? 'docblock-union' : 'native-union') : $type['source'],'callStyle'=>'object'];
                        } else $unresolved[]=['name'=>$part->name->toString(),'nameRange'=>$range];
                    }
                }
                $mutations = $arrayMutationTargets($part,$types);
                foreach ($part->getSubNodeNames() as $field) $walk($part->$field,$types,$arrays);
                foreach ($mutations as $name) unset($types[$name],$arrays[$name]);
            };
            // Arrow functions expose their body as expr, not getStmts().
            $walk($function instanceof PhpParser\Node\Expr\ArrowFunction
                ? [$function->expr] : ($function->getStmts() ?? []),$known,$arrayTypes);
            $this->callCount+=count($calls);
            $this->unresolvedCount+=count($unresolved);
            return ['calls'=>$calls,'unresolvedCalls'=>$unresolved,'propertyAccesses'=>$propertyAccesses];
        }

        public function fileCallSites(array $statements): array {
            $calls = []; $unresolved = []; $instantiations = []; $constantReads = [];
            $namespace=''; $aliases=qbPhpAliases($statements);
            // A top-level annotation is only used for an unaliased loop value.
            // Conservatively reject any variable that escapes through an arg
            // or a reference anywhere in the file.
            $unsafe=[];
            foreach ((new PhpParser\NodeFinder())->find($statements,static fn($n)=>
                $n instanceof PhpParser\Node\Arg || $n instanceof PhpParser\Node\Expr\AssignRef
                || ($n instanceof PhpParser\Node\ClosureUse && $n->byRef)
                || ($n instanceof PhpParser\Node\Stmt\Foreach_ && $n->byRef)) as $n) {
                $vars=$n instanceof PhpParser\Node\Arg ? [$n->value] : ($n instanceof PhpParser\Node\Expr\AssignRef ? [$n->var,$n->expr] : [$n instanceof PhpParser\Node\Stmt\Foreach_ ? $n->valueVar : $n->var]);
                foreach ($vars as $v) if ($v instanceof PhpParser\Node\Expr\Variable && is_string($v->name)) $unsafe[$v->name]=true;
            }
            $receiverClass = function($expr, array $known): ?string {
                if ($expr instanceof PhpParser\Node\Expr\Variable && is_string($expr->name))
                    return $known[$expr->name] ?? null;
                if ($expr instanceof PhpParser\Node\Expr\New_)
                    return qbPhpName($expr->class);
                if ($expr instanceof PhpParser\Node\Expr\StaticCall
                    && !$expr->isFirstClassCallable()
                    && $expr->name instanceof PhpParser\Node\Identifier) {
                    $class = qbPhpName($expr->class);
                    return $class === null ? null
                        : ($this->fileStaticReturns[strtolower($class . '::' . $expr->name->toString())] ?? null);
                }
                return null;
            };
            $walk = function($part, array &$known, bool $standaloneAssignment = false) use (&$walk, $receiverClass, &$calls, &$unresolved, &$instantiations, &$constantReads,&$namespace,&$aliases,$unsafe): void {
                if (is_array($part)) { foreach ($part as $entry) $walk($entry, $known); return; }
                if (!$part instanceof PhpParser\Node) return;
                if ($part instanceof PhpParser\Node\Stmt\ClassLike
                    || $part instanceof PhpParser\Node\FunctionLike) return;
                if ($part instanceof PhpParser\Node\Stmt\Use_ || $part instanceof PhpParser\Node\Stmt\GroupUse
                    || $part instanceof PhpParser\Node\Stmt\Const_) return;
                if ($part instanceof PhpParser\Node\Stmt\Expression
                    && $part->expr instanceof PhpParser\Node\Expr\Assign) {
                    $walk($part->expr, $known, true);
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\ClassConstFetch
                    && $part->class instanceof PhpParser\Node\Name
                    && $part->name instanceof PhpParser\Node\Identifier
                    && strtolower($part->name->toString()) !== 'class'
                    && ($range = $this->range($part->name)) !== null) $constantReads[] = $range;
                if ($part instanceof PhpParser\Node\Stmt\Namespace_) {
                    $namespaceKnown = [];
                    $namespace=$part->name?->toString() ?? ''; $aliases=qbPhpAliases($part->stmts);
                    $walk($part->stmts, $namespaceKnown);
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\Foreach_) {
                    $walk($part->expr,$known);
                    // An earlier iteration can have changed any binding.
                    $branchKnown=[];
                    foreach ([$part->keyVar,$part->valueVar] as $bound)
                        if ($bound instanceof PhpParser\Node\Expr\Variable && is_string($bound->name)) unset($branchKnown[$bound->name]);
                    if (!$part->byRef && $part->valueVar instanceof PhpParser\Node\Expr\Variable && is_string($part->valueVar->name)) {
                        $name=$part->valueVar->name;
                        $annotation=qbPhpNamedVar(qbPhpVarDoc($part),$name);
                        $class=$annotation===null ? null : qbPhpDocClass($annotation,$namespace,$aliases);
                        $changed=(new PhpParser\NodeFinder())->findFirst($part->stmts,static fn($n)=>
                            (($n instanceof PhpParser\Node\Expr\Assign || $n instanceof PhpParser\Node\Expr\AssignOp || $n instanceof PhpParser\Node\Expr\AssignRef)
                                && $n->var instanceof PhpParser\Node\Expr\Variable && $n->var->name===$name)
                            || ($n instanceof PhpParser\Node\Stmt\Unset_)
                            || ($n instanceof PhpParser\Node\Stmt\Foreach_ && $n->valueVar instanceof PhpParser\Node\Expr\Variable && $n->valueVar->name===$name));
                        if ($class!==null && !isset($unsafe[$name]) && $changed===null) $branchKnown[$name]='@'.$class;
                    }
                    $walk($part->stmts,$branchKnown);
                    $known=[];
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\TryCatch) {
                    // Exceptions can occur after any assignment in try.
                    $tryKnown = $known;
                    $walk($part->stmts, $tryKnown);
                    foreach ($part->catches as $catch) {
                        $catchKnown = [];
                        $walk($catch, $catchKnown);
                    }
                    if ($part->finally !== null) {
                        $finallyKnown = [];
                        $walk($part->finally, $finallyKnown);
                    }
                    $known = [];
                    return;
                }
                // Values assigned in conditional or loop branches cannot escape
                // as a single proven type. Invalidate known top-level variables.
                if ($part instanceof PhpParser\Node\Stmt\If_) {
                    $walk($part->cond, $known);
                    $branchKnown = $known;
                    $walk($part->stmts, $branchKnown);
                    foreach ($part->elseifs as $elseif) {
                        $branchKnown = [];
                        $walk($elseif, $branchKnown);
                    }
                    if ($part->else !== null) {
                        $branchKnown = $part->elseifs ? [] : $known;
                        $walk($part->else, $branchKnown);
                    }
                    $known = [];
                    return;
                }
                if ($part instanceof PhpParser\Node\Stmt\For_
                    || $part instanceof PhpParser\Node\Stmt\While_
                    || $part instanceof PhpParser\Node\Stmt\Do_
                    || $part instanceof PhpParser\Node\Stmt\Switch_) {
                    // A single linear pass is not a loop fixed point or a
                    // switch fallthrough proof. Keep each region independent.
                    foreach ($part->getSubNodeNames() as $field) {
                        if ($field === 'cases') {
                            foreach ($part->$field as $case) {
                                $branchKnown = [];
                                $walk($case, $branchKnown);
                            }
                        } else {
                            $branchKnown = [];
                            $walk($part->$field, $branchKnown);
                        }
                    }
                    $known = [];
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\Assign
                    && $part->var instanceof PhpParser\Node\Expr\Variable
                    && is_string($part->var->name)) {
                    $walk($part->expr, $known);
                    $class = $standaloneAssignment && $part->expr instanceof PhpParser\Node\Expr\New_
                        ? qbPhpName($part->expr->class)
                        : ($standaloneAssignment && $part->expr instanceof PhpParser\Node\Expr\StaticCall
                            && !isset($unsafe[$part->var->name])
                            ? $receiverClass($part->expr, $known) : null);
                    if ($class === null) unset($known[$part->var->name]);
                    else $known[$part->var->name] = $class;
                    return;
                }
                if ($part instanceof PhpParser\Node\Expr\AssignOp
                    && $part->var instanceof PhpParser\Node\Expr\Variable
                    && is_string($part->var->name)) {
                    unset($known[$part->var->name]);
                }
                // References, unknown variable writes and includes can alter
                // file-scope variables. Do not carry a factory result across them.
                if ($part instanceof PhpParser\Node\Expr\AssignRef
                    || $part instanceof PhpParser\Node\Stmt\Unset_
                    || $part instanceof PhpParser\Node\Stmt\Global_
                    || $part instanceof PhpParser\Node\Expr\Include_
                    || $part instanceof PhpParser\Node\Expr\Eval_
                    || ($part instanceof PhpParser\Node\Expr\Assign
                        && (!$part->var instanceof PhpParser\Node\Expr\Variable
                            || !is_string($part->var->name)))) {
                    $known = [];
                }
                if ($part instanceof PhpParser\Node\Expr\FuncCall
                    && (!$part->name instanceof PhpParser\Node\Name
                        || in_array(strtolower($part->name->getLast()), ['extract', 'parse_str', 'mb_parse_str'], true))) {
                    $known = [];
                }
                if ($part instanceof PhpParser\Node\Expr\New_
                    && $part->class instanceof PhpParser\Node\Name) {
                    $class = qbPhpName($part->class);
                    $range = $this->range($part->class);
                    if ($class !== null && $range !== null)
                        $instantiations[] = ['className'=>$class,'nameRange'=>$range];
                }
                if ($part instanceof PhpParser\Node\Expr\StaticCall
                    && !$part->isFirstClassCallable()
                    && $part->name instanceof PhpParser\Node\Identifier) {
                    $range = $this->range($part->name);
                    $class = qbPhpName($part->class);
                    if ($range !== null) {
                        if ($class !== null) $calls[] = ['className'=>$class,
                            'name'=>$part->name->toString(),'nameRange'=>$range,'evidenceSource'=>'native','callStyle'=>'static'];
                        else $unresolved[]=['name'=>$part->name->toString(),'nameRange'=>$range];
                    }
                } elseif (($part instanceof PhpParser\Node\Expr\MethodCall
                    || $part instanceof PhpParser\Node\Expr\NullsafeMethodCall)
                    && !$part->isFirstClassCallable()
                    && $part->name instanceof PhpParser\Node\Identifier
                    && ($range = $this->range($part->name)) !== null) {
                    $class = $receiverClass($part->var, $known);
                    if ($class !== null) $calls[] = ['className'=>ltrim($class,'@'),
                        'name'=>$part->name->toString(),'nameRange'=>$range,
                        'evidenceSource'=>str_starts_with($class,'@') ? 'docblock' : 'native','callStyle'=>'object'];
                    else $unresolved[] = ['name'=>$part->name->toString(),'nameRange'=>$range];
                }
                foreach ($part->getSubNodeNames() as $field) $walk($part->$field, $known);
            };
            $known = [];
            $walk($statements, $known);
            return ['calls'=>$calls,'unresolvedCalls'=>$unresolved,'instantiations'=>$instantiations,'constantReads'=>$constantReads];
        }

        public function enterNode(PhpParser\Node $node): ?int {
            if ($node instanceof PhpParser\Node\Stmt\Namespace_) {
                $this->namespace = $node->name?->toString() ?? '';
                $this->aliases = qbPhpAliases($node->stmts);
            }
            if ($node instanceof PhpParser\Node\Stmt\ClassLike) {
                $context = $this->classContext($node);
                $this->classStack[] = $context;
                if ($context['class'] !== null && ($range = $this->range($node)) !== null) {
                    $this->scopes[] = ['type'=>'class','className'=>$context['class'],
                        'classKind'=>$node instanceof PhpParser\Node\Stmt\Interface_ ? 'interface'
                            : ($node instanceof PhpParser\Node\Stmt\Trait_ ? 'trait'
                            : ($node instanceof PhpParser\Node\Stmt\Enum_ ? 'enum' : 'class')),
                        'nameRange'=>$node->name ? $this->range($node->name) : null,
                        'range'=>$range,'ancestors'=>$context['ancestors'],
                        'propertyDefinitions'=>$context['propertyDefinitions'],
                        'constantDefinitions'=>$context['constantDefinitions'],
                        'docMethods'=>$context['docMethods']];
                } elseif ($node instanceof PhpParser\Node\Stmt\Class_
                    && $node->name === null && ($range = $this->range($node)) !== null) {
                    // Anonymous migration classes are syntax-only structural scopes,
                    // never fabricated native SCIP declarations.
                    $this->scopes[] = ['type'=>'anonymous_class','range'=>$range];
                }
                return null;
            }
            $name = null;
            $nameRange = null;
            if ($node instanceof PhpParser\Node\Stmt\ClassMethod) {
                $type = 'method';
                $name = $node->name->toString();
                $nameRange = $this->range($node->name);
            } elseif ($node instanceof PhpParser\Node\Stmt\Function_) {
                $type = 'function';
                $name = $node->name->toString();
                $nameRange = $this->range($node->name);
            } elseif ($node instanceof PhpParser\Node\Expr\Closure
                || $node instanceof PhpParser\Node\Expr\ArrowFunction) {
                // An anonymous lexical function is a barrier: its calls must
                // never be attributed to an outer named function.
                $type = 'anonymous';
            } else {
                return null;
            }
            $range = $this->range($node);
            if ($range === null || ($type !== 'anonymous' && $nameRange === null)) return null;
            $context = $this->classStack ? $this->classStack[count($this->classStack) - 1] : null;
            $sites = $this->methodCalls($node,$context['properties'] ?? []);
            // Anonymous functions have their own verified lexical owner. Never
            // attribute their calls to the enclosing named method.
            $this->scopes[] = [
                'type' => $type,
                'range' => $range,
                ...($name === null ? [] : ['name' => $name, 'nameRange' => $nameRange]),
                ...($type === 'method' && $context !== null && $context['class'] !== null
                    ? ['className' => $context['class'],
                        'isStatic'=>$node->isStatic(),
                        'visibility'=>$node->isPrivate() ? 'private' : ($node->isProtected() ? 'protected' : 'public'),
                        'isConcretePublic'=>$node->isPublic() && !$node->isAbstract(),
                        ...(($returnClass = $this->fileStaticReturns[strtolower($context['class'] . '::' . $name)] ?? null) !== null
                            ? ['fileStaticReturnClass'=>$returnClass] : [])] : []),
                ...($sites['calls'] ? ['calls'=>$sites['calls']] : []),
                ...($sites['unresolvedCalls'] ? ['unresolvedCalls'=>$sites['unresolvedCalls']] : []),
                ...($type !== 'anonymous' && $sites['propertyAccesses']
                    ? ['propertyAccesses'=>$sites['propertyAccesses']] : []),
            ];
            return null;
        }
        public function leaveNode(PhpParser\Node $node): ?int {
            if ($node instanceof PhpParser\Node\Stmt\ClassLike) array_pop($this->classStack);
            return null;
        }
    };
    // Names are already resolved before collecting method-local facts.
    $traverser = new PhpParser\NodeTraverser();
    $traverser->addVisitor($visitor);
    $traverser->traverse($resolved);
    $globalSites = $visitor->fileCallSites($resolved);
    if ($globalSites['calls'] || $globalSites['unresolvedCalls'] || $globalSites['instantiations'] || $globalSites['constantReads']) {
        $visitor->scopes[] = [
            'type'=>'file',
            'range'=>[0,0,count($lineStarts)-1,strlen($source) - $lineStarts[count($lineStarts)-1]],
            ...($globalSites['calls'] ? ['calls'=>$globalSites['calls']] : []),
            ...($globalSites['unresolvedCalls'] ? ['unresolvedCalls'=>$globalSites['unresolvedCalls']] : []),
            ...($globalSites['instantiations'] ? ['instantiations'=>$globalSites['instantiations']] : []),
            ...($globalSites['constantReads'] ? ['fileConstantReads'=>$globalSites['constantReads']] : []),
        ];
    }
    $globalScopes += count($visitor->scopes);
    foreach ($visitor->scopes as $scope) {
        $globalCallReferenceSites += count($scope['calls'] ?? [])
            + count($scope['unresolvedCalls'] ?? [])
            + count($scope['propertyAccesses'] ?? []) + count($scope['instantiations'] ?? []) + count($scope['fileConstantReads'] ?? []);
    }
    if ($globalScopes > 150000 || $globalCallReferenceSites > $maxCallReferenceSites) {
        throw new QbPhpScopeError("PHP scope or call/reference site count exceeds bounded contract", 3);
    }
    $result[$relative] = $visitor->scopes;
}
    return [
        'documents' => (object)$result,
        'parsed' => $parsed,
        'errors' => count($failures),
        'failures' => array_values($failures),
    ];
}

$residentDeclCache = [];
if ($daemonMode) {
    while (($line = fgets(STDIN)) !== false) {
        $trimmed = trim($line);
        if ($trimmed === '') continue;
        try {
            $response = qbPhpExecuteRequest($root, $parser, $trimmed, $residentDeclCache);
            fwrite(STDOUT, json_encode(['ok' => true, 'result' => $response],
                JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE) . "\n");
        } catch (Throwable $error) {
            fwrite(STDOUT, json_encode(['ok' => false, 'error' => $error->getMessage()],
                JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE) . "\n");
        }
        fflush(STDOUT);
    }
    exit(0);
}

$input = stream_get_contents(STDIN, 1024 * 1024 + 1);
if ($input === false || strlen($input) > 1024 * 1024) {
    fwrite(STDERR, "PHP scope input too large\n");
    exit(2);
}
try {
    $response = qbPhpExecuteRequest($root, $parser, $input, $residentDeclCache);
} catch (QbPhpScopeError $error) {
    fwrite(STDERR, $error->getMessage() . "\n");
    exit($error->exitCode);
}
echo json_encode($response, JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
