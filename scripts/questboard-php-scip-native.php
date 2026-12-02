<?php
declare(strict_types=1);

// Compatibility entry for the project-local native indexer on Windows.
// scip-php passes PSR paths to Composer ClassMapGenerator after trimming only
// DIRECTORY_SEPARATOR. A Composer "tests/" path retains "/" on Windows and
// Finder can reject its otherwise valid classes. Preserve PSR validation and
// exclusions; never edit composer.json, generated autoload files, or vendor.
$root = getcwd();
if ($root === false) throw new RuntimeException('Cannot resolve SCIP PHP project root');
$autoload = $root . '/vendor/autoload.php';
$package = $root . '/vendor/davidrjenni/scip-php';
$entry = $package . '/bin/scip-php';
$loader = require $autoload;
$class = 'ScipPhp\\Composer\\Composer';
$expected = realpath($package . '/src/Composer/Composer.php');
$found = $loader instanceof Composer\Autoload\ClassLoader ? $loader->findFile($class) : false;

if ($expected !== false && $found !== false && realpath($found) === $expected
    && !class_exists($class, false)) {
    $source = file_get_contents($expected);
    if ($source === false) throw new RuntimeException('Cannot read native SCIP PHP selector');
    $source = str_replace("\r\n", "\n", $source);
    $old = '                    $p = self::join($this->projectRoot, $path);' . "\n"
        . '                    $p = rtrim($p, DIRECTORY_SEPARATOR);' . "\n"
        . '                    $generator->scanPaths($p, $exclusionRegex, $t, $ns);';
    // Only adapt the exact known PSR scanning sequence and preserve __DIR__
    // when loading a temporary copy of the already trusted installed class.
    // Other upstream implementations execute unchanged.
    if (substr_count($source, $old) === 1 && substr_count($source, '__DIR__') === 1
        && str_contains($source, 'namespace ScipPhp\\Composer;')) {
        $source = str_replace($old, str_replace('rtrim($p, DIRECTORY_SEPARATOR)',
            'rtrim($p, chr(47) . chr(92))', $old), $source);
        $source = str_replace('__DIR__', var_export(dirname($expected), true), $source);
        $temp = tempnam(sys_get_temp_dir(), 'qb-scip-php-');
        if ($temp === false) throw new RuntimeException('Cannot stage native SCIP PHP selector');
        try {
            if (file_put_contents($temp, $source) !== strlen($source))
                throw new RuntimeException('Cannot stage complete native SCIP PHP selector');
            require $temp;
            fwrite(STDERR, "QuestBoard: normalized native SCIP PHP PSR path separators.\n");
        } finally {
            unlink($temp);
        }
    }
}

// Execute the installed native CLI, with the same Composer proxy autoloader.
// No extra indexer flags and no synthetic SCIP documents.
$_composer_autoload_path = $autoload;
require $entry;
