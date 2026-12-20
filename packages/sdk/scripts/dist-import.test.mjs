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
