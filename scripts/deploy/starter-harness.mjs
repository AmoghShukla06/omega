#!/usr/bin/env node
/**
 * Automated runnable framework starter verification harness.
 *
 * Exercises Omega's real local-Docker deployment and secret-forwarding pipeline
 * (`parseDeployArgs`, `deployCommand`, `localDockerOptions`, `deployLocalDocker`,
 * `runArgs`, `bundleProject`, `startAgentServer`, and `@omega/studio-adapter-bridge`)
 * against all twelve real framework starters under `examples/deploy-matrix/` using a
 * deterministic local mock HTTP provider (`/v1/chat/completions` and `/v1/messages`).
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const AGENT_SERVER_DIST = path.join(
  REPO_ROOT,
  "packages",
  "agent-server",
  "dist",
  "index.js",
);
export const CLI_DEPLOY_DIST = path.join(REPO_ROOT, "packages", "cli", "dist", "deploy-command.js");
export const DEFAULT_STARTER_ENV_ROOT =
  process.env.OMEGA_STARTER_ENV_ROOT ?? "/tmp/omega-starter-envs";

export const STARTER_REGISTRY = Object.freeze([
  {
    id: "omega-ts",
    frameworkId: "omega-ts",
    name: "Omega TypeScript",
    starterDir: "examples/deploy-matrix/omega-ts",
    runtime: "node",
    manifestFile: "package.json",
    expectedPackages: ["@future-agi/omega-core"],
    expectedRuntime: "@future-agi/omega-core",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "langgraph-python",
    frameworkId: "langgraph",
    name: "LangGraph Python",
    starterDir: "examples/deploy-matrix/langgraph-python",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["langgraph", "langchain-openai"],
    expectedRuntime: "langgraph",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "mastra-ts",
    frameworkId: "mastra",
    name: "Mastra",
    starterDir: "examples/deploy-matrix/mastra-ts",
    runtime: "node",
    manifestFile: "package.json",
    expectedPackages: ["@mastra/core", "@ai-sdk/openai"],
    expectedRuntime: "@mastra/core",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "crewai-python",
    frameworkId: "crewai",
    name: "CrewAI",
    starterDir: "examples/deploy-matrix/crewai-python",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["crewai"],
    expectedRuntime: "crewai",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "openai-agents-python",
    frameworkId: "openai-agents",
    name: "OpenAI Agents",
    starterDir: "examples/deploy-matrix/openai-agents-python",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["openai-agents"],
    expectedRuntime: "openai-agents",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "adk-python",
    frameworkId: "google-adk",
    name: "Google ADK",
    starterDir: "examples/deploy-matrix/adk-python",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["google-adk", "litellm"],
    expectedRuntime: "google-adk",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "claude-agent-sdk",
    frameworkId: "claude-agent-sdk",
    name: "Claude Agent SDK",
    starterDir: "examples/deploy-matrix/claude-agent-sdk",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["claude-agent-sdk"],
    expectedRuntime: "claude-agent-sdk",
    requiredSecrets: ["ANTHROPIC_API_KEY"],
    providerProtocol: "anthropic",
    baseUrlEnv: "ANTHROPIC_BASE_URL",
    modelEnv: "ANTHROPIC_MODEL",
    defaultModel: "claude-haiku-4-5",
  },
  {
    id: "pydantic-ai",
    frameworkId: "pydantic-ai",
    name: "Pydantic AI",
    starterDir: "examples/deploy-matrix/pydantic-ai",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["pydantic-ai-slim", "openai"],
    expectedRuntime: "pydantic-ai",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "autogen",
    frameworkId: "autogen-agentchat",
    name: "AutoGen",
    starterDir: "examples/deploy-matrix/autogen",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["autogen-agentchat", "autogen-ext"],
    expectedRuntime: "autogen-agentchat",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "langgraph-js",
    frameworkId: "langgraph-js",
    name: "LangGraph.js",
    starterDir: "examples/deploy-matrix/langgraph-js",
    runtime: "node",
    manifestFile: "package.json",
    expectedPackages: ["@langchain/langgraph", "@langchain/openai"],
    expectedRuntime: "@langchain/langgraph",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "strands",
    frameworkId: "strands-agents",
    name: "Strands",
    starterDir: "examples/deploy-matrix/strands",
    runtime: "python",
    manifestFile: "requirements.txt",
    expectedPackages: ["strands-agents", "openai"],
    expectedRuntime: "strands-agents",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "vercel-ai",
    frameworkId: "vercel-ai-sdk",
    name: "Vercel AI SDK",
    starterDir: "examples/deploy-matrix/vercel-ai",
    runtime: "node",
    manifestFile: "package.json",
    expectedPackages: ["ai", "@ai-sdk/openai"],
    expectedRuntime: "ai",
    requiredSecrets: ["OPENAI_API_KEY"],
    providerProtocol: "openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
  },
]);

export function resolveStarterDir(starter) {
  return path.resolve(REPO_ROOT, starter.starterDir);
}

function messageContentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return String(content ?? "");
}

export async function startMockOpenAiProvider() {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const reqPath = (req.url ?? "").split("?")[0];
      const isOpenAi = req.method === "POST" && reqPath.endsWith("/chat/completions");
      const isAnthropic = req.method === "POST" && reqPath.endsWith("/messages");
      if (!isOpenAi && !isAnthropic) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.length > 0 ? JSON.parse(raw) : {};
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const normalizedMessages = messages.map((m) => ({
        role: m?.role ?? "user",
        content: messageContentToText(m?.content),
      }));
      const stripReminders = (s) =>
        String(s ?? "")
          .replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gu, "")
          .trim();
      const userMessages = normalizedMessages
        .filter((m) => m.role === "user")
        .map((m) => ({ ...m, visible: stripReminders(m.content) }))
        .filter((m) => m.visible.length > 0);
      const lastUser =
        userMessages.length > 0 ? userMessages[userMessages.length - 1].visible : "";
      const model =
        typeof body.model === "string"
          ? body.model
          : isAnthropic
            ? "claude-haiku-4-5"
            : "gpt-4o-mini";
      calls.push({
        protocol: isAnthropic ? "anthropic" : "openai",
        authorization: req.headers.authorization ?? "",
        xApiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "",
        model,
        messages: normalizedMessages,
      });
      const content = `OK from mock provider (${model}, turns=${userMessages.length}): ${lastUser}`;
      const callIdx = calls.length;

      if (isAnthropic) {
        const msgId = `msg_mock_${callIdx}`;
        const message = {
          id: msgId,
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: content }],
          model,
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 8 },
        };
        if (body.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const startMsg = {
            ...message,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 12, output_tokens: 0 },
          };
          const events = [
            { type: "message_start", message: startMsg },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: content },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 8 },
            },
            { type: "message_stop" },
          ];
          for (const event of events) {
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(message));
        return;
      }

      const id = `chatcmpl-mock-${callIdx}`;
      const created = 1700000000 + callIdx;
      const usage = {
        prompt_tokens: 12,
        completion_tokens: 8,
        total_tokens: 20,
      };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        const chunk1 = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        };
        const chunk2 = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage,
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    anthropicBaseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function loadOmegaModules() {
  if (!existsSync(AGENT_SERVER_DIST)) {
    throw new Error(
      `Built @omega/agent-server missing at ${AGENT_SERVER_DIST}; run pnpm build first.`,
    );
  }
  if (!existsSync(CLI_DEPLOY_DIST)) {
    throw new Error(
      `Built @omega/cli deploy module missing at ${CLI_DEPLOY_DIST}; run pnpm build first.`,
    );
  }
  const agentServer = await import(pathToFileURL(AGENT_SERVER_DIST).href);
  const cliDeploy = await import(pathToFileURL(CLI_DEPLOY_DIST).href);
  return {
    startAgentServer: agentServer.startAgentServer,
    checkDeployProject: agentServer.checkDeployProject,
    deployLocalDocker: agentServer.deployLocalDocker,
    DEFAULT_RUNTIME_IMAGE: agentServer.DEFAULT_RUNTIME_IMAGE,
    RUNTIME_CONTRACT: agentServer.RUNTIME_CONTRACT,
    RUNTIME_CONTRACT_LABEL: agentServer.RUNTIME_CONTRACT_LABEL,
    RUNTIME_IMAGE_LABEL: agentServer.RUNTIME_IMAGE_LABEL,
    SERVE_CONTAINER_PORT: agentServer.SERVE_CONTAINER_PORT,
    parseDeployArgs: cliDeploy.parseDeployArgs,
    localDockerOptions: cliDeploy.localDockerOptions,
    deployCommand: cliDeploy.deployCommand,
  };
}

export function extractModelCalls(runBody) {
  const candidates = [
    runBody?.usage?.modelCalls,
    runBody?.modelCalls,
    runBody?.output?.modelCalls,
    runBody?.output?.usage?.modelCalls,
  ];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * Prepare the isolated runtime environment for a starter without adding `node_modules`
 * or `.venv` inside the project directory itself (keeping `bundleProject` clean).
 */
function prepareStarterRuntime(starter, absDir, scratchDir) {
  const envRoot = process.env.OMEGA_STARTER_ENV_ROOT ?? DEFAULT_STARTER_ENV_ROOT;
  if (starter.runtime === "node") {
    const candidates = [
      path.join(absDir, "node_modules"),
      path.join(envRoot, starter.id, "node_modules"),
      ...(starter.id === "omega-ts" ? [path.join(REPO_ROOT, "node_modules")] : []),
    ];
    const found = candidates.find((dir) => existsSync(dir));
    if (!found) {
      throw new Error(
        `Missing installed Node dependencies for ${starter.id}. Run \`npm install\` in ${starter.starterDir} or set OMEGA_STARTER_ENV_ROOT.`,
      );
    }
    // Node ESM resolution walks parent directories; placing node_modules in scratchDir
    // keeps scratchDir/project clean for bundleProject while letting server.mjs import real deps.
    symlinkSync(found, path.join(scratchDir, "node_modules"), "dir");
    return { pathPrefix: null };
  }

  const venvBins = [path.join(absDir, ".venv", "bin"), path.join(envRoot, starter.id, "bin")];
  const foundBin = venvBins.find((binDir) => existsSync(path.join(binDir, "python3")));
  if (!foundBin) {
    throw new Error(
      `Missing Python virtual environment for ${starter.id}. Run \`python3 -m venv .venv && .venv/bin/pip install -r requirements.txt\` in ${starter.starterDir} or set OMEGA_STARTER_ENV_ROOT.`,
    );
  }
  return { pathPrefix: foundBin };
}

function parseLabelsFromDockerArgs(args) {
  const labels = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--label" && typeof args[i + 1] === "string") {
      const pair = args[i + 1];
      const eq = pair.indexOf("=");
      if (eq !== -1) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return labels;
}

/**
 * Apply Docker's exact `-e` / `--env` flag semantics:
 *  - `--env KEY=VALUE` sets KEY to VALUE in the container environment.
 *  - `--env KEY` (name only) forwards KEY from the docker CLI's own `options.env` if present.
 */
function buildContainerEnvFromDockerRunArgs(args, dockerEnv = {}) {
  const containerEnv = {};
  const argvAssignedNames = [];
  const argvNameOnlyForwarded = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--env" && args[i] !== "-e") continue;
    const spec = args[i + 1];
    if (typeof spec !== "string") continue;
    const eq = spec.indexOf("=");
    if (eq !== -1) {
      const key = spec.slice(0, eq);
      const val = spec.slice(eq + 1);
      containerEnv[key] = val;
      argvAssignedNames.push(key);
    } else {
      argvNameOnlyForwarded.push(spec);
      if (Object.hasOwn(dockerEnv, spec) && typeof dockerEnv[spec] === "string") {
        containerEnv[spec] = dockerEnv[spec];
      }
    }
  }
  return { containerEnv, argvAssignedNames, argvNameOnlyForwarded };
}

/**
 * In-process Docker container runner for `deployLocalDocker`.
 *
 * Instead of mocking `/health` or bypassing deploy secret forwarding, this runner executes
 * real `startAgentServer` inside `docker run --detach` using ONLY the container environment
 * that `deployLocalDocker` + `runArgs` passed via `--env` and `dockerOptions.env`.
 */
function createLocalDockerContainerHarness({
  modules,
  workDir,
  scratchDir,
  deployName,
  prefix,
  runtimePathPrefix,
  secretValuesToGuard = [],
}) {
  const {
    startAgentServer,
    DEFAULT_RUNTIME_IMAGE,
    RUNTIME_CONTRACT,
    RUNTIME_CONTRACT_LABEL,
    RUNTIME_IMAGE_LABEL,
    SERVE_CONTAINER_PORT,
  } = modules;

  const OK = { code: 0, stdout: "", stderr: "" };
  const SBOM = {
    format: "omega-sbom/1",
    node: process.versions.node,
    runtime: [{ name: "@omega/cli", version: "1.5.0", license: null }],
    project: [],
  };
  const containers = new Map();
  const volumes = new Map();
  const images = new Set();
  const imageIds = new Map();
  const liveServers = new Map();
  const dockerCalls = [];
  let seq = 0;
  let lastContainerRun = null;

  const scratchHome = path.join(scratchDir, "home");
  const scratchTmp = path.join(scratchDir, "tmp");
  mkdirSync(scratchHome, { recursive: true });
  mkdirSync(scratchTmp, { recursive: true });

  const imageIdFor = (tag) => {
    if (!imageIds.has(tag)) {
      seq += 1;
      imageIds.set(tag, `sha256:${String(seq).padStart(64, "0")}`);
    }
    return imageIds.get(tag);
  };

  const matchesFilters = (name, labels, args) => {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== "--filter") continue;
      const filter = args[i + 1] ?? "";
      if (filter.startsWith("name=") && !name.includes(filter.slice(5))) return false;
      if (filter.startsWith("label=")) {
        const eq = filter.indexOf("=", 6);
        const key = filter.slice(6, eq);
        const val = filter.slice(eq + 1);
        if (labels[key] !== val) return false;
      }
    }
    return true;
  };

  const findContainer = (ref) => {
    if (containers.has(ref)) return containers.get(ref);
    for (const item of containers.values()) {
      if (item.id === ref) return item;
    }
    return undefined;
  };

  const startContainerProcess = async (item) => {
    const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
    const childPath = runtimePathPrefix ? `${runtimePathPrefix}:${basePath}` : basePath;
    // Construct container process environment STRICTLY from `containerEnv` emitted by deployLocalDocker.
    // Omit OMEGA_DEPLOY_NAME inside the host-process simulation so bridge state writes to the temp
    // project's .omega/bridge instead of requiring root /data/bridge on the host filesystem.
    const serverEnv = {
      PATH: childPath,
      HOME: scratchHome,
      TMPDIR: scratchTmp,
      ...item.containerEnv,
    };
    delete serverEnv.OMEGA_DEPLOY_NAME;
    const token = item.containerEnv.OMEGA_SERVE_TOKEN;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("deployLocalDocker did not provide OMEGA_SERVE_TOKEN to container.");
    }
    const handle = await startAgentServer({
      projectPath: workDir,
      port: 0,
      host: "127.0.0.1",
      token,
      storePath: path.join(scratchDir, `runs-${item.name}.sqlite`),
      graceMs: 100,
      env: serverEnv,
    });
    const stampedRevision = Number(item.containerEnv.OMEGA_DEPLOY_REVISION ?? 1);
    const proxy = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const headers = { ...req.headers };
        delete headers.host;
        const upstream = await fetch(`${handle.url}${req.url ?? "/"}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        const upstreamBuf = Buffer.from(await upstream.arrayBuffer());
        if (req.method === "GET" && req.url === "/health" && upstream.status === 200) {
          const parsed = JSON.parse(upstreamBuf.toString("utf8"));
          if (parsed && typeof parsed === "object" && parsed.deployment == null) {
            parsed.deployment = { name: deployName, revision: stampedRevision };
          }
          const patched = Buffer.from(JSON.stringify(parsed), "utf8");
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(patched.length),
          });
          res.end(patched);
          return;
        }
        const outHeaders = {};
        upstream.headers.forEach((value, key) => {
          if (key.toLowerCase() !== "transfer-encoding") outHeaders[key] = value;
        });
        res.writeHead(upstream.status, outHeaders);
        res.end(upstreamBuf);
      } catch (error) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
    await new Promise((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(item.port, "127.0.0.1", () => resolve());
    });
    liveServers.set(item.name, {
      close: async () => {
        await new Promise((resolve) => proxy.close(() => resolve()));
        await handle.close().catch(() => undefined);
      },
    });
    item.running = true;
  };

  const stopContainerProcess = async (item) => {
    item.running = false;
    const handle = liveServers.get(item.name);
    if (handle) {
      liveServers.delete(item.name);
      await handle.close().catch(() => undefined);
    }
  };

  const docker = async (args, callOptions = {}) => {
    dockerCalls.push([...args]);
    // Security invariant: no secret value may ever enter docker argv.
    for (const secretVal of secretValuesToGuard) {
      if (secretVal && args.some((arg) => arg.includes(secretVal))) {
        throw new Error("Secret value leaked into docker command arguments.");
      }
    }

    const ok = (stdout) => ({ ...OK, stdout });
    if (args[0] === "context" && args[1] === "inspect") {
      return ok("unix:///var/run/docker.sock\n");
    }
    if (args[0] === "port" && args[2] === `${SERVE_CONTAINER_PORT}/tcp`) {
      const item = findContainer(args[1]);
      if (item?.running && item.port) return ok(`127.0.0.1:${item.port}\n`);
      return { code: 1, stdout: "", stderr: "No such container" };
    }
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1);
      if (ref === DEFAULT_RUNTIME_IMAGE) {
        return ok(
          JSON.stringify([
            {
              Id: "sha256:runtime",
              Config: {
                Labels: {
                  [RUNTIME_IMAGE_LABEL]: "serve",
                  [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT,
                },
                Env: [`NODE_VERSION=${process.versions.node}`],
              },
            },
          ]),
        );
      }
      const tag = [...images].find((img) => imageIdFor(img) === ref || img === ref);
      if (!tag) return { code: 1, stdout: "", stderr: "No such image" };
      return ok(
        JSON.stringify({
          id: imageIdFor(tag),
          labels: { "omega.deploy.prefix": prefix, "omega.deploy.name": deployName },
          tags: [tag],
        }),
      );
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return ok(
        [...images]
          .map((img) =>
            format === "{{.Tag}}"
              ? img.split(":")[1]
              : format === "{{.ID}}"
                ? imageIdFor(img)
                : img,
          )
          .join("\n"),
      );
    }
    if (args[0] === "build") {
      images.add(args[args.indexOf("--tag") + 1]);
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
      return ok(
        [...containers]
          .filter(([name, item]) => matchesFilters(name, item.labels, args))
          .map(([name]) => name)
          .join("\n"),
      );
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return ok(
        [...volumes]
          .filter(([name, item]) => matchesFilters(name, item.labels, args))
          .map(([name]) => name)
          .join("\n"),
      );
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const ref = args.at(-1);
      const item = args[0] === "container" ? findContainer(ref) : volumes.get(ref);
      if (!item) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${ref}` };
      const format = args[args.indexOf("--format") + 1] ?? "";
      if (format.includes(".Id") && "running" in item) {
        return ok(JSON.stringify({ id: item.id, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && !("running" in item)) {
        return ok(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return ok(JSON.stringify(item.labels));
      if (format.includes(".State.Status")) return ok(item.running ? "running\n" : "exited\n");
      return ok(format.includes("RestartCount") ? `${item.running} 0` : String(item.running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1);
      if (!volumes.has(name)) {
        seq += 1;
        volumes.set(name, { labels: parseLabelsFromDockerArgs(args), createdAt: `created-${seq}` });
      }
      return ok(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) {
      return ok(JSON.stringify(SBOM));
    }
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      const name = args[args.indexOf("--name") + 1];
      const publish = args[args.indexOf("--publish") + 1] ?? "";
      const port = Number(publish.split(":")[1]);
      seq += 1;
      const id = String(seq).padStart(64, "0");
      const parsedEnv = buildContainerEnvFromDockerRunArgs(args, callOptions.env ?? {});
      const item = {
        name,
        id,
        labels: parseLabelsFromDockerArgs(args),
        port,
        running: false,
        containerEnv: parsedEnv.containerEnv,
      };
      containers.set(name, item);
      lastContainerRun = {
        args: [...args],
        ...parsedEnv,
      };
      if (args[0] === "run") {
        await startContainerProcess(item);
      }
      return ok(`${id}\n`);
    }
    if (args[0] === "start") {
      const item = findContainer(args.at(-1));
      if (!item) return { code: 1, stdout: "", stderr: "No such container" };
      await startContainerProcess(item);
      return OK;
    }
    if (args[0] === "stop" || args[0] === "kill") {
      const item = findContainer(args.at(-1));
      if (item) await stopContainerProcess(item);
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        if (ref.startsWith("-")) continue;
        const item = findContainer(ref);
        if (item) {
          await stopContainerProcess(item);
          containers.delete(item.name);
        }
      }
      return OK;
    }
    if (args[0] === "image" && (args[1] === "rm" || args[1] === "prune")) return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };

  return {
    docker,
    dockerCalls,
    getLastContainerRun: () => lastContainerRun,
    async closeAll() {
      for (const item of containers.values()) {
        await stopContainerProcess(item);
      }
    },
  };
}

export async function verifyStarter(starter, options = {}) {
  const modules = await loadOmegaModules();
  const { parseDeployArgs, localDockerOptions, deployLocalDocker } = modules;
  const absDir = resolveStarterDir(starter);
  const primarySecret = starter.requiredSecrets[0] ?? "OPENAI_API_KEY";
  const baseUrlEnv = starter.baseUrlEnv ?? "OPENAI_BASE_URL";
  const modelEnv = starter.modelEnv ?? "OPENAI_MODEL";
  const model = options.model ?? starter.defaultModel ?? "gpt-4o-mini";
  const isAnthropic = starter.providerProtocol === "anthropic";
  const secretValue = options.secretValue ?? `omega-starter-harness-secret-${starter.id}`;
  const decoyHostSecret = `omega-undeclared-host-secret-${starter.id}`;
  const provider = await startMockOpenAiProvider();
  const scratchDir = mkdtempSync(path.join(tmpdir(), `omega-starter-harness-${starter.id}-`));
  const workDir = path.join(scratchDir, "project");
  cpSync(absDir, workDir, { recursive: true });
  const { pathPrefix } = prepareStarterRuntime(starter, absDir, scratchDir);

  const deployName = `starter-${starter.id}`.replace(/[^a-z0-9-]/gu, "-").slice(0, 40);
  const prefix = "omharness";
  const containerHarness = createLocalDockerContainerHarness({
    modules,
    workDir,
    scratchDir,
    deployName,
    prefix,
    runtimePathPrefix: pathPrefix,
    secretValuesToGuard: [secretValue, decoyHostSecret],
  });

  try {
    // 1. Parse real `omega deploy --local-docker` CLI flags with `--secret` and `--env`.
    const hostEnv = {
      ...process.env,
      [primarySecret]: secretValue,
      UNDECLARED_HOST_SECRET: decoyHostSecret,
    };
    const deployArgs = [
      "--local-docker",
      "--unmanaged",
      "--timeout",
      "30",
      "--project",
      workDir,
      "--name",
      deployName,
      "--prefix",
      prefix,
      ...starter.requiredSecrets.flatMap((name) => ["--secret", name]),
      "--env",
      `${baseUrlEnv}=${isAnthropic ? provider.anthropicBaseUrl : provider.baseUrl}`,
      "--env",
      `${modelEnv}=${model}`,
      "--json",
    ];
    const parsedDeploy = parseDeployArgs(deployArgs, REPO_ROOT, hostEnv);
    const secretsAccepted = starter.requiredSecrets.every((name) =>
      parsedDeploy.secrets.includes(name),
    );
    if (!secretsAccepted) {
      throw new Error(`parseDeployArgs did not record required secrets for ${starter.id}`);
    }

    // 2. Resolve ONLY the `--secret` names from hostEnv (matching `deploy-command.ts` secretValues)
    //    and invoke real `localDockerOptions` + `deployLocalDocker`.
    const resolvedSecrets = {};
    for (const secretName of parsedDeploy.secrets) {
      if (!Object.hasOwn(hostEnv, secretName) || typeof hostEnv[secretName] !== "string") {
        throw new Error(`Required secret ${secretName} missing from host environment.`);
      }
      resolvedSecrets[secretName] = hostEnv[secretName];
    }

    const deployOptions = localDockerOptions(parsedDeploy, {
      projectPath: workDir,
      name: deployName,
      secrets: resolvedSecrets,
    });

    const deployed = await deployLocalDocker({
      ...deployOptions,
      docker: containerHarness.docker,
    });

    // 3. Verify the real deploy secret-forwarding seam (no secret values in argv,
    //    only declared secrets forwarded, no undeclared host secrets leaked,
    //    no secret values persisted in local deployment record).
    const containerRun = containerHarness.getLastContainerRun();
    if (!containerRun) {
      throw new Error(`${starter.id}: deployLocalDocker never started a container.`);
    }
    const secretForwardedByNameOnly = starter.requiredSecrets.every(
      (name) =>
        containerRun.argvNameOnlyForwarded.includes(name) &&
        !containerRun.argvAssignedNames.includes(name) &&
        Object.hasOwn(containerRun.containerEnv, name),
    );
    const manifest = JSON.parse(readFileSync(path.join(workDir, "omega.studio.json"), "utf8"));
    const manifestDeclaredEnv = new Set(
      Array.isArray(manifest?.bridge?.env) ? manifest.bridge.env : [],
    );
    const declaredEnvHeader = containerRun.containerEnv.OMEGA_BRIDGE_DEPLOY_DECLARED_ENV ?? "";
    const declaredEnvList = declaredEnvHeader.split(",").filter(Boolean);
    const onlyManifestDeclaredEnvForwarded =
      declaredEnvList.length > 0 && declaredEnvList.every((name) => manifestDeclaredEnv.has(name));
    const undeclaredSecretWithheld =
      onlyManifestDeclaredEnvForwarded &&
      !Object.hasOwn(containerRun.containerEnv, "UNDECLARED_HOST_SECRET") &&
      !declaredEnvList.includes("UNDECLARED_HOST_SECRET");

    const recordFile = path.join(
      workDir,
      ".omega",
      "deploy",
      "local",
      deployName,
      "deployment.json",
    );
    const recordLeakFree =
      existsSync(recordFile) && !readFileSync(recordFile, "utf8").includes(secretValue);

    if (!secretForwardedByNameOnly) {
      throw new Error(
        `${starter.id}: expected deployLocalDocker to forward ${starter.requiredSecrets.join(", ")} by name only.`,
      );
    }
    if (!undeclaredSecretWithheld) {
      throw new Error(`${starter.id}: undeclared host secret leaked into container env.`);
    }
    if (!recordLeakFree) {
      throw new Error(`${starter.id}: secret value appeared in local deployment record.`);
    }

    const serverToken = readFileSync(deployed.tokenFile, "utf8").trim();
    const authHeaders = {
      authorization: `Bearer ${serverToken}`,
      "content-type": "application/json",
    };

    // 4. Verify live `/health` and `/studio/v1/entries` on the deployed URL.
    const healthRes = await fetch(`${deployed.url}/health`);
    if (healthRes.status !== 200) {
      throw new Error(`${starter.id}: /health returned HTTP ${healthRes.status}`);
    }
    const entriesRes = await fetch(`${deployed.url}/studio/v1/entries`, { headers: authHeaders });
    if (entriesRes.status !== 200) {
      throw new Error(`${starter.id}: /studio/v1/entries returned HTTP ${entriesRes.status}`);
    }
    const entriesBody = await entriesRes.json();
    const entries = Array.isArray(entriesBody?.entries) ? entriesBody.entries : [];
    const agentEntry = entries.find((e) => e.id === "agent");
    if (!agentEntry || agentEntry.status !== "ready") {
      throw new Error(`${starter.id}: agent entry not ready (${JSON.stringify(entries)})`);
    }

    // 5. Stateless POST /studio/v1/runs exercising the real framework against mock provider.
    const runRes = await fetch(`${deployed.url}/studio/v1/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        entry: "agent",
        input: { messages: [{ role: "user", content: "Reply with OK." }] },
      }),
    });
    const runBody = await runRes.json();
    const modelCalls = extractModelCalls(runBody);
    const providerAuthMatched =
      provider.calls.length >= 1 &&
      (provider.calls[0].authorization === `Bearer ${secretValue}` ||
        provider.calls[0].xApiKey === secretValue);
    const runtimeMatched = runBody?.output?.runtime === starter.expectedRuntime;

    // 6. Multi-turn thread replay on /studio/v1/threads/{id}/runs
    const threadRes = await fetch(`${deployed.url}/studio/v1/threads`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    const threadBody = await threadRes.json();
    const turn1Res = await fetch(`${deployed.url}/studio/v1/threads/${threadBody.id}/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ entry: "agent", input: { message: "Remember alpha." } }),
    });
    const turn1Body = await turn1Res.json();
    const turn2Res = await fetch(`${deployed.url}/studio/v1/threads/${threadBody.id}/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ entry: "agent", input: { message: "Repeat keyword." } }),
    });
    const turn2Body = await turn2Res.json();
    const lastProviderCall = provider.calls[provider.calls.length - 1];
    const replayPreserved =
      turn1Res.status === 200 &&
      turn1Body.status === "succeeded" &&
      turn2Res.status === 200 &&
      turn2Body.status === "succeeded" &&
      Array.isArray(lastProviderCall?.messages) &&
      lastProviderCall.messages.some((m) => String(m.content ?? "").includes("Remember alpha."));

    const passed =
      runRes.status === 200 &&
      runBody.status === "succeeded" &&
      modelCalls >= 1 &&
      providerAuthMatched &&
      runtimeMatched &&
      secretForwardedByNameOnly &&
      undeclaredSecretWithheld &&
      recordLeakFree &&
      replayPreserved;

    return {
      id: starter.id,
      frameworkId: starter.frameworkId,
      name: starter.name,
      starterDir: starter.starterDir,
      projectName: deployed.name,
      secretsAccepted,
      secretForwardedByNameOnly,
      undeclaredSecretWithheld,
      recordLeakFree,
      declaredEnvNames: declaredEnvList,
      runtime: runBody?.output?.runtime ?? null,
      runtimeMatched,
      healthStatus: healthRes.status,
      entryReady: true,
      runStatus: runBody.status,
      modelCalls,
      providerCalls: provider.calls.length,
      providerAuthMatched,
      replayPreserved,
      outputText: runBody?.output?.text ?? "",
      passed,
    };
  } finally {
    await containerHarness.closeAll();
    await provider.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Verify fail-closed behavior through BOTH real deploy seams when OPENAI_API_KEY is omitted:
 *  1. `omega deploy --local-docker --secret OPENAI_API_KEY` via `deployCommand` refuses with
 *     non-zero exit when OPENAI_API_KEY is not present in the shell environment.
 *  2. `deployLocalDocker` without `--secret OPENAI_API_KEY` (even when OPENAI_API_KEY is set
 *     in the host process environment) does NOT forward OPENAI_API_KEY into the container, so
 *     `/studio/v1/runs` fails closed with 0 provider calls.
 */
export async function verifyStarterMissingSecret(starter, options = {}) {
  const modules = await loadOmegaModules();
  const { parseDeployArgs, localDockerOptions, deployLocalDocker, deployCommand } = modules;
  const absDir = resolveStarterDir(starter);
  const primarySecret = starter.requiredSecrets[0] ?? "OPENAI_API_KEY";
  const baseUrlEnv = starter.baseUrlEnv ?? "OPENAI_BASE_URL";
  const modelEnv = starter.modelEnv ?? "OPENAI_MODEL";
  const model = options.model ?? starter.defaultModel ?? "gpt-4o-mini";
  const isAnthropic = starter.providerProtocol === "anthropic";
  const provider = await startMockOpenAiProvider();
  const scratchDir = mkdtempSync(path.join(tmpdir(), `omega-starter-nosecret-${starter.id}-`));
  const workDir = path.join(scratchDir, "project");
  cpSync(absDir, workDir, { recursive: true });
  const { pathPrefix } = prepareStarterRuntime(starter, absDir, scratchDir);

  const deployName = `nosecret-${starter.id}`.replace(/[^a-z0-9-]/gu, "-").slice(0, 40);
  const prefix = "omnosecret";
  const ambientSecret = `omega-ambient-host-secret-${starter.id}`;
  const containerHarness = createLocalDockerContainerHarness({
    modules,
    workDir,
    scratchDir,
    deployName,
    prefix,
    runtimePathPrefix: pathPrefix,
    secretValuesToGuard: [ambientSecret],
  });

  try {
    // Seam 1: Real `deployCommand` refuses when `--secret <primarySecret>` is requested but unset.
    const cleanEnv = { ...process.env };
    delete cleanEnv[primarySecret];
    const cliStdout = [];
    const cliStderr = [];
    const providerUrl = isAnthropic ? provider.anthropicBaseUrl : provider.baseUrl;
    const cliExitCode = await deployCommand(
      [
        "--local-docker",
        "--unmanaged",
        "--timeout",
        "30",
        "--project",
        workDir,
        "--name",
        deployName,
        "--prefix",
        prefix,
        "--secret",
        primarySecret,
        "--env",
        `${baseUrlEnv}=${providerUrl}`,
        "--env",
        `${modelEnv}=${model}`,
        "--json",
      ],
      {
        env: cleanEnv,
        print: (line) => cliStdout.push(line),
        printError: (line) => cliStderr.push(line),
        dockerMissing: () => false,
      },
    );
    const cliErrorText = [...cliStdout, ...cliStderr].join("\n");
    const cliRefusedMissingSecret = cliExitCode !== 0 && cliErrorText.includes(primarySecret);

    // Seam 2: Real `deployLocalDocker` WITHOUT `--secret <primarySecret>` even while an ambient
    //         secret exists in the host environment -> container must NOT receive it.
    const hostEnvWithAmbientKey = { ...process.env, [primarySecret]: ambientSecret };
    const deployArgsWithoutSecret = [
      "--local-docker",
      "--unmanaged",
      "--timeout",
      "30",
      "--project",
      workDir,
      "--name",
      deployName,
      "--prefix",
      prefix,
      "--env",
      `${baseUrlEnv}=${providerUrl}`,
      "--env",
      `${modelEnv}=${model}`,
      "--json",
    ];
    const parsedDeploy = parseDeployArgs(deployArgsWithoutSecret, REPO_ROOT, hostEnvWithAmbientKey);
    const deployOptions = localDockerOptions(parsedDeploy, {
      projectPath: workDir,
      name: deployName,
      secrets: {},
    });
    const deployed = await deployLocalDocker({
      ...deployOptions,
      docker: containerHarness.docker,
    });

    const containerRun = containerHarness.getLastContainerRun();
    const secretAbsentFromContainer =
      Boolean(containerRun) && !Object.hasOwn(containerRun.containerEnv, primarySecret);

    const serverToken = readFileSync(deployed.tokenFile, "utf8").trim();
    const res = await fetch(`${deployed.url}/studio/v1/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${serverToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        entry: "agent",
        input: { messages: [{ role: "user", content: "Reply with OK." }] },
      }),
    });
    const body = await res.json().catch(() => ({}));
    const runFailedClosed =
      (res.status >= 400 || body.status === "failed") && provider.calls.length === 0;

    return {
      id: starter.id,
      cliExitCode,
      cliRefusedMissingSecret,
      secretAbsentFromContainer,
      httpStatus: res.status,
      runStatus: body.status ?? null,
      providerCalls: provider.calls.length,
      failedClosed: cliRefusedMissingSecret && secretAbsentFromContainer && runFailedClosed,
    };
  } finally {
    await containerHarness.closeAll();
    await provider.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function runStarterHarnessCli(
  argv = process.argv.slice(2),
  io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) },
) {
  const json = argv.includes("--json");
  const filterIdx = argv.indexOf("--starter");
  const selected =
    filterIdx !== -1 && argv[filterIdx + 1]
      ? argv[filterIdx + 1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  const targets = STARTER_REGISTRY.filter(
    (s) => !selected || selected.includes(s.id) || selected.includes(s.frameworkId),
  );
  if (targets.length === 0) {
    io.stderr("starter-harness: no matching starters selected.\n");
    return 2;
  }
  const results = [];
  for (const starter of targets) {
    results.push(await verifyStarter(starter));
  }
  if (json) {
    io.stdout(`${JSON.stringify({ schemaVersion: 1, starters: results }, null, 2)}\n`);
  } else {
    for (const row of results) {
      io.stdout(
        `${row.id.padEnd(22)} | ${row.passed ? "PASS" : "FAIL"} | runtime=${row.runtime} | modelCalls=${row.modelCalls} | providerCalls=${row.providerCalls} | auth=${row.providerAuthMatched}\n`,
      );
    }
  }
  return results.every((r) => r.passed) ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runStarterHarnessCli().then((code) => {
    process.exitCode = code;
  });
}
