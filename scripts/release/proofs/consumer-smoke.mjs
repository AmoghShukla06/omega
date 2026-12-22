#!/usr/bin/env node
// node scripts/release/proofs/consumer-smoke.mjs <build-release output directory, or its npm directory>
// Run only after a frozen workspace install and build-release.mjs. Never contacts a registry.
// macOS: sandbox-exec denies all network operations, including loopback, for npm and consumers.
// Linux equivalent: unshare creates a new user/network namespace with no host network interfaces.
// Missing/disabled sandbox support is a failure, never permission to run without it.
// External runtime packages are packed from the frozen workspace resolution, as packaging-install.mjs
// does, not from a registry/cache. Optional peers used by public subpaths (React) are included explicitly.
// Receipt and isolated scratch tree are retained even on failure; imports prove loading, not live service use.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, loadDistribution, publishedNpmName, shortName } from '../coordinates.mjs';
import { isolatedNpmEnv, npmCommand } from '../lib/npm.mjs';

// Reviewed runtime values from each package's README or public example. Do not replace with
// Object.keys(module).length: a type-only module may legitimately export no runtime values.
export const MAIN_EXPORTS = Object.freeze({
  memory: 'InMemoryMemoryStore', core: 'runAgent', sdk: 'createOmega',
  'studio-protocol': 'StudioClient', 'studio-ui': 'findStudioUiApp',
  'agent-harness': 'createOmegaAgent', bench: 'createSelfImprovementBenchmarkGateResult',
  'browser-tools-provider': 'createOmegaPlaywrightBrowserToolsProvider',
  'code-worker-adapter': 'createOmegaCodeWorkerAdapterManifest',
  'computer-use-provider': 'createComputerUseAgent', gateway: 'createGatewayRunner',
  'model-provider-adapter': 'createOmegaModelProviderAdapter',
  'model-chat-provider': 'createOmegaChatModelProvider',
  'model-response-provider': 'createOmegaResponseModelProvider',
  'realtime-adapter': 'createOmegaRealtimeProviderAdapter',
  'realtime-room-provider': 'createOmegaRoomRealtimeProvider',
  'realtime-web-provider': 'createOmegaWebRealtimeProvider',
  'realtime-telephony-provider': 'createOmegaTelephonyRealtimeProvider',
  'robotics-adapter': 'createOmegaRoboticsProviderAdapter',
  'robotics-ros2-provider': 'createOmegaRos2RoboticsProvider',
  'sandbox-hosted-provider': 'createDaytonaSandboxProvider',
  'workflow-runtime-adapter': 'createOmegaWorkflowRuntimeProviderAdapter',
  'workflow-local-provider': 'startOmegaLocalWorkflowRuntimeProvider',
  'workflow-graph-provider': 'createOmegaGraphWorkflowRuntimeHandler',
  'studio-adapter-omega-agents': 'omegaAgentEntry',
  'langchain-adapter': 'fromLangChainTool'
});

export function publicSubpaths(manifest) {
  const value = manifest.exports;
  assert.ok(value && (typeof value === 'object' || typeof value === 'string'), `${manifest.name ?? 'library'}: exports required`);
  const keys = typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
  const subpaths = keys.some((key) => key.startsWith('.')) ? keys.filter((key) => value[key] !== null) : ['.'];
  assert.ok(subpaths.every((entry) => entry === '.' || entry.startsWith('./')), 'invalid exports subpath');
  assert.ok(subpaths.every((entry) => !entry.includes('*')), 'wildcard exports need an explicit enumeration before smoke');
  assert.ok(subpaths.includes('.'), 'library exports must include the reviewed main entry');
  return subpaths;
}

export function assertInventory(dist, manifest) {
  const actual = manifest.packages.map((entry) => entry.workspace);
  assert.equal(new Set(actual).size, actual.length, 'duplicate release package');
  assert.deepEqual(actual.sort(), [dist.ship.cli, ...dist.ship.libraries].sort(), 'release MANIFEST ship set differs from the decision');
}

export function networkSandbox(platform = process.platform) {
  if (platform === 'darwin') return ['/usr/bin/sandbox-exec', '-p', '(version 1) (allow default) (deny network*)'];
  if (platform === 'linux') return ['unshare', '--user', '--map-root-user', '--net', '--'];
  throw new Error(`no network-deny sandbox configured for ${platform}`);
}

const worker = String.raw`
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const rows = [];
for (const subpath of job.subpaths) {
  const specifier = job.name + (subpath === '.' ? '' : subpath.slice(1));
  const row = { package: job.name, workspace: job.workspace, subpath, status: 'FAIL' };
  try {
    const resolved = await realpath(fileURLToPath(import.meta.resolve(specifier)));
    assert.ok(resolved.startsWith(path.join(await realpath(process.cwd()), 'node_modules') + path.sep), 'resolved outside fresh consumer');
    const mod = await import(specifier);
    row.resolved = resolved;
    if (subpath === '.') {
      assert.notEqual(mod[job.mainExport], undefined, job.mainExport + ' is the documented main export');
      if (job.short === 'core') {
        const model = (await import(job.coreTesting)).scriptedModel({ turns: [{ content: 'packed turn ok' }] });
        const result = await mod.runAgent({ name: 'Packed smoke', instructions: 'Answer once.', model: model.id }, 'ping', { providers: [model] });
        assert.equal(result.content, 'packed turn ok');
      } else if (job.short === 'memory') {
        const store = new mod.InMemoryMemoryStore();
        await store.put(mod.createMemoryRecord({ content: 'packed recall marker', scope: 'user', ownerId: 'smoke', tags: [], importance: 0.5 }));
        assert.equal((await store.search({ text: 'packed recall marker', scopes: ['user'], ownerId: 'smoke', limit: 1 }))[0]?.record.content, 'packed recall marker');
      }
      row.smoke = job.short === 'core' ? 'scripted turn' : job.short === 'memory' ? 'store and recall' : job.mainExport;
    }
    row.status = 'PASS';
  } catch (error) { row.error = String(error.stack ?? error); }
  rows.push(row);
  await writeFile(job.result, JSON.stringify(rows, null, 2) + '\n');
}
if (rows.some((row) => row.status !== 'PASS')) process.exitCode = 1;
`;

export async function consumerSmoke(directory) {
  const input = path.resolve(directory);
  const hasManifest = await realpath(path.join(input, 'MANIFEST.json')).then(() => true, () => false);
  const tarDir = await realpath(hasManifest ? input : path.join(input, 'npm'));
  const receiptPath = path.join(tarDir, 'consumer-smoke.receipt.json');
  const receipt = { schemaVersion: 1, status: 'FAIL', network: null, rows: [], externalPackages: [], optionalNotInstalled: [] };
  try {
    const manifest = JSON.parse(await readFile(path.join(tarDir, 'MANIFEST.json'), 'utf8'));
    const dist = loadDistribution();
    assertInventory(dist, manifest);
    receipt.sourceCommit = manifest.sourceCommit;
    const scratch = await mkdtemp(path.join(tmpdir(), 'omega-consumer-smoke-'));
    receipt.scratch = scratch;
    const project = path.join(scratch, 'project');
    const externalTarDir = path.join(scratch, 'external-tarballs');
    await mkdir(project); await mkdir(externalTarDir);
    const env = { ...await isolatedNpmEnv(path.join(scratch, 'home'), ['registry=http://127.0.0.1:9/', 'offline=true']), OMEGA_NO_UPDATE_CHECK: '1', OMEGA_FI_TRACING: 'off', CI: '1' };
    const [sandbox, ...prefix] = networkSandbox();
    receipt.network = { command: sandbox, args: prefix, enforcedFor: ['tar inspection', 'external packing', 'npm install', 'consumer imports', 'CLI help'] };
    const run = (command, args, cwd = project, timeout = 180_000) => execFileSync(sandbox, [...prefix, command, ...args], { cwd, env, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
    // Fail early if the sandbox executable or the namespace facility is unavailable.
    run(process.execPath, ['--input-type=module', '-e', 'process.exit(0)']);
    const dependencies = {};
    const jobs = [];
    for (const entry of manifest.packages) {
      assert.equal(entry.published, publishedNpmName(dist, entry.workspace), 'manifest name projection');
      assert.equal(path.basename(entry.tarball), entry.tarball, 'tarball must be a filename');
      const archive = await realpath(path.join(tarDir, entry.tarball));
      assert.equal(path.dirname(archive), tarDir, 'tarball escapes release directory');
      const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
      assert.equal(sha256, entry.sha256, `${entry.tarball}: release digest`);
      const pkg = JSON.parse(run('tar', ['-xOf', archive, 'package/package.json']));
      assert.equal(pkg.name, entry.published); assert.equal(pkg.version, entry.version);
      assert.ok(!JSON.stringify(pkg).includes('workspace:'), `${pkg.name}: workspace range`);
      dependencies[pkg.name] = `file:${archive}`;
      const short = shortName(entry.workspace);
      const cli = entry.workspace === dist.ship.cli;
      const subpaths = cli ? ['bin:omega'] : publicSubpaths(pkg);
      if (!cli) assert.ok(MAIN_EXPORTS[short], `${short}: no reviewed main export smoke`);
      jobs.push({ name: pkg.name, workspace: entry.workspace, short, cli, pkg, sha256, subpaths, mainExport: MAIN_EXPORTS[short], coreTesting: `${publishedNpmName(dist, '@omega/core')}/testing` });
      for (const subpath of subpaths) receipt.rows.push({ package: pkg.name, workspace: entry.workspace, subpath, sha256, status: 'NOT_RUN' });
    }
    const externals = new Map();
    const releaseNames = new Set(jobs.map((job) => job.name));
    async function external(owner, name, optional = false) {
      if (releaseNames.has(name)) return;
      assert.ok(!name.startsWith('@omega/') && !name.startsWith('@future-agi/omega'), `unshipped runtime dependency ${name}`);
      let file;
      try { file = await realpath(createRequire(owner).resolve(`${name}/package.json`)); }
      catch (error) {
        if (!optional) throw new Error(`${name}: absent from frozen workspace resolution (${error.message})`);
        receipt.optionalNotInstalled.push({ name, owner }); return;
      }
      const pkg = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(pkg.name, name);
      if (externals.has(name)) {
        assert.equal(externals.get(name).version, pkg.version, `${name}: conflicting frozen versions need an explicit fixture`); return;
      }
      externals.set(name, { version: pkg.version, file });
      const [packed] = JSON.parse(run(npmCommand(), ['pack', path.dirname(file), '--offline', '--ignore-scripts', '--json', '--pack-destination', externalTarDir]));
      assert.equal(packed.name, name); assert.equal(packed.version, pkg.version);
      const archive = path.join(externalTarDir, packed.filename);
      dependencies[name] = `file:${archive}`;
      receipt.externalPackages.push({ name, version: pkg.version, sha256: createHash('sha256').update(await readFile(archive)).digest('hex'), source: file });
      for (const dep of Object.keys(pkg.dependencies ?? {})) await external(file, dep, Object.hasOwn(pkg.optionalDependencies ?? {}, dep));
      for (const dep of Object.keys(pkg.optionalDependencies ?? {})) await external(file, dep, true);
      for (const dep of Object.keys(pkg.peerDependencies ?? {})) await external(file, dep, pkg.peerDependenciesMeta?.[dep]?.optional === true);
    }
    for (const job of jobs) {
      const owner = path.join(REPO_ROOT, 'packages', job.short, 'package.json');
      for (const dep of Object.keys(job.pkg.dependencies ?? {})) await external(owner, dep);
      for (const dep of Object.keys(job.pkg.optionalDependencies ?? {})) await external(owner, dep, true);
      // Library optional peers are exercised by their public subpaths. CLI optional integrations are not.
      for (const dep of Object.keys(job.pkg.peerDependencies ?? {})) {
        if (job.cli && job.pkg.peerDependenciesMeta?.[dep]?.optional === true) continue;
        await external(owner, dep);
      }
    }
    await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'omega-consumer-smoke', private: true, type: 'module', dependencies }, null, 2));
    run(npmCommand(), ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional']);
    const lock = JSON.parse(await readFile(path.join(project, 'package-lock.json'), 'utf8'));
    for (const [location, entry] of Object.entries(lock.packages ?? {})) {
      if (!location) continue;
      assert.ok(entry.resolved?.startsWith('file:') && !entry.link, `${location}: not installed from a local tarball`);
    }
    const workerFile = path.join(project, 'smoke-worker.mjs');
    await writeFile(workerFile, worker);
    for (const job of jobs) {
      const indices = receipt.rows.map((row, i) => row.package === job.name ? i : -1).filter((i) => i >= 0);
      try {
        const installed = JSON.parse(await readFile(path.join(project, 'node_modules', job.name, 'package.json'), 'utf8'));
        assert.deepEqual(installed, job.pkg, `${job.name}: installed manifest differs from tarball`);
        if (job.cli) {
          const output = run(path.join(project, 'node_modules', '.bin', 'omega'), ['--help'], project, 60_000);
          assert.ok(output.length > 0);
          Object.assign(receipt.rows[indices[0]], { status: 'PASS', smoke: 'omega --help' });
        } else {
          job.result = path.join(scratch, `${job.short}.results.json`);
          const jobFile = path.join(scratch, `${job.short}.job.json`);
          await writeFile(jobFile, JSON.stringify(job));
          let failure;
          try { run(process.execPath, [workerFile, jobFile], project, 120_000); } catch (error) { failure = error; }
          const rows = JSON.parse(await readFile(job.result, 'utf8').catch(() => '[]'));
          assert.ok(rows.length <= indices.length, 'unexpected smoke rows');
          for (const row of rows) {
            const i = indices.find((index) => receipt.rows[index].subpath === row.subpath);
            assert.notEqual(i, undefined, 'unknown smoke subpath');
            Object.assign(receipt.rows[i], row);
          }
          if (failure) throw failure;
          assert.equal(rows.length, indices.length, 'missing smoke rows');
        }
      } catch (error) {
        for (const i of indices) if (receipt.rows[i].status === 'NOT_RUN') Object.assign(receipt.rows[i], { status: 'FAIL', error: String(error.message) });
        receipt.errors ??= []; receipt.errors.push({ package: job.name, error: String(error.message) });
      }
      await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    }
    receipt.status = receipt.rows.every((row) => row.status === 'PASS') && !receipt.errors?.length ? 'PASS' : 'FAIL';
  } catch (error) { receipt.error = String(error.stack ?? error); }
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  return { receipt, receiptPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('usage: consumer-smoke.mjs <build-release output directory or npm directory>');
  const { receipt, receiptPath } = await consumerSmoke(process.argv[2]);
  console.log(`${receipt.status}: ${receipt.rows.length} package/subpath rows; ${receiptPath}`);
  process.exitCode = receipt.status === 'PASS' ? 0 : 1;
}
