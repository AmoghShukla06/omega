import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preparePackageBins } from '../lib/package-bins.mjs';
import { PACKAGE_README_MAX_BYTES, packageReadme } from './package-readme.mjs';
import { loadDistribution } from './coordinates.mjs';
import { shippedFileKind } from './load-sites.mjs';
import { lintText } from './held-text-lint.mjs';

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'omega-content-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('every declared source bin is checked out with LF line endings, so a core.autocrlf=true (Windows) checkout keeps the shebang preparePackageBins requires', () => {
  const repo = path.resolve(import.meta.dirname, '..', '..');
  const bins = readdirSync(path.join(repo, 'packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const manifestPath = path.join(repo, 'packages', entry.name, 'package.json');
    let manifest; try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { return []; }
    const declared = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
    return declared.map((relative) => path.posix.join('packages', entry.name, relative)).filter((file) => !file.includes('/dist/'));
  });
  assert.ok(bins.length > 0, 'the workspace declares source bins');
  const attributes = execFileSync('git', ['check-attr', 'eol', '--', ...bins], { cwd: repo, encoding: 'utf8' });
  for (const file of bins) assert.ok(attributes.includes(`${file}: eol: lf\n`), `${file}: .gitattributes must set eol=lf`);
});

test('declared bins fail on missing shebang; valid bins become executable before dist publication', async () => {
  await fixture(async (root) => {
    const staging = path.join(root, 'staging'); await mkdir(staging);
    const file = path.join(staging, 'cli.js');
    const manifest = { name: 'fixture', bin: { fixture: './dist/cli.js' } };
    await writeFile(file, 'console.log("not a Unix executable");\n', { mode: 0o644 });
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest, distDir: staging }), /first line/);
    await writeFile(file, '#!/usr/bin/env node\nconsole.log("help");\n');
    await preparePackageBins({ packageRoot: root, manifest, distDir: staging });
    assert.equal((await stat(file)).mode & 0o777, 0o755);
    assert.ok((await readFile(file, 'utf8')).startsWith('#!/usr/bin/env node\n'));
    await writeFile(file, "#!/bin/sh\n':' //; exec node -- \"$0\" \"$@\"\n'use strict';\nconsole.log(\"windows-broken\");\n", { mode: 0o644 });
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest, distDir: staging }), /first line/);
    await writeFile(file, '#!/bin/sh\necho arbitrary\n', { mode: 0o644 });
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest, distDir: staging }), /first line/);
    await writeFile(file, '#!/usr/bin/env -S node --\nconsole.log("alpine-broken");\n', { mode: 0o644 });
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest, distDir: staging }), /first line/);
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest: { bin: '../outside.js' } }), /escapes package/);
  });
});

test('release README keeps limitations, rewrites coordinates and replaces only obsolete availability boilerplate', async () => {
  await fixture(async (root) => {
    const source = '# @omega/core\n\nIt is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package. Caller supplies clients.\n\n## Limits\n\nExperimental; no interop proof.\n\n```js\nimport { createOmega } from "@omega/core";\n```\n';
    await writeFile(path.join(root, 'README.md'), source);
    const text = await packageReadme(loadDistribution(), { workspaceDir: root, installText: '# release\n\nnpm install @future-agi/omega-core\n' });
    for (const literal of ['Caller supplies clients.', '## Limits', 'Experimental; no interop proof.', 'import { createOmega } from "@future-agi/omega-core";']) assert.ok(text.includes(literal));
    assert.doesNotMatch(text, /@omega\/|not published/);
    assert.equal(await readFile(path.join(root, 'README.md'), 'utf8'), source);
  });
});

test('staging the SDK keeps its server limitation without inverting its pre-release name warning', async () => {
  const workspaceDir = new URL('../../packages/sdk/', import.meta.url);
  const { fileURLToPath } = await import('node:url');
  const text = await packageReadme(loadDistribution(), { workspaceDir: fileURLToPath(workspaceDir), installText: '# SDK\n\nnpm install @future-agi/omega-sdk\n', publicRegistry: true });
  assert.match(text, /`toManagedAgentSpec`: .*needs a hosted Omega server/);
  // The generated install block leads; the source-checkout "## Install" (pnpm, frozen lockfile) is not published.
  assert.ok(text.startsWith('# SDK\n\nnpm install @future-agi/omega-sdk\n'));
  assert.doesNotMatch(text, /First run from a source checkout|pnpm install --frozen-lockfile/);
  // The installed-package example under the source "## Install" is kept, as its own section.
  assert.match(text, /^## Package-root example$/m);
  // Short sections after an oversized one (limitations, license) still make the page.
  assert.match(text, /^## What it does not include$/m);
  assert.match(text, /^## License$/m);
  assert.doesNotMatch(text, /The SDK is not on npm|private.*true|do not `npm install @future-agi/);
  assert.deepEqual(lintText('README.md', text), []);
});

test('the registry README leads with the install block, drops checkout-only and maintainer sections, and keeps code fences intact', async () => {
  await fixture(async (root) => {
    const source = [
      '# `@omega/cli`', '', 'The terminal-first agent framework.', '', '---', '',
      '## Install', '', '```bash', './install.sh', '```', '', 'Requires pnpm 10.12.1.', '', '### Uninstall', '', 'Run the installer again.', '',
      '## First run', '', '```bash', '## not a heading inside a fence', 'omega setup', '```', '',
      '## Change notes: task-tree society diagnostics', '', 'Diagnostics detail.', '', '---', '',
      '*Maintainers: if you edit the commands, run', '`pnpm vitest`.*', ''
    ].join('\n');
    await writeFile(path.join(root, 'README.md'), source);
    const install = '# @future-agi/omega\n\nThe terminal-first agent framework.\n\n## Install\n\n```sh\nnpm install -g @future-agi/omega\nomega --help\n```\n';
    const text = await packageReadme(loadDistribution(), { workspaceDir: root, installText: install, publicRegistry: true });
    assert.ok(text.startsWith(install.trimEnd()));
    assert.equal(text.indexOf('npm install -g @future-agi/omega'), text.search(/npm (i|install)/), 'the first install command is the npm one');
    for (const absent of [/install\.sh/, /pnpm/i, /Uninstall/, /Change notes/, /Maintainers/, /Diagnostics detail/]) assert.doesNotMatch(text, absent);
    assert.ok(text.includes('## First run\n\n```bash\n## not a heading inside a fence\nomega setup\n```'));
    assert.match(text, /## Documentation\n\nThe Omega documentation is at https:\/\/docs\.futureagi\.com\/docs\/omega\/\./);
    assert.equal((text.match(/^# /gm) ?? []).length, 1, 'one title');
  });
});

test('a long README is cut at a section boundary under the size limit and links the full guide', async () => {
  await fixture(async (root) => {
    const sections = Array.from({ length: 40 }, (_, index) => `## Section ${index}\n\n${'word '.repeat(400)}`);
    await writeFile(path.join(root, 'README.md'), `# @omega/core\n\nIntro.\n\n${sections.join('\n\n')}\n`);
    const url = 'https://github.com/future-agi/omega/blob/main/packages/core/README.md';
    const text = await packageReadme(loadDistribution(), { workspaceDir: root, installText: '# @future-agi/omega-core\n\nnpm install @future-agi/omega-core\n', fullReadmeUrl: url, maxBytes: 8 * 1024, publicRegistry: true });
    assert.ok(Buffer.byteLength(text) <= 8 * 1024);
    assert.ok(text.includes('## Section 0') && !text.includes('## Section 39'));
    assert.ok(text.includes(`[README in the repository](${url})`));
    assert.match(text, /shortened for the package registry/);
    const last = text.slice(text.lastIndexOf('## Section'), text.indexOf('## Documentation'));
    assert.equal((last.match(/word/g) ?? []).length, 400, 'the last kept section is whole');
    assert.deepEqual(lintText('README.md', text), []);
  });
});

test('the availability pointer says below on a private channel page and above on the public page', async () => {
  await fixture(async (root) => {
    await writeFile(path.join(root, 'README.md'), '# @omega/gateway\n\nIt is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.\n\n## Use\n\nText.\n');
    const installText = '# @future-agi/omega-gateway\n\nnpm install @future-agi/omega-gateway\n';
    const privatePage = await packageReadme(loadDistribution(), { workspaceDir: root, installText });
    assert.match(privatePage, /installation instructions below\./);
    assert.ok(privatePage.indexOf('instructions below') < privatePage.indexOf('## Package channel'));
    const publicPage = await packageReadme(loadDistribution(), { workspaceDir: root, installText, publicRegistry: true });
    assert.match(publicPage, /installation instructions above\./);
    assert.ok(publicPage.indexOf('npm install @future-agi/omega-gateway') < publicPage.indexOf('instructions above'));
  });
});

test('maintainer-note removal leaves fenced text, blank lines and setext headings alone', async () => {
  await fixture(async (root) => {
    const usage = ['## Usage', '', 'First.', '', '', 'Second after two blank lines.', '', '```text', 'line one', '', '', 'Maintainers: inside a fence stays', '```', '', 'Sub', '---'].join('\n');
    await writeFile(path.join(root, 'README.md'), `# @omega/x\n\nIntro.\n\n${usage}\n\n*Maintainers: run the docs test.*\n`);
    const text = await packageReadme(loadDistribution(), { workspaceDir: root, installText: '# @future-agi/omega-x\n\nnpm install @future-agi/omega-x\n', publicRegistry: true });
    assert.ok(text.includes(usage), 'the section is kept byte-for-byte');
    assert.doesNotMatch(text, /run the docs test/);
  });
});

test('every shipped package README fits the registry page limit', async () => {
  const dist = loadDistribution();
  const { fileURLToPath } = await import('node:url');
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const { shortName } = await import('./coordinates.mjs');
  for (const name of [dist.ship.cli, ...dist.ship.libraries].map(shortName)) {
    const text = await packageReadme(dist, { workspaceDir: path.join(repo, 'packages', name), installText: `# @future-agi/omega-${name}\n\nnpm install @future-agi/omega-${name}\n`, publicRegistry: true, fullReadmeUrl: `${dist.links.repository}/blob/main/packages/${name}/README.md` });
    assert.ok(Buffer.byteLength(text) <= PACKAGE_README_MAX_BYTES, `${name}: ${Buffer.byteLength(text)} bytes`);
    assert.doesNotMatch(text, /install\.sh|Maintainers:|Change notes/, name);
    assert.match(text, /^## Documentation$/m, name);
    assert.equal((text.match(/^\s*(```|~~~)/gm) ?? []).length % 2, 0, `${name}: no code fence is left open`);
  }
});

test('preserved Agents README commands and protocol paths are not Python install instructions', () => {
  const options = { commands: ['omega-agents'] };
  assert.deepEqual(lintText('README.md', 'omega-agents --model echo\n[Guide](components/omega-agents.md)\n`omega-agents-session/v1`\n', options), []);
  assert.deepEqual(lintText('package.json', JSON.stringify({ name: '@future-agi/omega-agent-harness', bin: { 'omega-agents': './dist/omega-agents-cli.js' } }), options), []);
  for (const text of ['pip install omega-agents', 'uv add omega-agents', 'from omega_agents.client import OmegaClient', 'import omega_agents', 'Install `omega-agents` from PyPI']) {
    assert.ok(lintText('README.md', text, options).length > 0, text);
  }
  assert.ok(lintText('package.json', JSON.stringify({ dependencies: { 'omega-agents': '1.0.0' } }), options).length > 0);
  assert.ok(lintText('README.md', 'omega-agents --model echo\n').length > 0, 'only a package declaring this bin may document it as a command');
});

test('third-party notice is classified as documentation, never executable code', () => {
  assert.equal(shippedFileKind('THIRD-PARTY-NOTICES'), 'data');
  assert.equal(shippedFileKind('unreviewed-native.node'), undefined);
});
