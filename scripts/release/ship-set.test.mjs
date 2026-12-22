// RC2 decision regression tests. These assertions intentionally fail against RC1's release files.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, loadDistribution, npmNameMap, publishedNpmName, validateDistribution } from './coordinates.mjs';
import { checkExportStability } from '../version-policy/check-export-stability.mjs';
import { checkSupportMatrix } from '../version-policy/check-support-matrix.mjs';

const json = (file) => JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8'));
const distribution = loadDistribution();
const libraries = distribution.ship.libraries;
const shipped = new Set([distribution.ship.cli, ...libraries]);
const sorted = (items) => [...items].sort();
// Held: workspace packages temporarily withheld from publishing (empty: all public OSS packages ship).
const HELD = new Map();

test('published npm names are projected only at the release boundary', () => {
  assert.equal(publishedNpmName(distribution, '@omega/core'), '@future-agi/omega-core');
  assert.equal(publishedNpmName(distribution, '@omega/cli'), '@future-agi/omega');
  assert.equal(Object.hasOwn(distribution.names, 'pypi'), false);
  for (const [workspace, published] of npmNameMap(distribution)) {
    assert.match(workspace, /^@omega\//);
    assert.match(published, /^@future-agi\/omega(?:-[a-z0-9-]+)?$/);
    assert.ok(!published.startsWith('@futureagi/'), published);
  }
  assert.doesNotThrow(() => validateDistribution(json('release/distribution.json')));
});

test('authored public-doc release coordinates agree with names.npm', () => {
  // The docs renderer preserves these literals. Checkout-backed @omega imports stay untouched.
  const published = new Set(npmNameMap(distribution).values());
  const rootPkg = json('package.json');
  const privateWorkspaceName = rootPkg.private ? rootPkg.name : null;
  let mentions = 0;
  function checkDirectory(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) checkDirectory(file);
      else if (/\.(?:md|mdx)$/.test(entry.name)) {
        const text = readFileSync(file, 'utf8');
        for (const match of text.matchAll(/@future-?agi\/omega[a-z0-9._-]*(?:\/[a-z0-9._/-]+)?/g)) {
          const name = match[0].split('/').slice(0, 2).join('/');
          if (privateWorkspaceName && name === privateWorkspaceName) {
            // Private monorepo root name printed in pnpm script banners (`> @future-agi/omega-workspace@1.0.0 ...`).
            const lineStart = text.lastIndexOf('\n', match.index) + 1;
            const lineText = text.slice(lineStart, text.indexOf('\n', match.index) === -1 ? text.length : text.indexOf('\n', match.index));
            if (new RegExp(`^>\\s+${privateWorkspaceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@\\d+\\.\\d+\\.\\d+\\b`).test(lineText.trim())) {
              continue;
            }
          }
          const line = text.slice(0, match.index).split('\n').length;
          assert.ok(published.has(name), `${path.relative(REPO_ROOT, file)}:${line}: ${match[0]} is not shipped under ${distribution.names.npm}`);
          mentions += 1;
        }
      }
    }
  }
  checkDirectory(path.join(REPO_ROOT, 'docs/public-docs'));
  assert.ok(mentions > 0, 'expected authored release coordinates in the starting-path documentation');
});

test('all public OSS packages ship together while the hosted-platform managed client stays internal', () => {
  for (const name of [
    '@omega/agent-harness',
    '@omega/bench',
    '@omega/studio-adapter-omega-agents',
    '@omega/studio',
    '@omega/agent-server',
    '@omega/hub',
    '@omega/langchain-adapter',
    '@omega/computer-use-provider',
    '@omega/bridge-runtime-node',
    '@omega/studio-adapter-bridge'
  ]) {
    assert.ok(libraries.includes(name), `${name} must be installable`);
  }
  assert.ok(!libraries.includes('@omega/managed-client'), '@omega/managed-client stays inside the CLI bundle (public platform users use @future-agi/sdk)');
  assert.equal(shipped.size, libraries.length + 1, 'no duplicate ship entries');
});

test('every library closes its workspace runtime dependencies', () => {
  // The CLI is a self-contained bin-only bundle. Closing its SOURCE dependencies would incorrectly
  // publish the internal server, Studio and managed client that the bundle already inlines.
  for (const name of libraries) {
    const manifest = json(`packages/${name.slice('@omega/'.length)}/package.json`);
    assert.equal(manifest.name, name);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [dependency, range] of Object.entries(manifest[field] ?? {})) {
        if (!dependency.startsWith('@omega/')) continue;
        assert.ok(shipped.has(dependency), `${name} ${field} needs unshipped ${dependency}`);
        assert.match(range, /^workspace:/, `${name} ${field}.${dependency}`);
      }
    }
  }
});

test('every package imported by the frozen launch sweep ships', () => {
  const sweep = json('scripts/release/fixtures/import-sweep.json');
  assert.equal(sweep.sourceBase, 'f036096425cdb3841c6089c93a50ca7572ba0203');
  assert.ok(sweep.imports.length > 0);
  for (const entry of sweep.imports) {
    if (HELD.has(entry.package)) {
      for (const location of entry.locations) assert.match(location, /^(?:docs|examples)\//, `${entry.package} is held (${HELD.get(entry.package)}), but ${location} imports it outside the checkout docs and examples`);
    } else assert.ok(shipped.has(entry.package), `${entry.package}${entry.subpath.slice(1)}: ${entry.locations[0]}`);
    assert.ok(entry.locations.length > 0);
  }
});

test('held packages are neither shipped, versioned nor tiered', () => {
  const stability = json('release/export-stability.json');
  const versionGroup = json('release/version-policy.json').versionGroup.packages;
  for (const name of HELD.keys()) {
    assert.ok(!shipped.has(name), `${name} is held, but release/distribution.json ships it`);
    assert.ok(!versionGroup.includes(name), `${name} is held, but release/version-policy.json versions it`);
    assert.ok(!Object.hasOwn(stability.packages, name), `${name} is held, but release/export-stability.json tiers it`);
  }
});

test('version-policy artifacts cover exactly the release decision', () => {
  const stability = json('release/export-stability.json');
  assert.deepEqual(sorted(Object.keys(stability.packages).filter((name) => name !== distribution.ship.cli)), sorted(libraries));
  assert.deepEqual(sorted(json('release/version-policy.json').versionGroup.packages), sorted(shipped));
  assert.deepEqual(checkExportStability(REPO_ROOT).problems, []);
  assert.deepEqual(checkSupportMatrix(REPO_ROOT).problems, []);
});
