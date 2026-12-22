import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const MCP_SERVE_DEFAULT_VERSION: string = (() => {
  for (const rel of ["../package.json", "../../package.json", "./package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof parsed.name === "string" && /^@(omega|future-agi)\//.test(parsed.name) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version;
      }
    } catch {
      // try next manifest path
    }
  }
  return "0.0.0-dev";
})();
import {
  EchoModelProvider,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  createMcpToolServer,
  mcpAgentTool,
  parseAgentSpec,
  serveMcpHttp,
  serveMcpStdio,
  teeWithDefaultTraceEgress,
  type AgentSpec
} from "@omega/core";
import { BoundedContextVersionRegistry } from "./bounded-context-versions.js";
import { credentialSourceNote, withCredentialSourceHint } from "./mcp-serve-credential-note.js";
import { unrecognisedOptionRefusal } from "./unrecognised-option.js";
import { evaluateSpecContractReadiness, projectRuntimeCapabilities } from "./contract-registries.js";

/**
 * `omega mcp serve --spec <file>`: serve one agent to MCP clients (Claude Desktop, Cursor, another
 * framework) as a single tool, `ask_<agent id>`, that takes the user's message and returns the
 * agent's answer. Over stdio by default, which is what a client that starts the command expects; with
 * `--http`, over Streamable HTTP on 127.0.0.1. The model and the spec's tools are resolved as `omega run`
 * resolves them: the spec's model, of which only `echo` runs without `--backend`, and `--backend` replaces
 * it. No route policy, contract policy or context store applies. A spec the runtime would refuse (no
 * provider for its model, a tool or skill that is not registered) is refused before serving. Its own
 * tools stay behind the runtime's approval gate (no handler).
 */
export interface McpServeIo {
  /** Human-readable output in HTTP mode (the URL). */
  readonly stdout?: (text: string) => void;
  /** Status lines. In stdio mode this is the only place text may go. */
  readonly stderr?: (text: string) => void;
  /** Stdio mode: the stream requests arrive on. Defaults to `process.stdin`. */
  readonly stdin?: NodeJS.ReadableStream;
  /** Stdio mode: the stream responses go to. Defaults to `process.stdout`. */
  readonly stdoutStream?: NodeJS.WritableStream;
  /** Environment for `--backend` and `--auth-token-env`. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Stops the server; otherwise SIGINT or SIGTERM does (and, for stdio, the end of the input). */
  readonly signal?: AbortSignal;
}

export const MCP_SERVE_USAGE =
  "usage: omega mcp serve --spec <file> [--tool-name <name>] [--backend <vendor> [--model <model>] [--max-output-tokens <n>]] [--capabilities <file>]\n" +
  "                       [--http [--port <n>] [--host <addr>] [--auth-token-env <VAR>]]\n\n" +
  "Serves the agent in <file> to MCP clients as one tool, ask_<agent id>, which takes { input } and returns the answer.\n" +
  "Stdio by default (for a client that starts this command); --http serves Streamable HTTP at http://127.0.0.1:8788/mcp.\n" +
  "The agent runs on the spec's model, as for 'omega run': only echo runs without --backend, and --backend\n" +
  "replaces the spec's model. A host other than loopback needs --auth-token-env.\n";

const VALUE_FLAGS = ["--spec", "--tool-name", "--backend", "--model", "--max-output-tokens", "--capabilities", "--port", "--host", "--auth-token-env"];
const BOOLEAN_FLAGS = ["--http"];
const DEFAULT_HTTP_PORT = 8788;
/**
 * The server runs until it is stopped and nothing reads its run traces or context versions, so memory
 * keeps at most this many trace events (oldest whole runs evicted first) and context versions (oldest
 * first). Runs still record both, and configured trace egress still gets every event.
 */
const TRACE_MAX_EVENTS = 10_000;
const CONTEXT_VERSION_MAX_RECORDS = 1_000;

/** Runs `omega mcp serve` until it is stopped. Returns the exit code: 0, 1 (cannot start) or 2 (bad arguments). */
export async function mcpServeCommand(args: readonly string[], io: McpServeIo = {}): Promise<number> {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const env = io.env ?? process.env;
  if (args.includes("--help") || args.includes("-h")) {
    out(MCP_SERVE_USAGE);
    return 0;
  }
  const problem = argumentProblem(args);
  if (problem !== undefined) {
    err(`omega mcp serve: ${maskEchoedSpan(problem)}\n${MCP_SERVE_USAGE}`);
    return 2;
  }
  const http = args.includes("--http");
  const portText = valueAfter(args, "--port");
  const port = portText === undefined ? DEFAULT_HTTP_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    err("omega mcp serve: --port takes a number from 0 to 65535.\n");
    return 2;
  }

  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  let agent: AgentSpec;
  try {
    agent = parseAgentSpec(JSON.parse(await readFile(specPath, "utf8")));
  } catch (error) {
    err(`omega mcp serve: cannot read the agent spec ${maskEchoedSpan(specPath)}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  const providers = new ProviderRegistry().register(new EchoModelProvider());
  let runAgent = agent;
  let credentialHint: string | undefined;
  if (args.includes("--backend")) {
    const { resolveBackendProvider } = await import("./backend-provider.js");
    const resolved = await resolveBackendProvider(args, env);
    if (!resolved.ok) {
      err(`omega mcp serve: provider unavailable: ${resolved.message}\n`);
      return resolved.exitCode ?? 1; // 2 for a --backend name no command knows
    }
    providers.register(resolved.provider);
    runAgent = { ...agent, model: resolved.provider.id };
    credentialHint = await describeCredentialSource(valueAfter(args, "--backend")!, env);
    if (credentialHint !== undefined) err(`omega mcp serve: ${credentialHint}\n`);
  }
  const capabilities = await projectRuntimeCapabilities({ specPath, explicit: valueAfter(args, "--capabilities") });
  // Every call would fail with "Agent contract blocked", and a desktop client hides standard error.
  const readiness = evaluateSpecContractReadiness(runAgent, { providers, ...capabilities });
  if (!readiness.runnable) {
    for (const issue of readiness.contract.issues.filter((entry) => entry.severity === "error")) {
      err(issue.code === "model.missing_provider"
        ? `omega mcp serve: no provider for model ${maskEchoedSpan(runAgent.model)}; pass --backend <vendor> [--model <id>].\n`
        : `omega mcp serve: the agent cannot run: ${maskEchoedSpan(issue.path)}: ${maskEchoedSpan(issue.message)}\n`);
    }
    return 1;
  }
  const runtime = new OmegaRuntime({
    providers,
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(new InMemoryTraceSink({ maxEvents: TRACE_MAX_EVENTS })),
    contextVersions: new BoundedContextVersionRegistry(CONTEXT_VERSION_MAX_RECORDS),
    ...capabilities
  });
  const toolName = valueAfter(args, "--tool-name") ?? `ask_${agent.id.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
  const server = createMcpToolServer({
    name: agent.id,
    version: agent.version ?? MCP_SERVE_DEFAULT_VERSION,
    tools: [
      mcpAgentTool({
        name: toolName,
        description: agent.description ?? `Ask ${agent.name}. Send the whole request as input; the result is its answer.`,
        run: async (input, { signal }) => {
          try {
            return await runtime.run(runAgent, { input, ...(signal !== undefined ? { signal } : {}) });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw credentialHint === undefined ? error : new Error(withCredentialSourceHint(message, credentialHint));
          }
        }
      })
    ]
  });
  const what = `${toolName} (agent ${agent.id})`;
  err(`omega mcp serve: model: ${runAgent.model}${runAgent.model === "echo" ? " (replies with the input; pass --backend for a real model)" : ""}\n`);

  if (!http) {
    const output = io.stdoutStream ?? process.stdout;
    // Standard output is the wire: anything the runtime logs goes to standard error instead.
    const restore = output === process.stdout ? routeConsoleToStderr() : () => undefined;
    try {
      const stdio = serveMcpStdio(server, { input: io.stdin ?? process.stdin, output });
      err(`omega mcp serve: serving ${what} on stdio\n`);
      const stop = untilStopped(io.signal);
      await Promise.race([stdio.done, stop.stopped]);
      stop.dispose();
      await stdio.close();
    } finally {
      restore();
    }
    return 0;
  }

  const tokenEnv = valueAfter(args, "--auth-token-env");
  const authToken = tokenEnv === undefined ? undefined : env[tokenEnv];
  if (tokenEnv !== undefined && !authToken) {
    err(`omega mcp serve: --auth-token-env ${environmentVariableNameForMessage(tokenEnv)} names an empty or unset variable.\n`);
    return 1;
  }
  const host = valueAfter(args, "--host") ?? "127.0.0.1";
  if (!authToken && !isLoopbackHost(host)) {
    err(`omega mcp serve: --host ${maskEchoedSpan(host)} is reachable from other machines; pass --auth-token-env <VAR> (a variable that holds a secret; clients send it as Authorization: Bearer <secret>).\n`);
    return 1;
  }
  let listening;
  try {
    listening = await serveMcpHttp(server, {
      port,
      host,
      ...(authToken !== undefined ? { authToken } : {})
    });
  } catch (error) {
    err(`omega mcp serve: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  out(`Serving ${what} at ${listening.url}. Stop with Ctrl-C.\n`);
  await untilStopped(io.signal).stopped;
  await listening.close();
  return 0;
}

function argumentProblem(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (VALUE_FLAGS.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return `${arg} needs a value.`;
      index += 1;
    } else if (!BOOLEAN_FLAGS.includes(arg)) {
      return arg.startsWith("-") ? unrecognisedOptionRefusal(arg, index + 2, { values: VALUE_FLAGS, switches: BOOLEAN_FLAGS }) : `unexpected argument ${arg}.`; // a flag by its position only, `serve` being argument 1 (lead rulings 410 Q2, 497 (2)(iii))
    }
  }
  if (args.includes("--model") && !args.includes("--backend")) {
    return "--model needs --backend <vendor>; without --backend the spec's model runs.";
  }
  return undefined;
}

/** Loopback as `serveMcpHttp` counts it; the library still refuses any other host without a token. */
function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/** Resolves on SIGINT, SIGTERM or `signal`; `dispose` removes the listeners when something else ends the wait. */
function untilStopped(signal?: AbortSignal): { readonly stopped: Promise<void>; dispose(): void } {
  let stop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = () => {
      dispose();
      resolve();
    };
  });
  const dispose = (): void => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    signal?.removeEventListener("abort", stop);
  };
  if (signal?.aborted) {
    stop();
  } else {
    signal?.addEventListener("abort", stop, { once: true });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  return { stopped, dispose };
}

function routeConsoleToStderr(): () => void {
  const methods = ["log", "info", "debug", "warn"] as const;
  const saved = methods.map((method) => console[method]);
  for (const method of methods) {
    console[method] = (...values: unknown[]) => {
      process.stderr.write(`${values.map(String).join(" ")}\n`);
    };
  }
  return () => methods.forEach((method, index) => {
    console[method] = saved[index]!;
  });
}

/** The credential line for a named vendor, or undefined for a backend that is not a connect vendor. */
async function describeCredentialSource(backend: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { chatProviderVendor } = await import("./chat/provider-catalog.js");
    const { VENDOR_PROFILES } = await import("./connect/backend.js");
    const { profileConnectStore } = await import("./chat/profiles.js");
    const vendor = chatProviderVendor(backend);
    if (vendor === undefined) return undefined;
    const saved = (await profileConnectStore(env).load()).credentials[vendor];
    // A stored Claude subscription token is never used, so it is not the credential source.
    const stored = vendor === "anthropic" && saved?.authMode === "oauth" ? undefined : saved;
    const envKeyName = VENDOR_PROFILES[vendor].apiKeyEnv;
    return credentialSourceNote({
      vendor,
      stored: stored === undefined ? undefined : stored.authMode === "oauth" ? "oauth" : "api-key",
      envKeyName,
      envKeySet: Boolean(env[envKeyName]?.trim())
    });
  } catch {
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { environmentVariableNameForMessage, maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
