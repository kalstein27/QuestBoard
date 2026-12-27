<?php
declare(strict_types=1);

// Native SCIP PHP driver with explicit first-party file selection. Reuse the
// installed analyzer's public parser, symbol resolver, type collector and
// document indexer; never rewrite its source or the project manifest.
$root = getcwd();
if ($root === false || $argc !== 2) throw new RuntimeException('Missing native SCIP PHP selection file');
$root = realpath($root);
if ($root === false) throw new RuntimeException('Invalid native SCIP PHP project root');
$loader = require $root . '/vendor/autoload.php';
if (!$loader instanceof Composer\Autoload\ClassLoader) throw new RuntimeException('Invalid project Composer loader');
ini_set('memory_limit', '1G');
$input = file_get_contents($argv[1], false, null, 0, 16 * 1024 * 1024 + 1);
if ($input === false || strlen($input) > 16 * 1024 * 1024) throw new RuntimeException('Native PHP file selection exceeds input bound');
$decoded = json_decode($input, true, 32, JSON_THROW_ON_ERROR);
$key = static function (string $path): string {
    $path = str_replace('\\', '/', $path);
    return PHP_OS_FAMILY === 'Windows' ? strtolower($path) : $path;
};
$indexOnlyFilter = null;
if (is_array($decoded) && !array_is_list($decoded) && isset($decoded['paths']) && is_array($decoded['paths']) && array_is_list($decoded['paths'])) {
    $paths = $decoded['paths'];
    if (isset($decoded['indexOnly'])) {
        if (!is_array($decoded['indexOnly']) || !array_is_list($decoded['indexOnly']) || count($decoded['indexOnly']) > 50000) {
            throw new RuntimeException('Invalid native PHP incremental selection');
        }
        $indexOnlyFilter = [];
        foreach ($decoded['indexOnly'] as $rel) {
            if (is_string($rel) && $rel !== '') $indexOnlyFilter[$key($rel)] = true;
        }
    }
} else {
    $paths = $decoded;
}
if (!is_array($paths) || !array_is_list($paths) || count($paths) > 50000) throw new RuntimeException('Invalid native PHP file selection');
$manifest = json_decode(file_get_contents($root . '/composer.json'), true, 64, JSON_THROW_ON_ERROR);
$rootKey = rtrim($key($root), '/') . '/';
$within = static fn(string $path, string $prefix): bool => $path === $prefix || str_starts_with($path, rtrim($prefix, '/') . '/');
$roots = []; $exclusions = [];
foreach (['autoload', 'autoload-dev'] as $section) {
    $autoload = $manifest[$section] ?? [];
    if (!is_array($autoload)) continue;
    $declared = [];
    foreach (['psr-4', 'psr-0'] as $field) {
        foreach (($autoload[$field] ?? []) as $locations) foreach ((array)$locations as $location) $declared[] = $location;
    }
    foreach (['classmap', 'files'] as $field) foreach ((array)($autoload[$field] ?? []) as $location) $declared[] = $location;
    foreach ($declared as $location) {
        if (!is_string($location)) continue;
        $absolute = realpath($root . '/' . $location);
        if ($absolute !== false && $within($key($absolute), rtrim($rootKey, '/'))) $roots[$key($absolute)] = true;
    }
    // Composer's package-relative exclusion patterns, with normalized slashes
    // and an implicit descendant match. Do not recover explicitly excluded
    // files merely because they contain executable statements.
    foreach ((array)($autoload['exclude-from-classmap'] ?? []) as $pattern) {
        if (!is_string($pattern) || trim($pattern, '/\\') === '') continue;
        $pattern = trim(str_replace('\\', '/', $pattern), '/');
        $pattern = preg_replace('~/+~', '/', $pattern);
        $escaped = strtr(preg_quote($pattern, '~'), ['\\*\\*'=>'.+?', '\\*'=>'[^/]+?']);
        $exclusions[] = '~^' . $escaped . '(?:/|$)~' . (PHP_OS_FAMILY === 'Windows' ? 'i' : '');
    }
}
$vendor = realpath($root . '/' . ($manifest['config']['vendor-dir'] ?? 'vendor'));
$vendorKey = $vendor === false ? $rootKey . 'vendor' : $key($vendor);
$composer = new ScipPhp\Composer\Composer($root);
$selected = [];
foreach ($composer->projectFiles() as $file) {
    $absolute = realpath($file);
    if ($absolute !== false && str_starts_with($key($absolute), $rootKey)) $selected[$key($absolute)] = $absolute;
}
$baseline = count($selected);
$parser = (new PhpParser\ParserFactory())->createForNewestSupportedVersion();
// File scope is an executable owner only outside class/function bodies.
$hasFileCall = static function (mixed $node) use (&$hasFileCall): bool {
    if (is_array($node)) {
        foreach ($node as $item) if ($hasFileCall($item)) return true;
        return false;
    }
    if (!$node instanceof PhpParser\Node || $node instanceof PhpParser\Node\Stmt\ClassLike
        || $node instanceof PhpParser\Node\FunctionLike) return false;
    if (($node instanceof PhpParser\Node\Expr\MethodCall || $node instanceof PhpParser\Node\Expr\NullsafeMethodCall
        || $node instanceof PhpParser\Node\Expr\StaticCall || $node instanceof PhpParser\Node\Expr\FuncCall)
        && !$node->isFirstClassCallable()) return true;
    foreach ($node->getSubNodeNames() as $field) if ($hasFileCall($node->$field)) return true;
    return false;
};
$additionalClasses = []; $ambiguous = []; $invalid = 0; $addedDeclared = 0; $addedScripts = 0;
foreach ($paths as $relative) {
    if (!is_string($relative) || strlen($relative) > 1024 || str_contains($relative, "\0")
        || str_contains($relative, '\\') || str_starts_with($relative, '/')
        || preg_match('~(?:^|/)\.\.?(?:/|$)|^[A-Za-z]:~', $relative)
        || !str_ends_with(strtolower($relative), '.php') || str_ends_with(strtolower($relative), '.blade.php')) continue;
    $file = realpath($root . '/' . $relative);
    if ($file === false || !is_file($file)) continue;
    $fileKey = $key($file);
    if (isset($selected[$fileKey]) || !str_starts_with($fileKey, $rootKey) || $within($fileKey, $vendorKey)) continue;
    $canonicalRelative = substr(str_replace('\\', '/', $file), strlen($rootKey));
    foreach ($exclusions as $pattern) if (preg_match($pattern, $canonicalRelative) === 1) continue 2;
    $declared = false;
    foreach ($roots as $prefix => $_) if ($within($fileKey, $prefix)) { $declared = true; break; }
    if (filesize($file) > 3000000) { ++$invalid; continue; }
    $text = file_get_contents($file);
    if (!is_string($text) || $text === '') { ++$invalid; continue; }
    try { $ast = $parser->parse($text); } catch (PhpParser\Error) { ++$invalid; continue; }
    if ($ast === null || (!$declared && !$hasFileCall($ast))) continue;
    $selected[$fileKey] = $file;
    if ($declared) ++$addedDeclared; else ++$addedScripts;
    foreach (Composer\ClassMapGenerator\PhpFileParser::findClasses($file) as $class) {
        if ($loader->findFile($class) !== false || isset($ambiguous[$class])) continue;
        if (isset($additionalClasses[$class]) && $additionalClasses[$class] !== $file) {
            unset($additionalClasses[$class]);
            $ambiguous[$class] = true;
        } else $additionalClasses[$class] = $file;
    }
}
$loader->addClassMap($additionalClasses);
// Same native indexing pipeline as scip-php Indexer::index(), but with an
// explicit union of its own selected files and verified supplemental sources.
$files = array_values($selected);
$namer = new ScipPhp\SymbolNamer($composer);
$types = new ScipPhp\Types\Types($composer, $namer);
$types->collect(...$files);
$nativeParser = new ScipPhp\Parser\Parser();
$documents = []; $external = [];
foreach ($files as $file) {
    $relativePath = substr(str_replace('\\', '/', $file), strlen($rootKey));
    if ($indexOnlyFilter !== null && !isset($indexOnlyFilter[$key($relativePath)])) continue;
    $indexer = new ScipPhp\DocIndexer($composer, $namer, $types);
    $nativeParser->traverse($file, $indexer, $indexer->index(...));
    $documents[] = new Scip\Document([
        'language'=>Scip\Language::PHP,
        'relative_path'=>$relativePath,
        'occurrences'=>$indexer->occurrences,
        'symbols'=>array_values($indexer->symbols),
        'position_encoding'=>Scip\PositionEncoding::UTF8CodeUnitOffsetFromLineStart,
    ]);
    foreach ($indexer->extSymbols as $symbol => $info) $external[$symbol] = $info;
}
$index = new Scip\Index([
    'documents'=>$documents,
    'metadata'=>new Scip\Metadata([
        'version'=>1, 'project_root'=>'file://' . str_replace('\\', '/', $root),
        'text_document_encoding'=>Scip\TextEncoding::UTF8,
        'tool_info'=>new Scip\ToolInfo(['name'=>'scip-php', 'version'=>'0.0.1', 'arguments'=>[]]),
    ]),
    'external_symbols'=>$external,
]);
$bytes = $index->serializeToString();
if (file_put_contents('index.scip', $bytes) !== strlen($bytes)) throw new RuntimeException('Cannot write native SCIP PHP index');
fwrite(STDERR, "QuestBoard: explicit native PHP file selection; baseline={$baseline}; declaredAdded={$addedDeclared}; scriptsAdded={$addedScripts}; unreadableOrInvalid={$invalid}; documents=" . count($documents) . "\n");