<?php
declare(strict_types=1);

// Explicit diagnostic for a trusted disposable Composer project. Calls the
// installed scip-php selector, not a reimplementation. No manifest edits,
// autoload regeneration, index generation, or vendor source patches.
if ($argc !== 3) {
    fwrite(STDERR, "Usage: php questboard-php-scip-selection-probe.php <trusted-copy-root> <relative-test-directory>\n");
    exit(2);
}
$root = realpath($argv[1]);
$relative = trim(str_replace('\\', '/', $argv[2]), '/');
if ($root === false || !is_dir($root) || $relative === ''
    || preg_match('/^[A-Za-z]:|(?:^|\/)\.\.?(?:\/|$)/', $relative)) {
    fwrite(STDERR, "Invalid project root or relative directory\n");
    exit(2);
}
$target = realpath($root . '/' . $relative);
$pathKey = static function (string $path): string {
    $normalized = rtrim(str_replace('\\', '/', $path), '/');
    return PHP_OS_FAMILY === 'Windows' ? strtolower($normalized) : $normalized;
};
if ($target === false || !is_dir($target)
    || !str_starts_with($pathKey($target), $pathKey($root) . '/')) {
    fwrite(STDERR, "Target directory must exist inside the project copy\n");
    exit(2);
}
try {
    chdir($root);
    $json = json_decode(file_get_contents($root . '/composer.json'), true, 64, JSON_THROW_ON_ERROR);
    // This intentionally uses the project's trusted installed dependencies,
    // just as the native indexer does. Composer autoload.files may execute code.
    require $root . '/vendor/autoload.php';
    $class = new ReflectionClass(ScipPhp\Composer\Composer::class);
    $selector = $class->getMethod('loadProjectFiles');
    if ($selector->getNumberOfParameters() !== 1 || !$class->hasProperty('projectRoot')) {
        throw new RuntimeException('Installed selector shape is unsupported; use native index A/B instead.');
    }
    $instance = $class->newInstanceWithoutConstructor();
    $class->getProperty('projectRoot')->setValue($instance, $root);
    $sections = [];
    foreach (['autoload', 'autoload-dev'] as $section) {
        $sections[$section] = is_array($json[$section] ?? null) ? $json[$section] : [];
    }
    $trimmed = $sections;
    $matches = [];
    foreach ($trimmed as $section => &$autoload) {
        foreach (($autoload['psr-4'] ?? []) as $namespace => $value) {
            $paths = is_string($value) ? [$value] : $value;
            if (!is_array($paths)) continue;
            foreach ($paths as &$path) {
                if (!is_string($path) || $path === '') continue;
                $resolved = realpath($root . '/' . $path);
                if ($resolved === false || $pathKey($resolved) !== $pathKey($target)) continue;
                $matches[$section] = ($matches[$section] ?? 0) + 1;
                $path = rtrim($path, '/\\');
            }
            unset($path);
            $autoload['psr-4'][$namespace] = is_string($value) ? $paths[0] : $paths;
        }
    }
    unset($autoload);
    $classmap = $sections;
    foreach (array_keys($matches) as $section) {
        $existing = $classmap[$section]['classmap'] ?? [];
        if (!is_array($existing)) throw new RuntimeException('Invalid Composer classmap array');
        $classmap[$section]['classmap'] = array_values(array_unique([...$existing, $relative]));
    }
    $targetPrefix = $pathKey($target) . '/';
    $select = static function (array $inputs) use ($selector, $instance, $pathKey, $targetPrefix): array {
        $inside = []; $outside = [];
        foreach ($inputs as $autoload) {
            foreach ($selector->invoke($instance, $autoload) as $file) {
                $resolved = realpath($file);
                if ($resolved === false) continue;
                $key = $pathKey($resolved);
                if (str_starts_with($key, $targetPrefix)) $inside[$key] = true;
                else $outside[$key] = true;
            }
        }
        return [$inside, $outside];
    };
    [$baseInside, $baseOutside] = $select($sections);
    $result = ['baseline' => ['targetFiles' => count($baseInside), 'otherFiles' => count($baseOutside)]];
    foreach (['trimTrailingSeparators' => $trimmed, 'explicitClassmap' => $classmap] as $name => $input) {
        [$inside, $outside] = $select($input);
        $result[$name] = [
            'targetFiles' => count($inside), 'otherFiles' => count($outside),
            'targetAdded' => count(array_diff_key($inside, $baseInside)),
            'targetRemoved' => count(array_diff_key($baseInside, $inside)),
            'otherAdded' => count(array_diff_key($outside, $baseOutside)),
            'otherRemoved' => count(array_diff_key($baseOutside, $outside)),
        ];
    }
    $versions = [];
    foreach (['davidrjenni/scip-php', 'composer/class-map-generator', 'symfony/finder'] as $package) {
        if (class_exists(Composer\InstalledVersions::class) && Composer\InstalledVersions::isInstalled($package)) {
            $versions[$package] = [
                'version' => Composer\InstalledVersions::getPrettyVersion($package),
                'reference' => Composer\InstalledVersions::getReference($package),
            ];
        }
    }
    echo json_encode([
        'os' => PHP_OS_FAMILY, 'php' => PHP_VERSION, 'versions' => $versions,
        'selectorSha256' => hash_file('sha256', $class->getFileName()),
        'matchingPsr4Paths' => $matches, 'results' => $result,
        'interpretation' => 'selection only; verify native SCIP documents and callers after an authorized refresh',
    ], JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . PHP_EOL;
} catch (Throwable $error) {
    fwrite(STDERR, "Selection probe failed: " . $error->getMessage() . PHP_EOL);
    exit(1);
}