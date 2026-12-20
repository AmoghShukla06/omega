import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Guards the built package: it runs against packages/sdk/dist, so build first (the package `test` script does).
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const dist = join(packageRoot, 'dist');
const deployClient = join(dist, 'deploy-client');
const typescript = createRequire(join(packageRoot, '../../package.json'))('typescript');

function relativeSpecifiers(text) {
  return typescript.preProcessFile(text, true, true).importedFiles
    .map(({ fileName }) => fileName)
    .filter(name => name.startsWith('./') || name.startsWith('../'));
}

test('the built SDK entry point imports in a fresh Node process', () => {
  assert.ok(existsSync(join(dist, 'index.js')), 'packages/sdk/dist/index.js is missing; run the SDK build first');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(join(dist, 'index.js'))}); process.stdout.write(typeof m.connect);`],
  { cwd: packageRoot, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, `Importing dist/index.js failed:\n${result.stderr}`);
  assert.equal(result.stdout, 'function');
});

test('every relative import inside dist/deploy-client resolves to a file', () => {
  assert.ok(existsSync(deployClient), 'dist/deploy-client is missing; run the SDK build first');
  const files = readdirSync(deployClient).filter(name => /\.(?:js|d\.ts)$/.test(name));
  assert.ok(files.includes('client.js'), 'dist/deploy-client/client.js must exist');
  for (const name of files) {
    for (const specifier of relativeSpecifiers(readFileSync(join(deployClient, name), 'utf8'))) {
      const target = resolve(dirname(join(deployClient, name)), name.endsWith('.d.ts') ? specifier.replace(/\.js$/, '.d.ts') : specifier);
      assert.ok(target.startsWith(`${deployClient}/`) && existsSync(target), `dist/deploy-client/${name} imports ${specifier}, which is not in dist/deploy-client`);
    }
  }
});

// The SDK imports core through narrow entry points (@omega/core/framework, @omega/core/leaf-utilities, ...), never the
// root barrel, which loads about 900 more files. One root value-import anywhere in the closure (the SDK, the Studio
// protocol or the copied deploy client) loads the whole barrel again, so this test watches every file the import loads.
test('importing a built SDK entry point never loads the @omega/core root barrel', () => {
  const coreRoot = import.meta.resolve('@omega/core');
  for (const entry of ['index.js', 'react/index.js', 'langgraph/index.js']) {
    const child = [
      `import { registerHooks } from 'node:module';`,
      `const loaded = new Set();`,
      `registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });`,
      `await import(${JSON.stringify(join(dist, entry))});`,
      `process.stdout.write(JSON.stringify({ files: loaded.size, coreRoot: loaded.has(${JSON.stringify(coreRoot)}) }));`
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', child], { cwd: packageRoot, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, `Importing dist/${entry} failed:\n${result.stderr}`);
    const seen = JSON.parse(result.stdout);
    assert.ok(seen.files > 0, `the load hook saw no files for dist/${entry}`);
    assert.equal(seen.coreRoot, false, `importing dist/${entry} loaded ${coreRoot}; import from a core subpath instead of the root`);
  }
});
