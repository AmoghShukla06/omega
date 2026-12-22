import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { importUserModule } from "@omega/studio";
import { ASGI_LAUNCHER_MISSING_MESSAGE, bridgeHostConfiguration, startAsgiApplication } from "@omega/studio-adapter-bridge";
import { parseStudioProjectManifest } from "@omega/studio-protocol";
import { LAYOUT_H_CUSTOM_JS_REFUSAL, layoutHChildIdentity, layoutHRefusal } from "../layout-h.js";
import type { ServeMount, ServeMountContext } from "./types.js";
import { langGraphApp, langGraphAppFailure, langGraphAppMatches, loadLangGraphRoutes, type LangGraphApp } from "./custom-langgraph-app.js";

type Declaration = { module: string; export: string };
type Route = Declaration & { method: string; path: string; authorize: { method: string; path: string } };
type Asgi = { asgi: string; prefix: string };
type Mount = (Declaration | Asgi) & { prefix: string; authorize: Route["authorize"]; stream?: boolean };
type Handler = (request: Request) => Response | Promise<Response>;
type Middleware = (request: Request, next: () => Promise<Response>) => Response | Promise<Response>;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
// Built-in mounts, protocol namespaces and Studio's public document/assets paths; not its catch-all fallback.
const RESERVED = ["studio", "health", "metrics", "mcp", "a2a", "docs", "openapi", "openapi.json", "threads", "runs", "crons", "store", "assistants", "assets", "index.html"];
const HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authenticate", "proxy-authorization", "proxy-connection"];
const contains = (prefix: string, pathname: string) => pathname === prefix.slice(0, -1) || pathname.startsWith(prefix);
const matches = (item: Route | Mount | LangGraphApp, method: string, pathname: string) => "prefix" in item
  ? METHODS.includes(method) && ("patterns" in item ? langGraphAppMatches(item, pathname) : contains(item.prefix, pathname)) : item.method === method && item.path === pathname;
const LIMIT = 1024 * 1024;
const REQUEST_TOO_LARGE = Symbol();
const STREAM_TOO_LARGE = Symbol("custom_http_stream_limit");
const STREAM_IDLE = Symbol("custom_http_stream_idle_timeout"), STREAM_DURATION = Symbol("custom_http_stream_duration_timeout");
const STREAM_IDLE_MS = 30_000, STREAM_DURATION_MS = 300_000;
type CustomLimits = { streamIdleMs?: number; streamDurationMs?: number; lifespanTimeoutMs?: number; layoutH?: boolean; hostEnvironment?: NodeJS.ProcessEnv; hostConfiguration?: Readonly<Record<string, string>> }; // Internal test seams, not manifest options.
const DRAINING = Symbol();
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid custom HTTP configuration");
}
function shape(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}
function literal(value: unknown): value is string {
  return typeof value === "string" && /^\/[A-Za-z0-9._~/-]+$/.test(value) && !value.includes("//") && !value.split("/").some(part => part === "." || part === "..");
}
async function bounded(source: AsyncIterable<Uint8Array>, failure: unknown): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.byteLength;
    if (size > LIMIT) throw failure;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Request-local ownership: cancellation never waits for an uncooperative producer or unused tee branch.
function streamLifecycle({ req, res }: ServeMountContext, idleMs: number, durationMs: number) {
  const controller = new AbortController(), terminal = new AbortController(), bodies = new Set<ReadableStream<Uint8Array>>();
  // Clones and transforms can still depend on the original producer's Request signal.
  let stopped = false, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timing = false, failure: symbol | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined, durationTimer: ReturnType<typeof setTimeout> | undefined;
  const expire = (reason: symbol) => {
    if (!timing || stopped) return;
    failure = reason; stop();
    // The pump may already have queued end(); still bound unfinished transport output.
    if (res.headersSent) res.destroy();
  };
  const progress = () => {
    if (!timing || stopped) return;
    clearTimeout(idleTimer); idleTimer = setTimeout(() => expire(STREAM_IDLE), idleMs);
  };
  const start = () => {
    active(); timing = true;
    durationTimer = setTimeout(() => expire(STREAM_DURATION), durationMs);
    progress();
  };
  const cancel = (body: ReadableStream<Uint8Array>) => { if (!body.locked) void body.cancel().catch(() => undefined); };
  const cleanup = () => {
    timing = false; clearTimeout(idleTimer); clearTimeout(durationTimer);
    req.off("aborted", stop); res.off("close", disconnect); res.off("error", stop); res.off("finish", cleanup);
    reader?.releaseLock(); reader = undefined;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true; controller.abort(); terminal.abort();
    if (reader) void reader.cancel().catch(() => undefined);
    for (const body of bodies) cancel(body);
    cleanup();
  };
  const disconnect = () => { if (!res.writableFinished) stop(); else cleanup(); };
  // end() only queues completion: retain disconnect ownership until the transport finishes.
  req.once("aborted", stop); res.once("close", disconnect); res.once("error", stop); res.once("finish", cleanup);
  if (req.aborted || res.destroyed) stop();
  const active = () => { if (stopped) throw failure ?? new Error(); };
  const wait = async <T>(pending: Promise<T>): Promise<T> => {
    let abort!: () => void;
    const ended = new Promise<never>((_, reject) => {
      abort = () => reject(failure ?? new Error()); terminal.signal.addEventListener("abort", abort, { once: true });
      if (stopped) abort();
    });
    try { const result = await Promise.race([pending, ended]); active(); return result; }
    catch (error) { active(); throw error; }
    finally { terminal.signal.removeEventListener("abort", abort); }
  };
  const own = (response: Response) => {
    if (response instanceof Response) progress();
    if (response instanceof Response && response.body) {
      bodies.add(response.body);
      if (stopped) cancel(response.body);
    }
    return response;
  };
  const prepare = (response: Response) => {
    for (const body of bodies) if (body !== response.body) { cancel(body); bodies.delete(body); }
    if (response.bodyUsed) throw new Error();
    reader = response.body?.getReader();
  };
  const write = async (chunk: Uint8Array) => {
    active();
    if (!chunk.byteLength) return;
    if (res.write(chunk)) { progress(); return; }
    let drain!: () => void;
    const ready = new Promise<void>(resolve => { drain = resolve; res.once("drain", drain); });
    try { await wait(ready); progress(); } finally { res.off("drain", drain); }
  };
  const pump = async (secrets: string[], head: boolean) => {
    const current = reader;
    // Cancel unused HEAD input without dropping timers/listeners before final output finishes.
    if (head) { controller.abort(); if (current) void current.cancel().catch(() => undefined); return; }
    if (!current) return;
    // KMP states retain only a matching proper prefix, not an unconditional token-length tail.
    const patterns = secrets.map(secret => {
      const bytes = Buffer.from(secret), failure = new Uint32Array(bytes.length);
      for (let i = 1, matched = 0; i < bytes.length; i++) {
        while (matched && bytes[i] !== bytes[matched]) matched = failure[matched - 1]!;
        if (bytes[i] === bytes[matched]) matched++;
        failure[i] = matched;
      }
      return { bytes, failure, matched: 0 };
    });
    let total = 0, held: Buffer = Buffer.alloc(0);
    for (;;) {
      const { done, value } = await wait(current.read());
      if (done) { await write(held); return; }
      if (value.byteLength) progress();
      total += value.byteLength;
      if (total > LIMIT) throw STREAM_TOO_LARGE;
      for (const byte of value) for (const pattern of patterns) {
        while (pattern.matched && byte !== pattern.bytes[pattern.matched]) pattern.matched = pattern.failure[pattern.matched - 1]!;
        if (byte === pattern.bytes[pattern.matched]) pattern.matched++;
        if (pattern.matched === pattern.bytes.length) throw new Error();
      }
      const combined = Buffer.concat([held, value]), keep = Math.max(0, ...patterns.map(pattern => pattern.matched));
      await write(combined.subarray(0, combined.length - keep));
      held = Buffer.from(combined.subarray(combined.length - keep));
    }
  };
  return { signal: controller.signal, start, active, wait, own, prepare, pump, stop };
}

/** Trusted deployment modules only; no context, loader, provider or isolation boundary is added here. */
export async function createCustomMount(projectPath: string, dataRoot?: string, options: CustomLimits = {}): Promise<ServeMount & { close(): Promise<void> }> {
  const idleMs = (Object.hasOwn(options, "streamIdleMs") ? options.streamIdleMs : undefined) ?? STREAM_IDLE_MS;
  const durationMs = (Object.hasOwn(options, "streamDurationMs") ? options.streamDurationMs : undefined) ?? STREAM_DURATION_MS;
  const lifespanMs = (Object.hasOwn(options, "lifespanTimeoutMs") ? options.lifespanTimeoutMs : undefined) ?? 10_000;
  check(Number.isFinite(idleMs) && idleMs > 0 && Number.isFinite(durationMs) && durationMs > 0);
  check(Number.isFinite(lifespanMs) && lifespanMs > 0);
  // One frozen host configuration for every start this mount makes (a restart included): serve's boot snapshot, or a snapshot taken here once.
  const hostConfiguration = options.hostConfiguration ?? Object.freeze(bridgeHostConfiguration(options.hostEnvironment ?? process.env));
  const children: Awaited<ReturnType<typeof startAsgiApplication>>[] = [];
  let closing: Promise<void> | undefined, startupFailure: Error | undefined;
  let startup: (() => unknown) | undefined, shutdown: (() => unknown) | undefined, started = false;
  const runHook = async (hook: () => unknown): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.resolve().then(hook), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error()), lifespanMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  const close = (): Promise<void> => closing ??= (async () => {
    if (started && shutdown) {
      try { await runHook(shutdown); }
      catch { process.stderr.write("Custom HTTP lifespan failed to stop\n"); }
    }
    await Promise.all(children.map(child => child.close()));
  })();
  try {
    const directory = (await stat(projectPath)).isDirectory();
    const root = await realpath(directory ? projectPath : path.dirname(projectPath));
    const manifest = directory ? path.join(root, "omega.studio.json") : projectPath;
    const http = parseStudioProjectManifest(existsSync(manifest) ? JSON.parse(await readFile(manifest, "utf8")) : { entries: [] }).http ?? {};
    check(shape(http, ["routes", "mounts", "middleware", "lifespan"]));
    const lifespan = Object.hasOwn(http, "lifespan") ? http.lifespan : undefined;
    check(lifespan === undefined || (shape(lifespan, ["module", "export"]) && Object.hasOwn(lifespan, "module") && Object.hasOwn(lifespan, "export")));
    const routes = http.routes === undefined ? [] : http.routes;
    const mounts = http.mounts === undefined ? [] : http.mounts;
    const middleware = http.middleware === undefined ? [] : http.middleware;
    check(Array.isArray(routes) && Array.isArray(mounts) && Array.isArray(middleware));
    const seen = new Set<string>();
    for (const route of routes) {
      check(shape(route, ["method", "path", "module", "export", "authorize"]));
      check(typeof route.method === "string" && METHODS.includes(route.method) && literal(route.path) && route.path.startsWith("/custom/"));
      const key = `${route.method} ${route.path}`;
      check(!seen.has(key));
      seen.add(key);
    }
    const prefixes: string[] = [], streaming = new Set<object>();
    for (const mount of mounts) {
      check(shape(mount, ["prefix", "module", "export", "asgi", "authorize", "stream"]));
      check(!Object.hasOwn(mount, "stream") || typeof mount.stream === "boolean");
      if (Object.hasOwn(mount, "stream") && mount.stream === true) {
        streaming.add(mount);
      }
      check(literal(mount.prefix) && mount.prefix.endsWith("/"));
      const prefix = mount.prefix;
      check(!RESERVED.includes(prefix.split("/")[1]!));
      check(!prefixes.some(other => other.startsWith(prefix) || prefix.startsWith(other)));
      check(!(routes as Route[]).some(route => contains(prefix, route.path)));
      prefixes.push(prefix);
    }
    const langgraph = langGraphApp(root, projectPath); // A Python langgraph.json's http.app: one ASGI child at the root.
    const declared = [...routes, ...mounts, ...(langgraph === undefined ? [] : [langgraph])] as (Route | Mount | LangGraphApp)[];
    for (const route of declared) {
      const authorize = Object.hasOwn(route, "authorize") ? route.authorize : undefined;
      check(shape(authorize, ["method", "path"]) && Object.hasOwn(authorize, "method") && Object.hasOwn(authorize, "path"));
      check(typeof authorize.method === "string" && literal(authorize.path));
    }
    for (const item of middleware) check(shape(item, ["module", "export"]));
    const declarations = [...declared, ...middleware, ...(lifespan === undefined ? [] : [lifespan])] as (Declaration | Asgi)[];
    for (const item of declarations) {
      if ("asgi" in item) {
        check(Object.hasOwn(item, "asgi") && typeof item.asgi === "string" && /^[A-Za-z_][\w.]*:[A-Za-z_]\w*$/.exec(item.asgi)?.[0] === item.asgi);
        check(!Object.hasOwn(item, "module") && !Object.hasOwn(item, "export"));
        continue;
      }
      check(typeof item.module === "string" && /^\.\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js)$/.test(item.module));
      check(!item.module.slice(2).split("/").some(part => part === "." || part === ".." || part === ""));
      check(typeof item.export === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item.export));
    }
    // Layout H: a JS route, middleware or lifespan module is imported into this host process, which cannot take the child identity.
    // It is refused before any module is imported; ASGI mounts and http.app (children) take the hand-off instead.
    if ((options.layoutH ?? layoutHChildIdentity()) && declarations.some(item => !("asgi" in item))) {
      startupFailure = layoutHRefusal("custom JS mounts", LAYOUT_H_CUSTOM_JS_REFUSAL);
      throw startupFailure;
    }
    const references = await Promise.all(declarations.map(async item => {
      if (item === langgraph) return langgraph.appFile;
      const target = "asgi" in item ? item.asgi.split(/[.:]/)[0]! : item.module;
      // Python prefers a regular package over a same-named module, and a module over a namespace package.
      const pythonPackage = "asgi" in item && existsSync(path.join(root, target, "__init__.py"));
      const pythonFile = "asgi" in item && !pythonPackage && existsSync(path.join(root, `${target}.py`));
      check(!("asgi" in item) || pythonPackage || pythonFile);
      const file = await realpath(path.resolve(root, pythonFile ? `${target}.py` : target));
      const relative = path.relative(root, file), info = await stat(file);
      check(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      check(pythonPackage ? info.isDirectory() : info.isFile());
      if (pythonPackage) {
        const initializer = await realpath(path.join(file, "__init__.py")), inside = path.relative(root, initializer);
        check(inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside) && (await stat(initializer)).isFile());
      }
      return `./${relative.split(path.sep).join("/")}`;
    }));
    const functions: (Handler | Middleware)[] = [];
    for (const [index, item] of declarations.entries()) {
      if ("asgi" in item) continue;
      const exported = (await importUserModule(references[index]!, root))[item.export];
      if (item === lifespan) {
        check(shape(exported, ["startup", "shutdown"]));
        const start = Object.hasOwn(exported, "startup") ? exported.startup : undefined;
        const stop = Object.hasOwn(exported, "shutdown") ? exported.shutdown : undefined;
        check(!Object.hasOwn(exported, "startup") || typeof start === "function");
        check(!Object.hasOwn(exported, "shutdown") || typeof stop === "function");
        startup = typeof start === "function" ? () => start.call(exported) : undefined;
        shutdown = typeof stop === "function" ? () => stop.call(exported) : undefined;
      } else {
        check(typeof exported === "function");
        functions[index] = exported as Handler | Middleware;
      }
    }
    for (const [index, item] of declarations.entries()) {
      if (!("asgi" in item)) continue;
      try {
        const rootPath = item.prefix.slice(0, -1);
        const child = await startAsgiApplication({ root, app: item.asgi, rootPath, environment: process.env, hostConfiguration, maxResponseBytes: LIMIT,
          streamResponses: streaming.has(item), ...(item === langgraph ? { appFile: langgraph.appFile, variables: langgraph.variables } : {}),
          dataDir: path.join(dataRoot ?? path.join(root, ".omega"), "asgi", String(index)), output: () => undefined });
        children.push(child);
        const problem = item === langgraph ? await loadLangGraphRoutes(langgraph, child.fetch, RESERVED, [...(routes as Route[]).map(route => route.path), ...prefixes].map(name => name.split("/")[1]!)) : undefined;
        if (problem !== undefined) { startupFailure = new Error(problem); throw startupFailure; }
        functions[index] = (request: Request) => {
          // uvicorn adds root_path itself; send a mount-local path, retaining the query and body.
          const url = new URL(request.url);
          url.pathname = url.pathname.slice(rootPath.length) || "/";
          return child.fetch(new Request(url, request));
        };
      } catch (error) {
        const missing = "uvicorn is not installed; add uvicorn to your project's requirements";
        const detail = error instanceof Error && error.message === `ASGI application did not become ready: ${missing}`
          ? missing
          : error instanceof Error && error.message === ASGI_LAUNCHER_MISSING_MESSAGE
            ? ASGI_LAUNCHER_MISSING_MESSAGE
            : "ASGI application failed to start";
        startupFailure ??= item === langgraph ? langGraphAppFailure(langgraph, error, detail) : new Error(`Custom ASGI mount ${item.prefix} failed to start: ${detail}`);
        throw startupFailure;
      }
    }
    if (lifespan !== undefined) {
      try { if (startup) await runHook(startup); started = true; }
      catch {
        startupFailure = new Error("Custom HTTP lifespan failed to start");
        throw startupFailure;
      }
    }
    const handlers = functions.slice(0, declared.length) as Handler[];
    const chain = functions.slice(declared.length) as Middleware[];
    const handle = async (context: ServeMountContext, dispatch?: () => void | Promise<void>): Promise<void> => {
        const { req, res, cors } = context;
        let dispatched = false, dispatching = Promise.resolve();
        let stream: ReturnType<typeof streamLifecycle> | undefined;
        const refuse = (status: number) => { req.resume(); context.sendError(status, "custom_http_error", "Custom HTTP request failed", { ...cors }); };
        try {
          const index = dispatch ? -1 : declared.findIndex(route => matches(route, context.method, context.pathname));
          const mounted = dispatch !== undefined || "prefix" in declared[index]!;
          if (!dispatch) {
            const { authorize } = declared[index]!;
            if (!context.tokenAccepted) { refuse(401); return; }
            const denial = await context.authorize(authorize.method, authorize.path);
            if (denial !== undefined) { refuse(denial); return; }
            if (context.draining() && !["GET", "HEAD"].includes(context.method)) { refuse(503); return; }
          }
          // One read of the server-populated request target (recorded in the proto-read baseline).
          const url = req.url;
          if (!dispatch && ((mounted ? url?.split("?")[0] : url) !== context.pathname || url?.includes("#"))) { refuse(400); return; }
          const body = dispatch ? Buffer.alloc(0) : await bounded(req.iterator({ destroyOnReturn: false }), REQUEST_TOO_LARGE);
          const headers = new Headers();
          if (mounted) {
            const blocked = new Set([...HOP, "authorization", "x-api-key", "cookie", "host", "x-omega-auth-user", ...(req.headers.connection ?? "").toLowerCase().split(",").map(name => name.trim())]);
            for (const [name, value] of Object.entries(req.headers)) {
              if (value !== undefined && !blocked.has(name) && !name.startsWith("x-forwarded-")) {
                for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
              }
            }
          } else for (const name of ["accept", "content-type"]) if (typeof req.headers[name] === "string") headers.set(name, req.headers[name]);
          const target = dispatch ? `${context.pathname}${new URL(url ?? context.pathname, "http://custom.invalid").search}` : mounted ? url : context.pathname;
          if (!dispatch && streaming.has(declared[index]!)) stream = streamLifecycle(context, idleMs, durationMs);
          const apiKey = req.headers["x-api-key"];
          const secrets = [context.upstream.token, req.headers.authorization?.replace(/^Bearer\s+/i, ""), ...(Array.isArray(apiKey) ? apiKey : [apiKey])].filter((s): s is string => Boolean(s));
          const request = new Request(`http://custom.invalid${target}`, { method: context.method, headers,
            ...(stream ? { signal: stream.signal } : {}),
            ...(dispatch || ["GET", "HEAD"].includes(context.method) ? {} : { body: new Uint8Array(body) }) });
          if (!dispatch && context.draining() && !["GET", "HEAD"].includes(context.method)) { refuse(503); return; }
          let invalidNext = false, failed = false;
          const invoke = async (position: number): Promise<Response> => {
            stream?.active();
            if (!dispatch && context.draining() && !["GET", "HEAD"].includes(context.method)) throw DRAINING;
            if (position === chain.length) {
              if (failed) throw new Error(); // An outer middleware already failed: never run the handler or dispatch.
              if (!dispatch) {
                const response = await handlers[index]!(request);
                return stream ? stream.own(response) : response;
              }
              dispatched = true;
              return await new Promise<Response>((resolve, reject) => {
                let captured = false;
                const capture = (explicit?: unknown) => {
                  if (captured) return;
                  captured = true;
                  try {
                    const headers = new Headers(), overrides = new Headers();
                    for (const [name, value] of Object.entries(res.getHeaders())) {
                      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, String(item));
                    }
                    const pairs = Array.isArray(explicit) ? Array.from({ length: explicit.length / 2 }, (_, i) => [String(explicit[2 * i]), explicit[2 * i + 1]] as const)
                      : Object.entries(explicit !== null && typeof explicit === "object" ? explicit : {});
                    for (const [name, value] of pairs) {
                      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) overrides.append(name, String(item));
                    }
                    overrides.forEach((value, name) => headers.set(name, value));
                    resolve(new Response(null, { status: res.statusCode, headers }));
                  } catch (error) { reject(error); }
                };
                const writeHead = res.writeHead;
                res.writeHead = (...args: unknown[]) => {
                  const result = Reflect.apply(writeHead, res, args) as typeof res;
                  capture(typeof args[1] === "object" ? args[1] : args[2]);
                  return result;
                };
                // A built-in that fails before writing gets the generic 500 now, even if middleware never settles.
                // Dispatch retains context.principal: the Studio mount stamps its actor and replaces Authorization.
                dispatching = Promise.resolve().then(dispatch).then(() => capture(), error => { reject(error); if (res.headersSent) res.destroy(); else if (!res.destroyed) refuse(500); });
              });
            }
            let next: Promise<Response> | undefined, open = true;
            try {
              const result = chain[position]!(request, () => {
                if (!open || next) {
                  if (open) invalidNext = true;
                  const rejected = Promise.reject<Response>(new Error());
                  void rejected.catch(() => undefined);
                  return rejected;
                }
                next = invoke(position + 1);
                void next.catch(() => undefined);
                return next;
              });
              if (!(result instanceof Promise)) open = false;
              const response = result instanceof Promise ? await result : result;
              stream?.own(response);
              open = false;
              if (next) await next;
              return response;
            } catch (error) {
              failed = true; // Inner layers may still be pending; they can no longer reach the handler or built-in.
              open = false;
              throw error;
            } finally { open = false; }
          };
          stream?.start();
          const pending = invoke(0);
          const response = await (stream ? stream.wait(pending) : pending);
          if (dispatched) { await dispatching.catch(() => undefined); return; } // Dispatch owns the response, including SSE.
          if (dispatch) req.resume();
          if (invalidNext || !(response instanceof Response) || response.status < 200) throw new Error();
          const output = stream || response.body === null ? Buffer.alloc(0) : await bounded(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), new Error());
          const contentType = response.headers.get("content-type") ?? "application/octet-stream";
          const values: string[] = [];
          if (mounted) response.headers.forEach(value => { values.push(value); }); else values.push(contentType);
          if (secrets.some(secret => output.includes(secret) || values.some(value => value.includes(secret)))) throw new Error();
          const reply: Record<string, string> = Object.create(null);
          if (mounted) {
            const blocked = new Set([...HOP, "set-cookie", "www-authenticate", "content-length", ...(response.headers.get("connection") ?? "").toLowerCase().split(",").map(name => name.trim())]);
            response.headers.forEach((value, name) => { if (!blocked.has(name) && !name.startsWith("access-control-")) reply[name] = value; });
            if (cors.vary) reply.vary = [cors.vary, reply.vary].filter(Boolean).join(", ");
          }
          stream?.prepare(response);
          res.writeHead(response.status, { ...cors, "content-type": mounted ? "application/octet-stream" : contentType, "cache-control": "no-store", ...reply,
            ...(stream ? {} : { "content-length": output.length }), "x-content-type-options": "nosniff" });
          if (stream) { res.flushHeaders(); await stream.pump(secrets, context.method === "HEAD"); }
          res.end(stream || context.method === "HEAD" ? undefined : output);
        } catch (error) {
          stream?.stop();
          if (dispatched) { await dispatching.catch(() => undefined); return; }
          if (!res.headersSent && !res.destroyed) {
            // Middleware may consume the bridge body before public headers commit.
            const bridgeLimit = stream && error instanceof Error && Object.hasOwn(error, "code")
              && (error as Error & { code: unknown }).code === "ASGI_RESPONSE_BYTE_LIMIT";
            if (error === STREAM_TOO_LARGE || bridgeLimit) context.sendError(500, "custom_http_stream_limit", "Custom HTTP stream exceeded 1048576 bytes", { ...cors });
            else if (error === STREAM_IDLE) context.sendError(504, "custom_http_stream_idle_timeout", `Custom HTTP stream made no progress for ${STREAM_IDLE_MS} ms`, { ...cors });
            else if (error === STREAM_DURATION) context.sendError(504, "custom_http_stream_duration_timeout", `Custom HTTP stream exceeded ${STREAM_DURATION_MS} ms`, { ...cors });
            else refuse(error === REQUEST_TOO_LARGE ? 413 : error === DRAINING ? 503 : 500);
          } else res.destroy();
        }
    };
    return {
      name: "custom", access: () => "token", handle, close,
      matches: request => declared.some(route => matches(route, request.method, request.pathname)),
      ...(chain.length === 0 ? {} : { wrapBuiltin: handle })
    };
  } catch { await close(); throw startupFailure ?? new Error("Invalid custom HTTP configuration"); }
}
