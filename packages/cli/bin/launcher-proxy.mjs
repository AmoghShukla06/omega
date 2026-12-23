import { spawn } from "node:child_process";

/** Node releases whose global fetch honors NODE_USE_ENV_PROXY. */
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
// SIGUSR2 asks a running `omega web` for a new login address (src/web-launch-address.ts). Windows has no SIGUSR2.
const FORWARDED_SIGNALS = [
  "SIGTERM",
  "SIGHUP",
  ...(process.platform === "win32" ? [] : ["SIGUSR2"]),
];
const GROUP_DELIVERED_SIGNALS = ["SIGINT", "SIGQUIT"];

export function nodeSupportsEnvProxy(version = process.versions.node) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

export function hasProxyEnvironment(env = process.env) {
  return PROXY_VARIABLES.some((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

function alreadyUsesEnvProxy(env, execArgv) {
  return (
    env.NODE_USE_ENV_PROXY === "1" ||
    execArgv.includes("--use-env-proxy") ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(env.NODE_OPTIONS ?? "")
  );
}

export function shouldReexecWithEnvProxy({
  env = process.env,
  execArgv = process.execArgv,
  version = process.versions.node,
} = {}) {
  return (
    nodeSupportsEnvProxy(version) && hasProxyEnvironment(env) && !alreadyUsesEnvProxy(env, execArgv)
  );
}

export function envProxyExecArgv({ execArgv = process.execArgv, argv = process.argv } = {}) {
  return [...execArgv.filter((arg) => arg !== "--use-env-proxy"), ...argv.slice(1)];
}

/** Re-exec the same launcher with Node's native env-proxy support, once per process tree. */
export async function reexecWithEnvProxy({
  env = process.env,
  execArgv = process.execArgv,
  argv = process.argv,
  execPath = process.argv[0],
} = {}) {
  if (!shouldReexecWithEnvProxy({ env, execArgv, version: process.versions.node })) return false;

  // From here this process only waits for the Omega it starts. Its own name keeps a command from taking it for an Omega
  // that ran the command as a tool (src/chat/tool-call-ancestry.ts); the Omega below it is still named `omega`.
  process.title = "omega-launcher";
  const child = spawn(execPath, envProxyExecArgv({ execArgv, argv }), {
    env: { ...env, NODE_USE_ENV_PROXY: "1" },
    stdio: "inherit",
  });
  const handlers = new Map();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => child.kill(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  for (const signal of GROUP_DELIVERED_SIGNALS) {
    const handler = () => {};
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  const result = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  for (const [signal, handler] of handlers) process.off(signal, handler);

  if (result.error !== undefined) {
    process.stderr.write(
      `omega: could not enable Node env proxy support: ${result.error.message}\n`,
    );
    process.exit(1);
  }
  if (result.signal !== null && result.signal !== undefined) {
    process.kill(process.pid, result.signal);
    process.exit(1);
  }
  process.exit(result.code ?? 1);
}
