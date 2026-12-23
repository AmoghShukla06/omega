import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const repoRoot = resolve(packageRoot, '../..');
export const fixtureRoot = join(packageRoot, 'fixtures');
// Test files run in parallel processes. A token of its own keeps one from taking another's runtime for the one it started.
export const syntheticToken = `node-bridge-synthetic-test-only-${randomUUID()}`;
export const api = '/omega-bridge/v1';
export const digest = value => createHash('sha256').update(value).digest('hex');
export const hashFile = async path => digest(await readFile(path));

// Called from each test body, never from a collection-time import or a hook.
export function requireRuntime(root = packageRoot) {
  const path = join(root, 'src/runtime.mjs');
  assert.ok(existsSync(path), 'Missing product: src/runtime.mjs must exist before this case can pass');
  return path;
}

export async function requireRegistry(root = packageRoot) {
  const path = join(root, 'src/registry.mjs');
  assert.ok(existsSync(path), 'Missing product: src/registry.mjs must exist before this case can pass');
  let registry;
  try { registry = await import(pathToFileURL(path).href); }
  catch { assert.fail('Product registry could not be imported'); }
  for (const name of ['loadAdapters', 'discover', 'threadState', 'validateEntry', 'validateFrame']) {
    assert.equal(typeof registry[name], 'function', `Missing product API: ${name}`);
  }
  return registry;
}

export async function workspace(t) {
  const parent = join(repoRoot, '.omega/node-bridge-tests');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'case-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function put(root, name, content) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { flag: 'wx' });
  return path;
}

// Only product code is copied; synthetic adapters never enter the source installation.
async function copyCode(source, target) {
  await mkdir(target, { recursive: true });
  for (const entry of (await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await copyCode(join(source, entry.name), join(target, entry.name));
    else if (entry.isFile() && /\.(?:mjs|cjs|js|mts|cts|ts)$/.test(entry.name)) {
      await copyFile(join(source, entry.name), join(target, entry.name));
    }
  }
}

export async function installation(t, adapterSources) {
  await requireRegistry();
  const root = join(await workspace(t), 'installation');
  await copyCode(join(packageRoot, 'src'), join(root, 'src'));
  await put(root, 'package.json', JSON.stringify({ type: 'module' }));
  await rm(join(root, 'src/adapters'), { recursive: true, force: true });
  await mkdir(join(root, 'src/adapters'), { recursive: true });
  const sources = adapterSources ?? [await readFile(join(fixtureRoot, 'registry-contract/adapter.mjs'), 'utf8')];
  for (let index = 0; index < sources.length; index++) {
    await put(root, `src/adapters/fixture-${index}.mjs`, sources[index]);
  }
  return { root, registry: await requireRegistry(root) };
}

export async function project(t, files = {}) {
  const root = join(await workspace(t), 'project');
  await mkdir(root, { recursive: true });
  await put(root, 'package.json', JSON.stringify({ type: 'module' }));
  await put(root, 'node_modules/@bridge-fixture/native/package.json', JSON.stringify({
    name: '@bridge-fixture/native', type: 'module', exports: { '.': './index.mjs', './subpath': './index.mjs' },
  }));
  await put(root, 'node_modules/@bridge-fixture/native/index.mjs',
    await readFile(join(fixtureRoot, 'registry-contract/native-sdk.mjs'), 'utf8'));
  for (const [name, source] of Object.entries(files)) await put(root, name, source);
  return root;
}

export const agentModule = `import { NativeAgent } from '@bridge-fixture/native';\nexport const agent = new NativeAgent();\n`;
export const entry = (overrides = {}) => ({
  id: 'agent.main', label: 'Synthetic agent', framework: '@bridge-fixture/native',
  state: 'replay', streams: ['message', 'update', 'custom'], interrupts: false,
  requiredEnv: [], ...overrides,
});
export const request = (overrides = {}) => ({
  runId: 'run-one', entryId: 'agent', threadId: 'thread-one', input: { marker: 'one' },
  previous: null, history: [], resume: null,
  traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
  contentLane: true, ...overrides,
});

export function adapter(overrides = {}) {
  return {
    ADAPTER_ID: 'synthetic-direct', IMPORT_ROOTS: ['@bridge-fixture/native'],
    find: module => [{ agent: module.agent, entry: entry({ id: `${module.__name__}.agent` }) }],
    run: async function* () { yield { kind: 'final', output: null }; },
    ...overrides,
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = server.address().port;
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  return port;
}

async function portTaken(port) {
  const server = createServer();
  return new Promise(resolveTaken => {
    server.once('error', error => resolveTaken(error.code === 'EADDRINUSE'));
    server.listen(port, '127.0.0.1', () => server.close(() => resolveTaken(false)));
  });
}

export async function deadline(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message })), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export async function startRuntime(t, { root = packageRoot, projectRoot, target, env = {}, onLifecycle = () => {}, portAttempts = 3 }) {
  const runtimePath = requireRuntime(root);
  const dataRoot = join(await workspace(t), 'data');
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const child = spawn(process.execPath, [runtimePath, ...(Array.isArray(target) ? target : target ? [target] : [])], {
    cwd: projectRoot,
    // Never inherit credentials, Node preloads, or arbitrary ambient controls.
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: projectRoot,
      OMEGA_BRIDGE_PROTOCOL: 'omega-bridge/1', OMEGA_BRIDGE_PORT: String(port),
      OMEGA_BRIDGE_TOKEN: syntheticToken, OMEGA_BRIDGE_DATA: dataRoot, ...env,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  let closed = false;
  const exited = new Promise(resolveExit => child.once('close', () => {
    closed = true;
    onLifecycle('closed');
    resolveExit();
  }));
  child.on('error', () => {});
  child.once('spawn', () => onLifecycle('started'));
  let closing;
  const close = () => closing ??= (async () => {
    if (!closed) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(500)]);
      if (!closed) child.kill('SIGKILL');
      await deadline(exited, 3000, 'Runtime child did not close');
    }
  })();
  t.after(close);
  const url = `http://127.0.0.1:${port}`;
  const http = (route, { auth = syntheticToken, body, raw, ...options } = {}) => fetch(`${url}${route}`, {
    ...options,
    headers: { ...(auth === null ? {} : { Authorization: `Bearer ${auth}` }),
      ...(body === undefined && raw === undefined ? {} : { 'Content-Type': 'application/json' }), ...options.headers },
    ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }),
    signal: options.signal ?? AbortSignal.timeout(8000),
  });
  let foreign = false;
  try {
    let ready = false;
    const end = Date.now() + 8000;
    while (Date.now() < end && !closed) {
      try {
        const response = await http(`${api}/health`, { signal: AbortSignal.timeout(500) });
        const body = await response.text();
        if (response.status === 401) foreign = true;
        if (response.status === 200 && JSON.parse(body).ready === true) { ready = true; break; }
      } catch { /* A listening child may not be ready yet. */ }
      await delay(20);
    }
    assert.ok(ready, 'Runtime child did not provide authenticated health readiness');
    return { http, close, dataRoot, projectRoot, isClosed: () => closed };
  } catch (error) {
    const exitedEarly = closed;
    await close();
    // Something else can take the port after freePort() releases it. Only then is another port tried: any other failure to start is reported.
    if (exitedEarly && portAttempts > 1 && (foreign || await portTaken(port))) {
      return startRuntime(t, { root, projectRoot, target, env, onLifecycle, portAttempts: portAttempts - 1 });
    }
    throw error;
  }
}

export async function* events(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!block.trim() || block.split('\n').every(line => line.startsWith(':'))) continue;
        const lines = block.split('\n');
        const names = lines.filter(line => line.startsWith('event:'));
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        assert.equal(names.length, 1, 'Each frame must name its event');
        yield { kind: names[0].slice(6).trim(), payload: JSON.parse(data) };
      }
      if (done) break;
    }
    assert.equal(buffer.trim(), '', 'SSE stream ended with a partial frame');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function run(runtime, body) {
  const frames = [];
  for await (const frame of events(await runtime.http(`${api}/runs`, { method: 'POST', body }))) frames.push(frame);
  return frames;
}

export function genericFailure(frames, code = 'adapter_failed') {
  const terminals = frames.filter(frame => ['final', 'interrupt', 'error', 'cancelled'].includes(frame.kind));
  assert.equal(terminals.length, 1, 'Exactly one terminal is required');
  assert.equal(terminals[0].kind, 'error');
  assert.equal(terminals[0].payload.code, code);
  assert.equal(typeof terminals[0].payload.message, 'string');
  assert.ok(terminals[0].payload.message.length > 0 && terminals[0].payload.message.length <= 300);
  assert.doesNotMatch(terminals[0].payload.message, /[\r\n]|fixture-private-detail|node-bridge-synthetic-test-only/);
  assert.equal(frames.at(-1), terminals[0]);
  assert.doesNotMatch(JSON.stringify(frames), /fixture-private-detail|node-bridge-synthetic-test-only/);
}

export async function runtimeHashes() {
  const hashes = {};
  for (const name of ['src/registry.mjs', 'src/runtime.mjs']) {
    const path = join(packageRoot, name);
    hashes[relative(packageRoot, path)] = existsSync(path) ? await hashFile(path) : null;
  }
  return hashes;
}
