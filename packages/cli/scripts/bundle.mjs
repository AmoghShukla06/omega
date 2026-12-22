#!/usr/bin/env node
// Produces a standalone, publishable artifact for @omega/cli that carries NO
// `workspace:*` dependencies. The @omega/* workspace packages are compiled JS
// under each package's dist/, so esbuild can inline them into a single ESM file.
//
// What stays external:
//   - playwright: heavy + native browsers, optional (browser tools).
// Everything required by the normal CLI and Ink TUI, including React, is bundled
// into portable ESM chunks. The TUI remains lazy through code splitting.
//
// Output: packages/cli/dist-bundle/
//   - omega-launch.cjs (bin; checks the Node version, then imports omega.mjs)
//   - omega.mjs      (entry chunk, executable, `#!/usr/bin/env node`)
//   - studio-worker.mjs (the process `omega dev` forks to run a project's code)
//   - chunks/*.mjs   (code-split chunks; the TUI and browser tools live here)
//   - package.json   (thin, publishable, bin -> omega-launch.cjs, no workspace deps)
//   - apply-bundle-swap.sh (the swap helper `omega update --yes` runs; it keeps the replaced copy for rollback)
//   - README.md
//
// Code splitting matters: the source lazily `await import(...)`s the ink/react
// TUI and the Playwright browser tools. A single-file bundle would hoist those
// external imports to eager top-level and force ink/react/playwright to load for
// every command (playwright even downloads browsers). Splitting keeps them in
// separate chunks loaded only when that feature is used.
//
// esbuild is resolved from @omega/cli's declared devDependency, never from an
// ambient global install or an environment override.

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { mkdir, writeFile, readFile, readdir, realpath, rm, chmod, stat, cp } from 'node:fs/promises';
import { assertLauncherEnvFileHandling, renderOmegaLauncher } from './launcher-env-file.mjs';
import { checkLoadSites } from '../../../scripts/release/load-sites.mjs';
import { thirdPartyNotices, requireThirdPartyNotices } from '../../../scripts/release/third-party-notices.mjs';
import { HELD_NAME_WARNING } from '../../../scripts/release/held-text-lint.mjs';
import { GUARD_IMPORT, GUARD_NAME, assertHeldNameGuard, assertPackageScope, prewarmNoopPlugin } from './bundle-held-names.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, '..');
// esbuild writes module paths relative to its working directory: into the module banners that
// scripts/release/runtime-imports.mjs attributes each run-time load by, and into the metafile. Pin it
// to the repository root, so `npm run bundle` (run from packages/cli) and `node
// packages/cli/scripts/bundle.mjs` (run from the root) produce the same bytes and the same review.
const repoRoot = path.resolve(cliDir, '..', '..');
const entry = path.join(cliDir, 'dist', 'index.js');
// `omega dev` runs project code in a worker it starts with child_process.fork, which needs a module path of its
// own: the Studio worker is a second entry point. The worker host looks for it beside the bundle's files.
const studioWorkerEntry = path.resolve(cliDir, '..', 'studio', 'dist', 'worker', 'worker-main.js');
const outDir = path.join(cliDir, 'dist-bundle');
const outFile = path.join(outDir, 'omega.mjs');
const studioWorkerFile = path.join(outDir, 'studio-worker.mjs');

/**
 * The launcher's floor is the packages' declared engines floor, Node 22.18.0: node:sqlite needs 22.13
 * or later, and TypeScript type stripping is on by default from 22.18 (scripts/release/stage-npm.mjs).
 */
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;
const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;

/**
 * Run the generated launcher in a child process that reports an old Node version
 * and assert it refuses cleanly. Spoofing `process.versions.node` (rather than
 * hunting for a real old Node on the build machine) keeps this deterministic and
 * makes the check run on every bundle, everywhere.
 */
async function assertLauncherRefusesOldNode(launcherPath, spoofed) {
  const probe =
    `Object.defineProperty(process.versions,'node',{value:${JSON.stringify(spoofed)},configurable:true});` +
    `Object.defineProperty(process,'version',{value:${JSON.stringify(`v${spoofed}`)},configurable:true});` +
    `require(${JSON.stringify(launcherPath)});`;

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', probe], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

  if (result.code !== 1 || result.stdout !== '') {
    throw new Error(
      `the Node engine preflight did not cleanly refuse Node ${spoofed} — a user below Node ` +
        `${MIN_NODE_VERSION} would reach the runtime instead of an instruction`,
    );
  }
  if (/ERR_UNKNOWN_BUILTIN_MODULE/.test(result.stderr)) {
    throw new Error(
      'the Node engine preflight resolved the real entry before checking the version — ' +
        `it must not reach node:sqlite on Node < ${MIN_NODE_VERSION}`,
    );
  }
  // Both reasons, matching docs/public-docs/get-started/installation.md.
  if (!/node:sqlite, available without a flag from Node 22\.13/.test(result.stderr) ||
      !result.stderr.includes(`type stripping, on by default from Node ${MIN_NODE_VERSION}`)) {
    throw new Error(
      `the Node engine preflight must give both reasons for ${MIN_NODE_VERSION} (node:sqlite from 22.13, ` +
        `type stripping from ${MIN_NODE_VERSION}); stderr was: ${result.stderr.trim()}`,
    );
  }
  if (!result.stderr.includes(`requires Node.js ${MIN_NODE_VERSION} or later`)) {
    throw new Error(
      `the Node engine preflight refused without naming the requirement; stderr was: ${result.stderr.trim()}`,
    );
  }
}

/**
 * Prove the generated launcher opts into Node's env proxy at startup while preserving the
 * launcher path and user arguments. The probe is skipped on build hosts older than Node 22.21,
 * where this native Node feature does not exist yet.
 */
async function assertLauncherReexecsWithEnvProxy(launcherPath) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(major >= 24 || (major === 22 && minor >= 21))) return;

  const probeDir = path.join(outDir, `.env-proxy-launcher-probe-${process.pid}`);
  const probeLauncher = path.join(probeDir, 'omega-launch.cjs');
  const probeEntry = path.join(probeDir, 'omega.mjs');
  try {
    await mkdir(probeDir, { recursive: true });
    await cp(launcherPath, probeLauncher);
    await chmod(probeLauncher, 0o755);
    await writeFile(
      probeEntry,
      "process.stdout.write(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(1), nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY }) + '\\n');\n",
    );
    const env = {
      ...process.env,
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: '',
      https_proxy: '',
      http_proxy: '',
      NO_PROXY: '',
      no_proxy: '',
      NODE_USE_ENV_PROXY: '',
    };
    if (env.NODE_OPTIONS !== undefined) {
      env.NODE_OPTIONS = env.NODE_OPTIONS.replace(/(?:^|\s)--use-env-proxy(?=\s|$)/gu, ' ').trim();
    }
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [probeLauncher, '--probe', 'value'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
      child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error) }));
      child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
    let observed;
    try {
      observed = JSON.parse(result.stdout);
    } catch {
      throw new Error(
        `omega-launch.cjs env-proxy probe returned invalid JSON: code=${result.code} ` +
          `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`,
      );
    }
    if (
      result.code !== 0 ||
      observed.execArgv.includes('--use-env-proxy') ||
      observed.nodeUseEnvProxy !== '1' ||
      observed.argv[0] !== probeEntry ||
      observed.argv.slice(1).join('\\0') !== '--probe\\0value'
    ) {
      throw new Error(
        `omega-launch.cjs did not re-exec with native env proxy support: code=${result.code} ` +
          `observed=${JSON.stringify(observed)} stderr=${JSON.stringify(result.stderr)}`,
      );
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

async function loadEsbuild(cliPkg) {
  if (!cliPkg.devDependencies?.esbuild) {
    throw new Error('@omega/cli must declare esbuild in devDependencies to create a bundle');
  }

  const requireFromCli = createRequire(path.join(cliDir, 'package.json'));
  let resolved;
  try {
    resolved = requireFromCli.resolve('esbuild');
  } catch (error) {
    throw new Error(
      `Unable to resolve declared @omega/cli devDependency esbuild (${cliPkg.devDependencies.esbuild}): ${error.message}`,
    );
  }
  return import(pathToFileURL(resolved).href);
}

async function main() {
  const cliPkg = JSON.parse(await readFile(path.join(cliDir, 'package.json'), 'utf8'));
  // Release version can be stamped at build time without editing the workspace
  // package.json version field (an owner-owned release decision): set
  // OMEGA_RELEASE_VERSION=x.y.z. Defaults to the workspace version.
  const releaseVersion = process.env.OMEGA_RELEASE_VERSION || cliPkg.version;
  const esbuild = await loadEsbuild(cliPkg);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // Playwright and Ink's development-only diagnostics remain opt-in. All normal
  // CLI and TUI dependencies are inlined so a packed artifact installs without
  // resolving npm dependencies.
  const external = ['playwright'];

  // The adapter packages ship `bin` modules (dist/cli.js) that self-execute when
  // run directly, guarded by
  //   if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { ...Cli(...) }
  // Bundling collapses every inlined module's `import.meta.url` to the entry file,
  // so that guard becomes true and the adapter's usage banner fires alongside the
  // real CLI (e.g. `omega --help` printed the model-provider-kit banner first).
  // Neutralize the guard (condition -> `false`) so these bins never self-run when
  // bundled. This is distinct from the real entry's `isMainModule()` in index.js,
  // which is left untouched. A post-build assertion (below) guarantees none slip through.
  const BIN_SELF_EXEC_GUARDS = [
    'process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)',
    'process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === fileURLToPath(import.meta.url)',
  ];
  let strippedBinSelfExec = [];
  const stripBinSelfExecPlugin = {
    name: 'strip-bin-self-exec',
    setup(build) {
      build.onLoad({ filter: /[\\/]cli\.js$/ }, async (args) => {
        const src = await readFile(args.path, 'utf8');
        const guard = BIN_SELF_EXEC_GUARDS.find((value) => src.includes(value));
        if (!guard) return null; // leave non-matching cli.js untouched
        strippedBinSelfExec.push(args.path);
        return { contents: src.split(guard).join('false'), loader: 'js' };
      });
    },
  };

  // Ink loads this development-only hook only when DEV is set. It is not an
  // installed dependency of Ink 6, so resolve it to a bundled no-op instead of
  // leaving a runtime import that a packed, offline install cannot satisfy.
  const optionalDevtoolsPlugin = {
    name: 'bundle-optional-react-devtools',
    setup(build) {
      build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
        path: 'react-devtools-core',
        namespace: 'omega-empty-devtools',
      }));
      build.onLoad({ filter: /.*/, namespace: 'omega-empty-devtools' }, () => ({
        contents: 'export default { initialize() {}, connectToDevTools() {} };',
        loader: 'js',
      }));
    },
  };

  // ws (inside Ink's development-only devtools chunk) tries `require("bufferutil")` and
  // `require("utf-8-validate")` for optional native speed-ups and falls back to JavaScript when they
  // throw. pg (the Postgres run store's driver, inlined) requires `pg-native` only when `pg.native` is
  // read and `pg-cloudflare` only on Cloudflare Workers. Left as they are, Node would look those names up
  // wherever omega is installed, so a package by that name in the user's tree would run. In the bundle each
  // is a module that loads nothing and throws one named error as a missing one does: ws always takes its
  // JavaScript path, pg's `native` reads as absent, and nothing is looked up by name.
  const absentNativePlugin = {
    name: 'bundle-absent-optional-native',
    setup(build) {
      build.onResolve({ filter: /^(?:bufferutil|utf-8-validate|pg-native|pg-cloudflare)$/ }, (args) => ({ path: args.path, namespace: 'omega-absent-native' }));
      build.onLoad({ filter: /.*/, namespace: 'omega-absent-native' }, (args) => ({
        contents:
          `const error = new Error(${JSON.stringify(`Cannot find module '${args.path}' (omega does not bundle it)`)});\n` +
          "error.name = 'OmegaUnbundledModuleError';\nerror.code = 'MODULE_NOT_FOUND';\nthrow error;\n",
        loader: 'js',
      }));
    },
  };

  // The Studio generative UI bundler (packages/studio/src/ui/bundle.ts) and the langgraph.json graph module syntax check
  // (packages/studio/src/project/typescript-syntax.ts) import esbuild, and esbuild's own code resolves packages by name from
  // wherever omega is installed. The load-site guard refuses that (fi-security ruling CLI-BUNDLE-LOAD-SITE-GUARD-FC56423D),
  // so this build swaps in each one's twin that holds no esbuild, with the same exported signature:
  // ui/bundle-unavailable.ts and project/typescript-syntax-unavailable.ts (under @omega/studio's dist/).
  // Core's Postgres bridge starts its worker thread through core's inline-worker.ts. The same guard lets only the
  // resolver start one, so here that file's twin is the resolver itself (module-scope.ts, same startInlineWorker).
  const moduleTwinPlugin = {
    name: 'module-twin',
    setup(build) {
      const studioDist = path.join(repoRoot, 'packages', 'studio', 'dist');
      const twins = new Map([
        [path.join(studioDist, 'ui', 'bundle.js'), path.join(studioDist, 'ui', 'bundle-unavailable.js')],
        [path.join(studioDist, 'project', 'typescript-syntax.js'), path.join(studioDist, 'project', 'typescript-syntax-unavailable.js')],
        [path.join(repoRoot, 'packages', 'core', 'dist', 'inline-worker.js'), path.join(studioDist, 'module-scope.js')],
      ]);
      build.onResolve({ filter: /(?:^|[\\/])(?:bundle|typescript-syntax|inline-worker)\.js$/ }, (args) => {
        const twin = twins.get(path.resolve(args.resolveDir, args.path));
        return twin === undefined ? undefined : { path: twin };
      });
    },
  };

  // This compiler API use supplies an in-memory host. Omit TypeScript's Node host so the lazy ESM chunk does not
  // depend on CommonJS filename globals or carry optional plugin/source-map loaders. The same load-site audit
  // checks the emitted parser chunk along with every other shipped module.
  const parserPath = await realpath(createRequire(path.join(cliDir, 'package.json')).resolve('typescript'));
  const orchestrationParserPlugin = {
    name: 'bundle-orchestration-parser',
    setup(build) {
      build.onLoad({ filter: /[\\/]typescript\.js$/ }, async (args) => {
        if (args.path !== parserPath) return undefined;
        const source = (await readFile(parserPath, 'utf8')).replaceAll('\r\n', '\n');
        const init = 'var sys = (() => {\n';
        const end = '\n})();\nfunction setSys(s) {';
        const from = source.indexOf(init);
        const to = source.indexOf(end);
        if (from < 0 || to <= from || from !== source.lastIndexOf(init) || to !== source.lastIndexOf(end) ||
            !source.slice(from, to).includes('  function getNodeSystem() {')) {
          throw new Error('TypeScript host initialization has changed; review the parser bundle transform');
        }
        const contents = `${source.slice(0, from)}var sys;\nfunction setSys(s) {${source.slice(to + end.length)}`;
        return { contents, loader: 'js' };
      });
    },
  };


  // Hub runtime entrypoints let `omega hub run --from github:...` resolve `@future-agi/omega-core`,
  // `@future-agi/omega-core/testing`, `@future-agi/omega-gateway`, and `@future-agi/omega-memory`
  // from a globally installed CLI in an empty directory with no local node_modules. The CLI bundle
  // enforces strict static load-site verification (scripts/release/load-sites.mjs), so the Hub
  // runtime barrels omit the few server-only worker/psql/optional-native re-exports that the CLI
  // itself already tree-shakes out.
  const HUB_CORE_OMITTED_EXPORTS = new Set([
    './quality-gated-evaluator-worker.js',
    './evolutionary-branch-population.js',
    './harness-os-managed-agents.js',
    './harness-os-tenant-lease.js',
    './harness-os-machine.js',
    './harness-os-runtime.js',
    './harness-os-process-queue.js',
    './harness-os-sdk.js',
    './harness-os-app.js',
    './harness-os-promotion-kernel.js',
    './harness-os-process-kernel.js',
    './harness-os/work-agent/index.js',
  ]);
  const HUB_MEMORY_BACKENDS_OMITTED_EXPORTS = new Set([
    './memory-kuzu-local.js',
    './memory-lancedb.js',
    './memory-faiss.js',
  ]);
  const hubRuntimeEntryPlugin = {
    name: 'hub-runtime-entry',
    setup(build) {
      build.onResolve({ filter: /^omega-hub-runtime:(core|memory|memory-backends|memory-machinery)$/ }, (args) => ({
        path: args.path.slice('omega-hub-runtime:'.length),
        namespace: 'omega-hub-runtime',
      }));
      build.onLoad({ filter: /.*/, namespace: 'omega-hub-runtime' }, async (args) => {
        if (args.path === 'core') {
          const coreDist = path.resolve(repoRoot, 'packages', 'core', 'dist');
          const lines = (await readFile(path.join(coreDist, 'index.js'), 'utf8')).split('\n');
          const filtered = lines
            .filter((line) => {
              const m = line.match(/from\s+["']([^"']+)["']/);
              return !m || !HUB_CORE_OMITTED_EXPORTS.has(m[1]);
            })
            .map((line) => {
              if (line.includes('from "@omega/memory/backends"') || line.includes("from '@omega/memory/backends'")) {
                return 'export * from "omega-hub-runtime:memory-backends";';
              }
              if (line.includes('from "@omega/memory/machinery"') || line.includes("from '@omega/memory/machinery'")) {
                return 'export * from "omega-hub-runtime:memory-machinery";';
              }
              return line;
            });
          return { contents: filtered.join('\n'), loader: 'js', resolveDir: coreDist };
        }
        if (args.path === 'memory') {
          const memDist = path.resolve(repoRoot, 'packages', 'memory', 'dist');
          const src = await readFile(path.join(memDist, 'index.js'), 'utf8');
          const contents = src
            .replace(
              /export\s+\*\s+from\s+["']\.\/backends\/index\.js["'];?/,
              'export * from "omega-hub-runtime:memory-backends";',
            )
            .replace(
              /export\s+\*\s+from\s+["']\.\/machinery\.js["'];?/,
              'export * from "omega-hub-runtime:memory-machinery";',
            );
          return { contents, loader: 'js', resolveDir: memDist };
        }
        if (args.path === 'memory-backends') {
          const backendsDist = path.resolve(repoRoot, 'packages', 'memory', 'dist', 'backends');
          const lines = (await readFile(path.join(backendsDist, 'index.js'), 'utf8')).split('\n');
          const filtered = lines.filter((line) => {
            const m = line.match(/from\s+["']([^"']+)["']/);
            return !m || !HUB_MEMORY_BACKENDS_OMITTED_EXPORTS.has(m[1]);
          });
          return { contents: filtered.join('\n'), loader: 'js', resolveDir: backendsDist };
        }
        if (args.path === 'memory-machinery') {
          const memDist = path.resolve(repoRoot, 'packages', 'memory', 'dist');
          const lines = (await readFile(path.join(memDist, 'machinery.js'), 'utf8')).split('\n');
          const filtered = lines.filter((line) => !line.includes('./memory-optional-dependency.js'));
          return { contents: filtered.join('\n'), loader: 'js', resolveDir: memDist };
        }
        return null;
      });
    },
  };

  const prewarm = prewarmNoopPlugin();

  try {
    await stat(studioWorkerEntry);
  } catch {
    throw new Error(`the Studio worker is not built (${studioWorkerEntry}); run pnpm --filter @omega/studio build first`);
  }

  const result = await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: {
      omega: entry,
      'studio-worker': studioWorkerEntry,
      'hub-core': 'omega-hub-runtime:core',
      'hub-core-testing': path.join(here, 'hub-core-testing-entry.mjs'),
      'hub-gateway': path.resolve(repoRoot, 'packages', 'gateway', 'dist', 'index.js'),
      'hub-memory': 'omega-hub-runtime:memory',
    },
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    platform: 'node',
    format: 'esm', // required for code splitting
    target: 'node22', // node:sqlite is a builtin from Node 22
    define: {
      __OMEGA_BUILD_POSTHOG_KEY__: JSON.stringify(process.env.OMEGA_POSTHOG_KEY ?? ''),
      __OMEGA_BUILD_POSTHOG_HOST__: JSON.stringify(process.env.OMEGA_POSTHOG_HOST ?? ''),
    },
    external,
    plugins: [stripBinSelfExecPlugin, optionalDevtoolsPlugin, absentNativePlugin, moduleTwinPlugin, orchestrationParserPlugin, hubRuntimeEntryPlugin, prewarm.plugin],
    splitting: true, // keep the TUI (ink/react) and browser tools (playwright) in lazy chunks
    logLevel: 'info',
    metafile: true,
    legalComments: 'eof',
    sourcemap: false,
    minify: false,
  });

  prewarm.assertApplied();

  // What esbuild inlined, for the release SBOM (scripts/release/sbom.mjs). It stays beside the bundle
  // and is not in the package's `files`, so it is never shipped. Paths are relative to the CLI package.
  await writeFile(
    path.join(outDir, 'bundle-inputs.json'),
    JSON.stringify(
      {
        inputs: Object.fromEntries(
          Object.entries(result.metafile?.inputs ?? {}).map(([input, meta]) => [
            input.includes(':') ? input : path.relative(cliDir, path.resolve(repoRoot, input)).split(path.sep).join('/'),
            { bytes: meta.bytes },
          ]),
        ),
      },
      null,
      1,
    ) + '\n',
  );

  // Collect all emitted files (entries + hub-runtime entrypoints + chunks).
  const hubRuntimeFiles = [
    path.join(outDir, 'hub-core.mjs'),
    path.join(outDir, 'hub-core-testing.mjs'),
    path.join(outDir, 'hub-gateway.mjs'),
    path.join(outDir, 'hub-memory.mjs'),
  ];
  const chunkFiles = [outFile, studioWorkerFile, ...hubRuntimeFiles];
  try {
    const chunkDir = path.join(outDir, 'chunks');
    for (const f of await readdir(chunkDir)) {
      if (f.endsWith('.mjs')) chunkFiles.push(path.join(chunkDir, f));
    }
  } catch {
    // no chunks dir if nothing split out
  }

  // esbuild's ESM output has no `require`, but some bundled CommonJS deps (e.g.
  // yaml) call require("<builtin>") at runtime, which esbuild's __require shim
  // rejects as "Dynamic require ... is not supported". Inject a real require via
  // createRequire into every module so those calls resolve. The entry's shebang
  // must stay on line 1, so insert the shim right after it.
  const REQUIRE_SHIM =
    "import { createRequire as __omegaCreateRequire } from 'node:module';\n" +
    'const require = __omegaCreateRequire(import.meta.url);\n';
  // The two entries (the CLI and the Studio worker, a separate process) also import the held-name
  // guard first, so it is installed before any of their code can load a module by name.
  for (const f of chunkFiles) {
    let text = await readFile(f, 'utf8');
    const prelude = (f === outFile || f === studioWorkerFile ? GUARD_IMPORT : '') + REQUIRE_SHIM;
    if (text.startsWith('#!')) {
      const nl = text.indexOf('\n');
      text = text.slice(0, nl + 1) + prelude + text.slice(nl + 1);
    } else {
      text = prelude + text;
    }
    await writeFile(f, text);
  }
  const guardPath = path.join(outDir, GUARD_NAME);
  await cp(path.join(here, GUARD_NAME), guardPath);
  const hubResolvePath = path.join(outDir, 'hub-resolve.mjs');
  await cp(path.join(here, 'hub-resolve.mjs'), hubResolvePath);
  await assertHeldNameGuard(guardPath);
  await assertPackageScope(guardPath);

  await chmod(outFile, 0o755);

  // Read every emitted chunk to verify laziness and portable runtime boundaries.
  const chunkSources = Object.fromEntries(
    await Promise.all(chunkFiles.map(async (f) => [f, await readFile(f, 'utf8')])),
  );
  // Text checks (the checkout path below) read every emitted byte, string literals included.
  const allSrc = Object.values(chunkSources).join('\n');
  // What the emitted code still imports at run time comes from esbuild's metafile, not from the text: an
  // output's `imports` entry with `external: true` is an import esbuild left for Node to resolve. A text
  // search also matched import statements inside string literals, such as the generated-entry template
  // @omega/studio inlines (`import { createElement } from "react";`), which the bundle never runs.
  const metafileOutputs = Object.values(result.metafile?.outputs ?? {});
  if (metafileOutputs.length === 0) {
    throw new Error('esbuild returned no metafile outputs; the bundle cannot check what it still imports at run time');
  }
  const runtimeExternalImports = new Set();
  for (const output of metafileOutputs) {
    for (const imported of output.imports ?? []) {
      if (imported.external === true) runtimeExternalImports.add(imported.path);
    }
  }
  // Every Node build imports builtins, which esbuild records as external. None recorded means the metafile
  // does not carry the `external` flag, and the checks below would pass on nothing.
  if (![...runtimeExternalImports].some((name) => name.startsWith('node:'))) {
    throw new Error('the esbuild metafile records no external node: builtin import; the run-time import checks cannot be trusted');
  }
  const importedExternally = (name) => runtimeExternalImports.has(name);

  // Safety net: fail the build if ANY bundled module still self-executes on
  // `argv[1] === import.meta.url`. esbuild aliases the imports (path -> path54,
  // fileURLToPath -> fileURLToPath3), so match tolerantly. The real entry uses
  // isMainModule()/realpathSync, which does NOT match this pattern.
  const survivingSelfExec = /(?:resolve\(process\.argv\[1\]\)|realpath\d*\(process\.argv\[1\]\)\.catch\([^\n]+?)\s*===\s*fileURLToPath\d*\(import\.meta\.url\)/;
  for (const [file, src] of Object.entries(chunkSources)) {
    if (survivingSelfExec.test(src)) {
      throw new Error(
        `bundle self-exec guard survived in ${path.basename(file)} — a bundled bin ` +
          `would run alongside the real CLI. Extend stripBinSelfExecPlugin's filter.`,
      );
    }
  }

  // The entry chunk must NOT eagerly pull in the optional browser runtime.
  const entrySrc = chunkSources[outFile];
  const eagerInEntry = external.filter(
    (name) => entrySrc.includes(`from "${name}"`) || entrySrc.includes(`from"${name}"`),
  );
  if (eagerInEntry.length) {
    process.stderr.write(
      `WARNING: entry chunk eagerly imports externals: ${eagerInEntry.join(', ')}\n` +
        `These will be required for every command (including --help).\n`,
    );
  }

  const browserToolsPkg = JSON.parse(
    await readFile(path.resolve(cliDir, '..', 'browser-tools-provider', 'package.json'), 'utf8'),
  );

  const tuiChunks = chunkFiles.filter(
    (file) => file !== outFile && file !== studioWorkerFile && chunkSources[file].includes('runChatTui'),
  );
  // The Studio worker loads only what running a project needs: never the TUI, never the browser tools.
  const workerSrc = chunkSources[studioWorkerFile];
  if (workerSrc.includes('runChatTui') || /from\s*"playwright"/.test(workerSrc)) {
    throw new Error('the Studio worker entry pulls in the TUI or the browser tools; it must stay a project runner');
  }
  if (tuiChunks.length === 0) {
    throw new Error('bundle did not emit a lazy Ink TUI chunk containing runChatTui');
  }
  const unresolvedTuiRuntime = ['ink', 'react', 'react/jsx-runtime', 'react-devtools-core'].filter(importedExternally);
  if (unresolvedTuiRuntime.length) {
    throw new Error(
      `lazy Ink TUI chunk still expects external runtime dependencies: ${unresolvedTuiRuntime.join(', ')}`,
    );
  }
  if (allSrc.includes(cliDir)) {
    throw new Error('bundle contains the source checkout path and is not portable');
  }

  // Playwright stays external (lazy chunk) and ships as an OPTIONAL DEPENDENCY,
  // so `npm i -g @future-agi/omega` installs the package next to the CLI where
  // the browser tools resolve it (an optional peer is never installed, and then
  // `npx playwright install chromium` alone could not help:). The
  // package does not download browsers on install; Chromium stays a separate,
  // version-pinned step. Its version matches the browser-tools runtime.
  const browserToolsPlaywright = browserToolsPkg.dependencies?.playwright ?? '1.65.1';
  const playwrightReferenced = importedExternally('playwright');

  // Ship a CHANGELOG in the tarball when the package maintains one.
  let hasChangelog = false;
  try {
    const changelog = await readFile(path.join(cliDir, 'CHANGELOG.md'), 'utf8');
    await writeFile(path.join(outDir, 'CHANGELOG.md'), changelog);
    hasChangelog = true;
  } catch {
    // no CHANGELOG.md — fine
  }

  // Ship the atomic-swap helper so `omega update --yes` on a bundle install can self-replace without a
  // toolchain, and keep the copy it replaces for `omega update rollback`. `bundle-update.ts` runs it from
  // beside the install. A bundle without it could not update (and apply-bundle-swap.sh refuses to install
  // one), so its absence fails the build.
  const swap = await readFile(path.join(cliDir, 'scripts', 'apply-bundle-swap.sh'), 'utf8');
  await writeFile(path.join(outDir, 'apply-bundle-swap.sh'), swap);
  await chmod(path.join(outDir, 'apply-bundle-swap.sh'), 0o755);

  // The Studio page `omega dev` serves is a browser bundle @omega/studio-ui builds into dist/app (its own
  // React 18, separate from the TUI's React 19). Only that built directory is copied, as `studio-ui-app`
  // beside the chunks, where @omega/studio-ui's findStudioUiApp() looks for it in a bundle install.
  const studioUiApp = path.resolve(cliDir, '..', 'studio-ui', 'dist', 'app');
  try {
    await stat(path.join(studioUiApp, 'asset-manifest.json'));
  } catch {
    throw new Error(`the Studio page is not built (${studioUiApp}); run pnpm --filter @omega/studio-ui build first`);
  }
  await requireThirdPartyNotices(path.join(studioUiApp, 'THIRD-PARTY-NOTICES'));
  await cp(studioUiApp, path.join(outDir, 'studio-ui-app'), { recursive: true });

  // Ship the Python bridge runtime (launcher + omega_bridge runtime modules, excluding tests and fixtures)
  // so `omega dev`, `omega serve`, and `omega deploy --local-docker` from a packaged CLI install can run
  // Python LangGraph and Python agent projects without throwing "Python bridge runtime is missing" (C1276/C1196).
  const bridgeDist = path.resolve(cliDir, '..', 'studio-adapter-bridge', 'dist');
  const bridgeLauncherSrc = path.join(bridgeDist, 'runtimes.js');
  const bridgePySrc = path.join(bridgeDist, 'omega_bridge');
  try {
    await stat(bridgeLauncherSrc);
    await stat(path.join(bridgePySrc, 'bootstrap.py'));
  } catch {
    throw new Error(`the Python bridge runtime is not built (${bridgeDist}); run pnpm --filter @omega/studio-adapter-bridge build first`);
  }
  const pythonBridgeOut = path.join(outDir, 'python-bridge');
  const pythonBridgeLauncherPath = path.join(pythonBridgeOut, 'runtimes.js');
  await mkdir(path.join(pythonBridgeOut, 'omega_bridge'), { recursive: true });
  const rawBridgeLauncher = await readFile(bridgeLauncherSrc, 'utf8');
  const pythonBridgeLauncher = rawBridgeLauncher.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, '\n');
  await writeFile(pythonBridgeLauncherPath, pythonBridgeLauncher);
  const pythonBridgeShipped = [];
  const copyPythonBridgeDir = async (fromDir, toDir) => {
    await mkdir(toDir, { recursive: true });
    for (const entry of await readdir(fromDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'fixtures') continue;
      const src = path.join(fromDir, entry.name);
      const dst = path.join(toDir, entry.name);
      if (entry.isDirectory()) {
        if (!/^[A-Za-z0-9_]+$/.test(entry.name)) continue;
        await copyPythonBridgeDir(src, dst);
      } else if (entry.isFile() && entry.name.endsWith('.py') && !entry.name.startsWith('test_') && /^[A-Za-z0-9_]+\.py$/.test(entry.name)) {
        await cp(src, dst);
        pythonBridgeShipped.push(path.relative(outDir, dst).split(path.sep).join('/'));
      }
    }
  };
  await copyPythonBridgeDir(bridgePySrc, path.join(pythonBridgeOut, 'omega_bridge'));
  if (!pythonBridgeShipped.includes('python-bridge/omega_bridge/bootstrap.py') ||
      !pythonBridgeShipped.includes('python-bridge/omega_bridge/adapters/langgraph.py')) {
    throw new Error('the staged Python bridge is missing bootstrap.py or adapters/langgraph.py');
  }

  // Ship the isolated Node bridge child runtime (`node_runtime/`) so `omega dev`, `omega serve`,
  // and `omega deploy --local-docker` from an installed CLI bundle can execute LangGraph JS/TS
  // and other Node framework projects without throwing "The installed Node bridge runtime is missing".
  const nodeRuntimeSrc = path.join(bridgeDist, 'node_runtime');
  try {
    await stat(path.join(nodeRuntimeSrc, 'runtime.mjs'));
    await stat(path.join(nodeRuntimeSrc, 'registry.mjs'));
  } catch {
    throw new Error(`the Node bridge runtime is not built (${nodeRuntimeSrc}); run pnpm --filter @omega/studio-adapter-bridge build first`);
  }
  const nodeRuntimeOut = path.join(outDir, 'node_runtime');
  await mkdir(path.join(nodeRuntimeOut, 'adapters'), { recursive: true });
  const nodeBridgeShipped = [];
  for (const name of ['runtime.mjs', 'registry.mjs', 'typescript-resolution.mjs']) {
    const src = path.join(nodeRuntimeSrc, name);
    const dst = path.join(nodeRuntimeOut, name);
    const raw = await readFile(src, 'utf8');
    await writeFile(dst, raw.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, '\n'));
    nodeBridgeShipped.push(`node_runtime/${name}`);
  }
  for (const entry of await readdir(path.join(nodeRuntimeSrc, 'adapters'), { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-z0-9-]+\.js$/.test(entry.name)) continue;
    const src = path.join(nodeRuntimeSrc, 'adapters', entry.name);
    const dst = path.join(nodeRuntimeOut, 'adapters', entry.name);
    const raw = await readFile(src, 'utf8');
    await writeFile(dst, raw.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, '\n'));
    nodeBridgeShipped.push(`node_runtime/adapters/${entry.name}`);
  }
  if (!nodeBridgeShipped.includes('node_runtime/runtime.mjs') ||
      !nodeBridgeShipped.includes('node_runtime/adapters/langgraph-js.js')) {
    throw new Error('the staged Node bridge is missing runtime.mjs or adapters/langgraph-js.js');
  }

  const nodeNotices = await thirdPartyNotices({ metafile: result.metafile, baseDir: repoRoot, repoRoot });
  const browserNotices = await readFile(path.join(studioUiApp, 'THIRD-PARTY-NOTICES'), 'utf8');
  await writeFile(path.join(outDir, 'THIRD-PARTY-NOTICES'), `${nodeNotices}\n===== Studio browser bundle =====\n\n${browserNotices}`);

  // --- Node engine preflight -------------------------------------------------
  // `omega.mjs` statically imports `node:sqlite`, available without a flag from
  // Node 22.13. On an older Node the failure happens while LINKING the module graph —
  // before a single statement in omega.mjs can execute — so a guard placed inside
  // the entry can never run. The user sees a raw
  // `Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite`
  // stack with no hint about what to do. `npm i -g` only WARNS about the engines
  // field, so a too-old Node installs fine and fails at first run.
  //
  // The bin therefore points at a CommonJS launcher. CJS deliberately: this
  // package is `"type": "module"`, and CJS lets the version check run to
  // completion before a dynamic `import()` resolves the real entry.
  const launcherName = 'omega-launch.cjs';
  const launcher = renderOmegaLauncher({
    minNodeMajor: MIN_NODE_MAJOR,
    minNodeMinor: MIN_NODE_MINOR,
    minNodeVersion: MIN_NODE_VERSION,
  });
  const launcherPath = path.join(outDir, launcherName);
  await writeFile(launcherPath, launcher);
  await chmod(launcherPath, 0o755);

  // The launcher is only worth shipping if it actually gates. Prove it here, at
  // build time, by running it in a child whose reported Node version is spoofed
  // below both the major and minor floors: exit 1 with no stdout and a message naming
  // the full requirement — never the raw ERR_UNKNOWN_BUILTIN_MODULE stack.
  for (const spoofed of [`${MIN_NODE_MAJOR - 1}.0.0`, `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR - 1}.0`]) {
    await assertLauncherRefusesOldNode(launcherPath, spoofed);
  }
  await assertLauncherEnvFileHandling(launcherPath);
  await assertLauncherReexecsWithEnvProxy(launcherPath);

  // Every place the bundle loads a module or starts JavaScript goes through the one resolver
  // (packages/studio/src/module-scope.ts), or names a builtin, a file the bundle ships, or the optional
  // peer (scripts/release/load-sites.mjs): nothing else may decide where code comes from. The one
  // reviewed exception is the forged-tool realm module, pinned whole (FORGED_CONTEXT_MODULE_DIGEST).
  // The swap helper is a shell script the bundle ships: its node commands are read too (shell-load-sites.mjs).
  const swapPath = path.join(outDir, 'apply-bundle-swap.sh');
  const loadFiles = Object.fromEntries(
    [
      ...Object.entries(chunkSources), [launcherPath, launcher], [guardPath, await readFile(guardPath, 'utf8')],
      [hubResolvePath, await readFile(hubResolvePath, 'utf8')],
      [swapPath, await readFile(swapPath, 'utf8')], [pythonBridgeLauncherPath, pythonBridgeLauncher],
    ].map(
      ([file, text]) => [path.relative(outDir, file).split(path.sep).join('/'), text],
    ),
  );
  const loads = checkLoadSites(loadFiles, { shipped: [...Object.keys(loadFiles), ...pythonBridgeShipped, ...nodeBridgeShipped], everyRowUsed: true });
  if (loads.problems.length > 0) {
    throw new Error(`the bundle loads code it cannot vouch for:\n  ${loads.problems.join('\n  ')}`);
  }

  const thinPkg = {
    name: cliPkg.name,
    version: releaseVersion,
    type: 'module',
    description: cliPkg.description,
    ...(Array.isArray(cliPkg.keywords) && cliPkg.keywords.length > 0 ? { keywords: cliPkg.keywords } : {}),
    bin: { omega: `./${launcherName}` },
    files: [
      launcherName,
      GUARD_NAME,
      'omega.mjs',
      'studio-worker.mjs',
      'hub-resolve.mjs',
      'hub-core.mjs',
      'hub-core-testing.mjs',
      'hub-gateway.mjs',
      'hub-memory.mjs',
      'chunks',
      'studio-ui-app',
      'python-bridge',
      'node_runtime',
      'README.md',
      'THIRD-PARTY-NOTICES',
      ...(hasChangelog ? ['CHANGELOG.md'] : []),
      'apply-bundle-swap.sh',
    ],
    engines: { node: `>=${MIN_NODE_VERSION}.0` },
    optionalDependencies: { playwright: browserToolsPlaywright },
  };

  if (JSON.stringify(thinPkg).includes('workspace:')) {
    throw new Error('generated package.json must not contain workspace: dependencies');
  }

  await writeFile(path.join(outDir, 'package.json'), JSON.stringify(thinPkg, null, 2) + '\n');

  // This README ships in the release server's tarball (the npm release writes its own, stage-npm.mjs).
  // It names no package under the third-party-held `@omega` scope apart from the one warning, and the
  // release server is the one config value (release/distribution.json releaseServer.baseUrl).
  const releaseServer = await readFile(path.join(repoRoot, 'release', 'distribution.json'), 'utf8')
    .then((text) => JSON.parse(text).releaseServer?.baseUrl || '<release server>')
    .catch(() => '<release server>');
  const readme = `# Omega CLI (standalone bundle)

Self-contained build of the Omega CLI: every Omega package it uses is inlined at
build time, so it runs with no npm dependencies.

${HELD_NAME_WARNING}

Install it with the release installer, which downloads this bundle, checks its
sha256, and records the server it came from so \`omega update --yes\` can update it:

\`\`\`
curl -fsSL ${releaseServer}/install.sh | sh
omega --help
omega chat            # terminal chat experience (Ink TUI)
omega update --yes    # install a newer release from the same server
\`\`\`

Requires Node.js >= ${MIN_NODE_VERSION} (uses the built-in \`node:sqlite\`). The command checks
this itself: on an older Node it prints the version it needs and how to get it,
rather than crashing. The normal CLI and Ink TUI runtime are bundled, so installing
this artifact does not fetch npm dependencies.

## Connecting a model

\`\`\`
omega login openai --api-key        # store an OpenAI API key
omega login openai --oauth          # sign in with ChatGPT (also: github-copilot, xai, google, openrouter)
omega auth login --openai --reuse   # reuse a Codex CLI login already on this machine
omega login claude                  # Anthropic Console API key
omega login --reuse                 # Claude subscription through Claude Code
omega auth status                   # what is configured (secrets never printed)
omega doctor                        # diagnose the environment
\`\`\`

Subscription reuse asks for an explicit acknowledgement first and needs a TTY; it
reads the other CLI's credential store read-only and never writes to it.

## Enabling browser tools (opt-in)

Browser automation is powered by Playwright. The CLI installs the Playwright
package, but not a browser (that would download hundreds of MB). To enable it,
install the Chromium build that Playwright version launches:

\`\`\`
npx -y playwright@${browserToolsPlaywright} install chromium
\`\`\`

\`omega doctor\` shows whether the browser tools are ready.

Until then, browser tools report "browser: unavailable" and every other feature
works normally.

## Regenerating

Built by \`node packages/cli/scripts/bundle.mjs\` in the Omega source checkout,
after the CLI and its workspace dependencies are built.
`;
  await writeFile(path.join(outDir, 'README.md'), readme);

  const { size: entrySize } = await stat(outFile);
  let totalSize = 0;
  for (const f of chunkFiles) totalSize += (await stat(f)).size;
  const outputs = result.metafile?.outputs ?? {};
  const totalInputs = new Set();
  for (const out of Object.values(outputs)) {
    for (const inp of Object.keys(out.inputs ?? {})) totalInputs.add(inp);
  }

  process.stdout.write(
    `\nBundle written to: ${outDir}\n` +
      `  package: ${thinPkg.name}@${thinPkg.version}${process.env.OMEGA_RELEASE_VERSION ? ' (OMEGA_RELEASE_VERSION override)' : ' (workspace version)'}\n` +
      `  bin: ${launcherName} → omega.mjs (Node >=${MIN_NODE_VERSION} preflight verified)\n` +
      `  entry: omega.mjs (${(entrySize / 1048576).toFixed(2)} MB)\n` +
      `  chunks: ${chunkFiles.length - 1}\n` +
      `  total size: ${(totalSize / 1048576).toFixed(2)} MB\n` +
      `  modules inlined: ${totalInputs.size}\n` +
      `  runtime deps: none (normal CLI and TUI bundled)\n` +
      `  lazy Ink TUI chunks: ${tuiChunks.map((file) => path.relative(outDir, file)).join(', ')}\n` +
      `  browser tools (playwright): ${playwrightReferenced ? 'optional dependency; Chromium is a separate step (see README)' : 'not referenced'}\n` +
      `  eager externals in entry: ${eagerInEntry.length ? eagerInEntry.join(', ') : 'none'}\n` +
      `  neutralized bin self-exec guards: ${strippedBinSelfExec.length}${strippedBinSelfExec.length ? ' (' + strippedBinSelfExec.map((p) => path.basename(path.dirname(path.dirname(p))) + '/cli.js').join(', ') + ')' : ''}\n` +
      `  thin package.json + README written to ${outDir}\n`,
  );
}

main().catch(async (err) => {
  process.stderr.write(`bundle failed: ${err?.stack ?? err}\n`);
  // A run that stopped part way (the load-site check runs after omega.mjs is written, before package.json) leaves no
  // bundle behind: that omega.mjs, with no package.json beside it, takes packages/cli as its own package and the
  // workspace as its runtime root, so it would run as neither the workspace CLI nor the installed one.
  await rm(outDir, { recursive: true, force: true }).catch(() => {});
  process.stderr.write(`bundle failed: removed the part-written ${path.relative(process.cwd(), outDir) || outDir}\n`);
  process.exit(1);
});
