import type { DockerRunner } from "./docker-runner.js";
import { LocalDeployError } from "./local-record.js";

/** Where the front's state volume is mounted: the target survives a front restart or a host reboot there, not on tmpfs. */
export const FRONT_STATE_DIR = "/front-state";
/** The front's current target ({generation, host, port}); read by the forwarder on every accepted connection. */
export const FRONT_TARGET_PATH = `${FRONT_STATE_DIR}/target`;
/** The writers' lock, on the front's tmpfs: concurrent execs are fenced, and a restart never leaves a stale lock behind. */
export const FRONT_LOCK_PATH = "/tmp/front-target.lock";
/** The refusal when the front's stored target cannot be read: no write can land until its state is reset (local-docker-front.ts names how). */
export const FRONT_UNREADABLE_TARGET = "The front's stored target is unreadable, so it cannot take a new target.";
const TARGET_SCRIPT = `
const fs = require("node:fs"), targetPath = ${JSON.stringify(FRONT_TARGET_PATH)};
const own = (value, key) => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined;
function target(value) {
  const generation = own(value, "generation"), host = own(value, "host"), port = own(value, "port");
  if (!Number.isSafeInteger(generation) || generation < 1 || typeof host !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid target");
  return { generation, host, port };
}
`;

/**
 * Forwarder for the local deployment front.
 * - Non-HTTP TCP streams (and WebSocket upgrades / Expect: 100-continue requests / streaming bodies > 2 MiB) capture one target and pipe
 *   half-open TCP directly.
 * - HTTP/1.1 requests resolve the current target per request (so pooled keep-alive sockets never stay pinned to a
 *   draining revision) and transparently hand off unticketed draining cutover refusals (503 with Retry-After: 0, or,
 *   for GET/HEAD/OPTIONS only, a pre-header upstream disconnect once the target generation has advanced) to the new
 *   target. 1xx interim responses are passed through and the final response is still awaited.
 */
export const FRONT_FORWARDER_SCRIPT: string = TARGET_SCRIPT + `
const net = require("node:net");
const HTTP_METHODS = ["GET ", "POST ", "PUT ", "PATCH ", "DELETE ", "HEAD ", "OPTIONS "];
const HTTP_REQ_LINE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \\S+ HTTP\\/1\\.1\\r\\n/;
const MAX_HEADER_BYTES = 65536;
const MAX_REPLAY_BODY = 2 * 1024 * 1024;
const CRLF2 = Buffer.from("\\r\\n\\r\\n");

function readCurrentTarget() {
  return target(JSON.parse(fs.readFileSync(targetPath, "utf8")));
}

function couldBeHttpPrefix(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 8)).toString("latin1");
  for (let i = 0; i < HTTP_METHODS.length; i += 1) {
    const m = HTTP_METHODS[i];
    if (head.length <= m.length ? m.startsWith(head) : head.startsWith(m)) return true;
  }
  return false;
}

function parseHeaders(headerText) {
  const lines = headerText.split("\\r\\n");
  const firstLine = lines[0] || "";
  const map = Object.create(null);
  for (let i = 1; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(":");
    if (idx > 0) {
      const k = lines[i].slice(0, idx).trim().toLowerCase();
      const v = lines[i].slice(idx + 1).trim();
      map[k] = map[k] === undefined ? v : map[k] + ", " + v;
    }
  }
  return { firstLine, headers: map };
}

function withConnectionHeader(headerText, value) {
  const lines = headerText.split("\\r\\n");
  const out = [lines[0]];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const idx = line.indexOf(":");
    if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === "connection") continue;
    out.push(line);
  }
  out.push("Connection: " + value);
  return out.join("\\r\\n");
}

net.createServer({ allowHalfOpen: true }, (socket) => {
  let upstream;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    socket.destroy();
    if (upstream) upstream.destroy();
  };
  socket.on("error", close);
  socket.on("close", () => {
    closed = true;
    if (upstream) upstream.destroy();
  });

  let initialTarget;
  try {
    initialTarget = readCurrentTarget();
    upstream = net.connect({ host: initialTarget.host, port: initialTarget.port, allowHalfOpen: true });
  } catch {
    close();
    return;
  }

  let mode = "detect";
  let pending = Buffer.alloc(0);
  let initialUpstream = upstream;
  let initialUpstreamErrHandler;
  let initialUpstreamCloseHandler;
  let initialUpstreamDataHandler;

  const enterRaw = (firstTarget, buffered) => {
    mode = "raw";
    socket.removeAllListeners("data");
    socket.removeAllListeners("end");
    let rawUp = initialUpstream;
    initialUpstream = undefined;
    if (!rawUp) {
      try {
        rawUp = net.connect({ host: firstTarget.host, port: firstTarget.port, allowHalfOpen: true });
      } catch {
        close();
        return;
      }
    } else {
      if (initialUpstreamErrHandler) rawUp.off("error", initialUpstreamErrHandler);
      if (initialUpstreamCloseHandler) rawUp.off("close", initialUpstreamCloseHandler);
      if (initialUpstreamDataHandler) rawUp.off("data", initialUpstreamDataHandler);
    }
    upstream = rawUp;
    rawUp.on("error", close);
    rawUp.on("close", () => { if (!rawUp.readableEnded) socket.destroy(); });
    if (buffered && buffered.length > 0) rawUp.write(buffered);
    socket.pipe(rawUp).pipe(socket);
  };

  initialUpstreamErrHandler = () => { if (mode === "detect") close(); };
  initialUpstreamCloseHandler = () => { if (mode === "detect" && !initialUpstream.readableEnded) socket.destroy(); };
  initialUpstreamDataHandler = (chunk) => {
    if (mode !== "detect") return;
    const rawUp = initialUpstream;
    enterRaw(initialTarget, pending);
    pending = Buffer.alloc(0);
    if (!closed && rawUp) socket.write(chunk);
  };
  initialUpstream.on("error", initialUpstreamErrHandler);
  initialUpstream.on("close", initialUpstreamCloseHandler);
  initialUpstream.once("data", initialUpstreamDataHandler);

  let httpState = "headers";
  let httpBuf = Buffer.alloc(0);
  let reqHeaderText = "";
  let reqMethod = "";
  let reqClientClose = false;
  let reqContentLength = 0;
  let reqIndex = 0;
  let inFlight = false;
  let clientEnded = false;

  const sendHttpRequest = (reqHead, reqBody, method, clientClose, useInitial) => {
    inFlight = true;
    let sentTarget;
    let up;
    if (useInitial && initialUpstream && !initialUpstream.destroyed) {
      sentTarget = initialTarget;
      up = initialUpstream;
      initialUpstream = undefined;
      if (initialUpstreamErrHandler) up.off("error", initialUpstreamErrHandler);
      if (initialUpstreamCloseHandler) up.off("close", initialUpstreamCloseHandler);
      if (initialUpstreamDataHandler) up.off("data", initialUpstreamDataHandler);
    } else {
      if (initialUpstream) {
        initialUpstream.destroy();
        initialUpstream = undefined;
      }
      try {
        sentTarget = readCurrentTarget();
        up = net.connect({ host: sentTarget.host, port: sentTarget.port, allowHalfOpen: true });
      } catch {
        close();
        return;
      }
    }

    const forwardUpstreamHead = Buffer.from(withConnectionHeader(reqHead, "close") + "\\r\\n\\r\\n", "latin1");
    let retried = false;
    // A disconnect before response headers may follow the old revision accepting the request, so only
    // idempotent methods are replayed on the advanced target then. An explicit 503 Retry-After: 0
    // refusal means the request was not run, so that replay applies to every method.
    const replayOnDisconnect = method === "GET" || method === "HEAD" || method === "OPTIONS";

    const dispatch = (targetNow, conn) => {
      upstream = conn;
      let respBuf = Buffer.alloc(0);
      let headersDone = false;
      let handedOff = false;
      let keepAliveClient = false;
      let responseComplete = false;
      let remainingBody = -1;
      let isChunked = false;
      let chunkCarry = Buffer.alloc(0);

      const finishRequest = (canKeepAlive) => {
        if (handedOff || responseComplete) return;
        responseComplete = true;
        inFlight = false;
        upstream = undefined;
        if (!conn.destroyed) conn.destroy();
        if (!canKeepAlive || clientClose || closed || clientEnded) {
          socket.end();
          return;
        }
        processHttpBuffer();
      };

      const retryOnTargetAdvance = () => {
        if (retried || closed) return false;
        let nextTarget;
        try { nextTarget = readCurrentTarget(); } catch { return false; }
        if (nextTarget.generation <= targetNow.generation) return false;
        retried = true;
        handedOff = true;
        conn.destroy();
        let nextConn;
        try {
          nextConn = net.connect({ host: nextTarget.host, port: nextTarget.port, allowHalfOpen: true });
        } catch {
          close();
          return true;
        }
        dispatch(nextTarget, nextConn);
        return true;
      };

      const checkChunkedEnd = (chunk) => {
        if (!isChunked) return false;
        const combined = chunkCarry.length > 0 ? Buffer.concat([chunkCarry, chunk]) : chunk;
        // Upstream sends Connection: close, so upstream end cleanly delimits chunked completion.
        chunkCarry = combined.length > 16 ? combined.subarray(combined.length - 16) : combined;
        return false;
      };

      conn.on("error", () => {
        if (handedOff || responseComplete || closed) return;
        if (!headersDone && replayOnDisconnect && retryOnTargetAdvance()) return;
        close();
      });

      conn.on("data", (chunk) => {
        if (handedOff || responseComplete || closed) return;
        if (!headersDone) {
          respBuf = respBuf.length === 0 ? chunk : Buffer.concat([respBuf, chunk]);
          let sep = respBuf.indexOf(CRLF2);
          let rawRespHead = "";
          let rest = respBuf;
          let parsed;
          let status = 0;
          for (;;) {
            if (sep === -1) {
              if (respBuf.length > MAX_HEADER_BYTES) close();
              return;
            }
            rawRespHead = respBuf.subarray(0, sep).toString("latin1");
            rest = respBuf.subarray(sep + 4);
            parsed = parseHeaders(rawRespHead);
            const statusMatch = /^HTTP\\/1\\.[01]\\s+(\\d{3})/.exec(parsed.firstLine);
            status = statusMatch ? Number(statusMatch[1]) : 0;
            // 1xx interim responses (100 Continue, 103 Early Hints) are not final: pass them through
            // unchanged and keep parsing for the final status line. 101 never reaches here (upgrades go raw).
            if (status >= 100 && status < 200 && status !== 101) {
              socket.write(respBuf.subarray(0, sep + 4));
              respBuf = rest;
              sep = respBuf.indexOf(CRLF2);
              continue;
            }
            break;
          }
          const retryAfter = parsed.headers["retry-after"];
          const isCutoverRefusal = status === 503 && (
            retryAfter === "0" ||
            ((method === "GET" || method === "HEAD") && /server_closing/.test(rest.toString("utf8")))
          );
          if (isCutoverRefusal && retryOnTargetAdvance()) return;

          headersDone = true;
          const clHeader = parsed.headers["content-length"];
          const teHeader = (parsed.headers["transfer-encoding"] || "").toLowerCase();
          isChunked = teHeader.includes("chunked");
          const noBody = method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
          const hasExplicitLength = noBody || isChunked || (clHeader !== undefined && /^\\d+$/.test(clHeader));
          keepAliveClient = !clientClose && hasExplicitLength;
          remainingBody = noBody ? 0 : (clHeader !== undefined && /^\\d+$/.test(clHeader) ? Number(clHeader) : -1);

          const outHead = keepAliveClient
            ? Buffer.from(withConnectionHeader(rawRespHead, "keep-alive") + "\\r\\n\\r\\n", "latin1")
            : Buffer.from(withConnectionHeader(rawRespHead, "close") + "\\r\\n\\r\\n", "latin1");
          socket.write(outHead);
          if (rest.length > 0) {
            socket.write(rest);
            if (remainingBody >= 0) remainingBody -= rest.length;
            checkChunkedEnd(rest);
          }
          if (remainingBody === 0) {
            finishRequest(keepAliveClient);
          }
          return;
        }
        socket.write(chunk);
        if (remainingBody >= 0) {
          remainingBody -= chunk.length;
          if (remainingBody <= 0) finishRequest(keepAliveClient);
        } else {
          checkChunkedEnd(chunk);
        }
      });

      conn.on("end", () => {
        if (handedOff || responseComplete || closed) return;
        if (!headersDone) {
          if (replayOnDisconnect && retryOnTargetAdvance()) return;
          close();
          return;
        }
        finishRequest(keepAliveClient);
      });

      conn.on("close", () => {
        if (handedOff || responseComplete || closed) return;
        if (!headersDone) {
          if (replayOnDisconnect && retryOnTargetAdvance()) return;
          close();
          return;
        }
        finishRequest(keepAliveClient);
      });

      conn.write(forwardUpstreamHead);
      if (reqBody.length > 0) conn.write(reqBody);
    };

    dispatch(sentTarget, up);
  };

  const processHttpBuffer = () => {
    if (inFlight || closed || mode !== "http") return;
    if (httpState === "headers") {
      if (httpBuf.length === 0) {
        if (clientEnded) socket.end();
        return;
      }
      const sep = httpBuf.indexOf(CRLF2);
      if (sep === -1) {
        if (httpBuf.length > MAX_HEADER_BYTES) close();
        return;
      }
      const headerText = httpBuf.subarray(0, sep).toString("latin1");
      if (!HTTP_REQ_LINE.test(headerText + "\\r\\n")) {
        enterRaw(reqIndex === 0 ? initialTarget : readCurrentTarget(), httpBuf);
        httpBuf = Buffer.alloc(0);
        return;
      }
      const parsed = parseHeaders(headerText);
      const upgrade = parsed.headers["upgrade"];
      const te = (parsed.headers["transfer-encoding"] || "").toLowerCase();
      const clStr = parsed.headers["content-length"];
      const cl = clStr !== undefined && /^\\d+$/.test(clStr) ? Number(clStr) : 0;
      // An Expect: 100-continue client holds its body until the upstream answers, so it cannot be buffered for replay.
      const expect = parsed.headers["expect"];
      if (upgrade !== undefined || expect !== undefined || te.length > 0 || (clStr !== undefined && !/^\\d+$/.test(clStr)) || cl > MAX_REPLAY_BODY) {
        enterRaw(reqIndex === 0 ? initialTarget : readCurrentTarget(), httpBuf);
        httpBuf = Buffer.alloc(0);
        return;
      }
      reqHeaderText = headerText;
      reqMethod = parsed.firstLine.slice(0, parsed.firstLine.indexOf(" "));
      reqClientClose = (parsed.headers["connection"] || "").toLowerCase().split(",").map((s) => s.trim()).includes("close");
      reqContentLength = cl;
      httpBuf = httpBuf.subarray(sep + 4);
      httpState = "body";
    }
    if (httpState === "body") {
      if (httpBuf.length < reqContentLength) return;
      const body = reqContentLength === 0 ? Buffer.alloc(0) : httpBuf.subarray(0, reqContentLength);
      httpBuf = httpBuf.subarray(reqContentLength);
      httpState = "headers";
      const useInitial = reqIndex === 0;
      reqIndex += 1;
      sendHttpRequest(reqHeaderText, body, reqMethod, reqClientClose, useInitial);
    }
  };

  socket.on("data", (chunk) => {
    if (closed) return;
    if (mode === "detect") {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      if (!couldBeHttpPrefix(pending)) {
        const buf = pending;
        pending = Buffer.alloc(0);
        enterRaw(initialTarget, buf);
        return;
      }
      const sep = pending.indexOf(CRLF2);
      if (sep === -1) {
        if (pending.length > MAX_HEADER_BYTES) {
          const buf = pending;
          pending = Buffer.alloc(0);
          enterRaw(initialTarget, buf);
        }
        return;
      }
      const headerText = pending.subarray(0, sep).toString("latin1");
      const parsed = parseHeaders(headerText);
      const clStr = parsed.headers["content-length"];
      const cl = clStr !== undefined && /^\\d+$/.test(clStr) ? Number(clStr) : 0;
      if (!HTTP_REQ_LINE.test(headerText + "\\r\\n") || parsed.headers["upgrade"] !== undefined ||
          (parsed.headers["transfer-encoding"] || "").length > 0 || (clStr !== undefined && !/^\\d+$/.test(clStr)) || cl > MAX_REPLAY_BODY) {
        const buf = pending;
        pending = Buffer.alloc(0);
        enterRaw(initialTarget, buf);
        return;
      }
      mode = "http";
      httpBuf = pending;
      pending = Buffer.alloc(0);
      processHttpBuffer();
      return;
    }
    if (mode === "http") {
      httpBuf = httpBuf.length === 0 ? chunk : Buffer.concat([httpBuf, chunk]);
      processHttpBuffer();
    }
  });

  socket.on("end", () => {
    if (mode === "detect") {
      const buf = pending;
      pending = Buffer.alloc(0);
      enterRaw(initialTarget, buf);
      if (upstream && !upstream.destroyed) upstream.end();
      return;
    }
    if (mode === "http") {
      clientEnded = true;
      if (!inFlight && httpBuf.length === 0) socket.end();
    }
  });
}).listen(8080, "0.0.0.0");
`;

/**
 * Root exec owns the state directory. A lock on tmpfs fences concurrent execs; the generation fence reads the STORED target, so a
 * restarted front refuses a write at or below the generation it last accepted. The new target is written beside the old one,
 * flushed, and renamed over it, so a reader (or a crash) sees the old target or the new one, never part of one.
 * The lock file holds its writer's pid: a lock whose writer is gone (killed mid-write) is broken, never left to refuse every later
 * write. Under the lock, temporary files a dead writer left are removed first, so a reused pid never collides with one. A stored
 * target that cannot be read refuses the write with reason "unreadable" (the front then needs its state reset; see local-docker-front.ts).
 */
export const FRONT_CONTROL_SCRIPT: string = TARGET_SCRIPT + `
const lockPath = ${JSON.stringify(FRONT_LOCK_PATH)}, stateDir = targetPath.slice(0, targetPath.lastIndexOf("/"));
const base = targetPath.slice(targetPath.lastIndexOf("/") + 1);
function gone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return own(error, "code") === "ESRCH"; }
}
function lock() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      return;
    } catch (error) {
      if (own(error, "code") !== "EEXIST" || attempt > 0) throw error;
      let holder = NaN;
      try { holder = Number(fs.readFileSync(lockPath, "utf8")); } catch {}
      if (!gone(holder)) throw error;
      // Break it by moving it aside under a name only this writer uses, then check that what moved still names the dead pid: a
      // writer that broke and re-took the lock in between holds a live one, which goes back untouched and this write is refused.
      const aside = lockPath + "." + process.pid + ".break";
      fs.renameSync(lockPath, aside);
      let moved = NaN;
      try { moved = Number(fs.readFileSync(aside, "utf8")); } catch {}
      if (moved !== holder) {
        // Put the live lock back without ever replacing one: link it back (fails if a third writer took the lock meanwhile, whose
        // lock then stands), and drop the aside copy either way.
        try { fs.linkSync(aside, lockPath); } catch {}
        try { fs.unlinkSync(aside); } catch {}
        throw error;
      }
      fs.unlinkSync(aside);
    }
  }
}
(async () => {
  let generation = 0, ok = false, locked = false, unreadable = false, temporary;
  try {
    if (process.argv[1] !== "set") throw new Error("Invalid action");
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 4096) throw new Error("Input too large");
      chunks.push(chunk);
    }
    const next = target(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    lock(); locked = true;
    try { generation = target(JSON.parse(fs.readFileSync(targetPath, "utf8"))).generation; }
    catch (error) { if (own(error, "code") !== "ENOENT") { unreadable = true; throw error; } }
    if (next.generation <= generation) throw new Error("Stale target");
    for (const name of fs.readdirSync(stateDir)) {
      if (name.startsWith(base + ".") && name.endsWith(".tmp")) fs.unlinkSync(stateDir + "/" + name);
    }
    temporary = targetPath + "." + process.pid + ".tmp";
    const fd = fs.openSync(temporary, "wx", 0o644);
    try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(temporary, 0o644);
    fs.renameSync(temporary, targetPath);
    temporary = undefined;
    // Make the rename itself durable before acknowledging: after a host crash the volume holds this target.
    try { const dir = fs.openSync(stateDir, "r"); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } } catch {}
    generation = next.generation; ok = true;
  } catch { /* Only the sanitized receipt escapes, never input or filesystem diagnostics. */ }
  finally {
    if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
    if (locked) { try { fs.unlinkSync(lockPath); } catch {} }
  }
  process.stdout.write(JSON.stringify({ ok, generation, ...(unreadable ? { reason: "unreadable" } : {}) }) + "\\n", () => process.exit(0));
})();
`;

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function argument(value: unknown): string {
  if (typeof value !== "string" || !value || value.startsWith("-") || /[\0\r\n]/.test(value)) throw new LocalDeployError("Invalid front arguments.");
  return value;
}
function fragment(value: unknown, flags: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length % 2 !== 0) throw new LocalDeployError("Invalid front arguments.");
  const args: string[] = [];
  for (let i = 0; i < value.length; i += 2) {
    const flag = field(value, String(i));
    if (typeof flag !== "string" || !flags.includes(flag)) throw new LocalDeployError("Invalid front arguments.");
    args.push(flag, argument(field(value, String(i + 1))));
  }
  return args;
}

/**
 * `docker run` arguments for the front: non-root, read-only root, tmpfs /tmp, no secrets, the deployment labels, and one mount, its
 * own state volume at FRONT_STATE_DIR (a plain Docker volume name: no path, no mount options), where its target persists.
 */
export function frontRunArgs(o: { container: string; image: string; network: string; stateVolume: string; publish: readonly string[]; labels: readonly string[] }): string[] {
  const container = argument(field(o, "container")), image = argument(field(o, "image")), network = argument(field(o, "network"));
  const stateVolume = argument(field(o, "stateVolume"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(stateVolume)) throw new LocalDeployError("Invalid front arguments.");
  const publish = fragment(field(o, "publish"), ["--publish", "-p"]), labels = fragment(field(o, "labels"), ["--label"]);
  return ["run", "--detach", "--name", container, "--network", network, "--user", "node", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=1m,mode=0755", "--volume", `${stateVolume}:${FRONT_STATE_DIR}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--restart", "unless-stopped", ...publish, ...labels, "--label", "org.omega.deploy.role=front", "--entrypoint", "node",
    image, "-e", FRONT_FORWARDER_SCRIPT];
}

/**
 * `docker create` arguments for a deployment's first front: the same container as frontRunArgs, created but not started, so it
 * holds no port until `docker start` (Docker allocates a published port only when the container starts).
 */
export function frontCreateArgs(o: Parameters<typeof frontRunArgs>[0]): string[] {
  return ["create", ...frontRunArgs(o).slice(2)];
}

/**
 * `docker run` arguments for a one-off container that writes a target onto a front's state volume before the front starts: the
 * front's own control script (FRONT_CONTROL_SCRIPT, the same lock, generation fence and atomic write as retargetFront), as root
 * on that volume only, with no network, a read-only root, no capabilities and the deployment labels. `--rm` removes it when `docker run`
 * exits; one that missed its deadline or failed can remain, and prepareFirstFront then `rm --force`s it by its four labels (removeFrontSeeds).
 */
export function frontSeedArgs(o: { image: string; stateVolume: string; labels: readonly string[] }): string[] {
  const image = argument(field(o, "image")), stateVolume = argument(field(o, "stateVolume"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(stateVolume)) throw new LocalDeployError("Invalid front arguments.");
  // Root, not `node`, on purpose. The front image creates no /front-state (runtimeDockerfile and projectDockerfile make only the
  // project and data directories), so Docker makes the mount point of a fresh state volume root:root 0755. The control script
  // writes the target on that volume and its lock on the root-owned /tmp tmpfs, and a `node` user can write neither (a seed run
  // as node is refused with "Permission denied"; checked against the node:22 base, which has no /front-state). It is the user
  // of retargetFront's `exec -u 0` too. The seed keeps no network, no capability, a read-only root and the volume as its only
  // mount, so root here reaches nothing the exec into the running front does not already.
  const labels = fragment(field(o, "labels"), ["--label"]);
  return ["run", "--rm", "-i", "--network", "none", "--user", "0", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=1m,mode=0755", "--volume", `${stateVolume}:${FRONT_STATE_DIR}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", ...labels, "--label", "org.omega.deploy.role=front-seed",
    "--entrypoint", "node", image, "-e", FRONT_CONTROL_SCRIPT, "set"];
}

/**
 * Write `target` onto a front's state volume before the front runs (frontSeedArgs); resolves only on the control script's own
 * receipt, as retargetFront does. A front started from that volume serves the target from its first connection.
 */
export async function seedFrontTarget(docker: DockerRunner, o: { image: string; stateVolume: string; labels: readonly string[] },
  target: { generation: number; host: string; port: number }, timeoutMs = 30_000): Promise<number> {
  let args: string[];
  try { args = frontSeedArgs(o); } catch { throw new LocalDeployError("Front target refused or unconfirmed; reconcile its target before cleanup."); }
  return sendTarget(docker, args, target, timeoutMs, "Front seed deadline exceeded");
}

/** Captured container identity only; a lost acknowledgement is ambiguous and must be reconciled. */
export async function retargetFront(docker: DockerRunner, frontId: string,
  target: { generation: number; host: string; port: number }, timeoutMs = 3_000): Promise<number> {
  const id = typeof frontId === "string" && /^[0-9a-f]{64}$/.test(frontId) ? frontId : undefined;
  if (id === undefined) throw new LocalDeployError("Front retarget refused or unconfirmed; reconcile its target before cleanup.");
  return sendTarget(docker, ["exec", "-i", "-u", "0", id, "node", "-e", FRONT_CONTROL_SCRIPT, "set"], target, timeoutMs, "Front exec deadline exceeded");
}

/** Send one target to FRONT_CONTROL_SCRIPT run by `args` (an exec into the front, or a seed run) and check its receipt. */
async function sendTarget(docker: DockerRunner, args: readonly string[], target: { generation: number; host: string; port: number },
  timeoutMs: number, late: string): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined, unreadable = false;
  try {
    const generation = field(target, "generation"), host = field(target, "host"), port = field(target, "port");
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 ||
        typeof host !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) ||
        typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("Invalid front target");
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(late)), timeoutMs);
    });
    const result = await Promise.race([docker([...args], {
      input: JSON.stringify({ generation, host, port }) + "\n", timeoutMs
    }), deadline]);
    const stdout = field(result, "stdout");
    if (field(result, "code") !== 0 || typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > 4096) throw new Error("Invalid front receipt");
    const reply: unknown = JSON.parse(stdout);
    if (field(reply, "reason") === "unreadable") unreadable = true;
    if (field(reply, "ok") !== true || field(reply, "generation") !== generation) throw new Error("Front target refused");
    return generation;
  } catch {
    // An unreadable stored target refuses every write until the front's state is reset; say so (FRONT_UNREADABLE_TARGET).
    throw new LocalDeployError(unreadable ? FRONT_UNREADABLE_TARGET : "Front retarget refused or unconfirmed; reconcile its target before cleanup.");
  }
  finally { clearTimeout(timer); }
}
