// Test plumbing, not shown on the page: run `omega web` (the built CLI in this checkout) as a child
// process with a small, fixed environment, wait for its "running at" line, and stop it with a signal.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OMEGA_BIN = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");

export interface OmegaWeb {
  readonly child: ChildProcess;
  /** The server's origin (the printed address without its one-time token). */
  readonly url: string;
  readonly port: number;
  /** The session token exchanged from the one-time launch address; `call` sends it in `x-omega-web-session`. */
  readonly sessionToken: string;
  output(): string;
  /** Send the signal and resolve with the exit code (null when the process died by the signal). */
  stop(signal?: NodeJS.Signals): Promise<number | null>;
}

export function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** The environment the child gets: nothing from your shell except PATH, so no key or variable leaks in. */
export function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1", ...extra };
}

/** Run `omega <args>` to completion: for the commands that refuse to start. */
export function runOmega(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [OMEGA_BIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });
}

/** Start `omega web <args>` and resolve once it prints the address it serves. */
export function startOmegaWeb(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<OmegaWeb> {
  const tokenDir = args.includes("--token-file") ? undefined : mkdtempSync(join(tmpdir(), "omega-web-token-"));
  const tokenFile = tokenDir === undefined ? undefined : join(tokenDir, "launch.token");
  const spawnArgs = [OMEGA_BIN, "web", ...(tokenFile === undefined ? [] : ["--token-file", tokenFile]), ...args];
  const cleanupTokenDir = () => {
    if (tokenDir !== undefined) rmSync(tokenDir, { recursive: true, force: true });
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, spawnArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => {
      cleanupTokenDir();
      resolveExit(code);
    }));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      cleanupTokenDir();
      reject(new Error(`omega web did not start within 60 s:\n${output}`));
    }, 60_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /running at (http:\/\/\S+)/.exec(output);
      if (match === null) return;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stdout.on("data", (more: Buffer) => (output += more.toString()));
      const printed = new URL(match[1]!);
      const port = Number(printed.port);
      const token = printed.searchParams.get("token") ?? (tokenFile === undefined ? "" : readFileSync(tokenFile, "utf8").trim());
      const launchPath = token === "" ? `${printed.pathname}${printed.search}` : `/?token=${encodeURIComponent(token)}`;
      void exchange(port, launchPath).then(({ sessionToken }) => resolve({
        child,
        url: printed.origin,
        port,
        sessionToken,
        output: () => output,
        stop: (signal = "SIGTERM") => {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal);
          return exited;
        }
      }), (error) => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        cleanupTokenDir();
        reject(error);
      });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    void exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`omega web exited (${code}) before it started:\n${output}`));
    });
  });
}

export interface WebAnswer {
  readonly status: number;
  readonly contentType: string;
  readonly text: string;
}

/** Opens the printed address once, as the browser does: the one-time token becomes a cookie-free fragment session. */
function exchange(port: number, path: string): Promise<{ sessionToken: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      const match = /^\/#s=([A-Za-z0-9_-]+)$/.exec(String(res.headers.location ?? ""));
      if (res.statusCode === 303 && res.headers["set-cookie"] === undefined && match !== null) resolve({ sessionToken: match[1]! });
      else reject(new Error(`the printed address answered ${String(res.statusCode)} without a fragment session token`));
    });
    req.on("error", reject);
    req.end();
  });
}

/** One HTTP request to the server over node:http, so the test sets every header, Host and Origin included; with the session header. */
export function call(
  web: OmegaWeb,
  { method = "GET", path = "/", headers = {}, body }: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<WebAnswer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: web.port, method, path, headers: { host: `127.0.0.1:${web.port}`, "x-omega-web-session": web.sessionToken, ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, contentType: String(res.headers["content-type"] ?? ""), text }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}
