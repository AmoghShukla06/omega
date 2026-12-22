#!/usr/bin/env node
// Per-starter release gate for packed Omega releases under `omega deploy --local-docker`.
//
// Installs the packed CLI bundle via release-server/install.sh (or uses a supplied binary),
// provisions each documented starter (`studio-tab1`, `init-ts`, `langgraph-python`), deploys
// revision 1, verifies `/health` (200 OK), sends the starter's first documented HTTP run
// request (`POST /studio/v1/runs`), deploys revision 2, verifies post-cutover `/health` and
// documented HTTP run request on revision 2, and always tears down Docker resources afterward.
//
// A starter fails the release gate if its first documented request OR second-revision deploy
// (or post-cutover health/request) fails, even when `/health` returns 200 OK.
//
//   node scripts/release/starter-release-gate.mjs --release <build-release out> --bundle packages/cli/dist-bundle [--work <dir>] [--registry <url>] [--starters a,b] [--base-image <ref>] [--json]

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { npmCommand, run as defaultRun, runChecked as defaultRunChecked } from "./lib/npm.mjs";
import { releaseServer as defaultReleaseServer } from "./installer-update-proof.mjs";

/** Source template for the Studio guide Tab 1 `order-support` starter. */
export function tab1AgentSource({ offlineStub = true } = {}) {
  const modelLine = offlineStub ? '  model: "echo",' : '  model: "openai:gpt-4o-mini",';
  const providerLine = offlineStub
    ? "    providers: [new EchoModelProvider()]"
    : '    providers: [createProviderFromModel("openai:gpt-4o-mini")]';
  const imports = offlineStub
    ? 'import { agent, createOmega, EchoModelProvider, tool } from "@future-agi/omega-core";'
    : 'import { agent, createOmega, createProviderFromModel, tool } from "@future-agi/omega-core";';
  return `${imports}

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's current shipping status by order ID.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({
    orderId,
    status: "shipped",
    eta: "Thursday"
  })
});

export const supportAgent = agent({
  id: "support",
  name: "Order Support",
  instructions: "Help customers track orders. Call lookup_order before answering.",
${modelLine}
  tools: [lookupOrder]
});

// Exporting \`app\` as a factory lets Studio inject interactive tool-approval hooks.
export const app = (studio: Record<string, unknown>) =>
  createOmega({
    ...studio,
    agents: [supportAgent],
${providerLine}
  });
`;
}

/** Studio manifest for the Tab 1 `order-support` starter. */
export const TAB1_STUDIO_MANIFEST = Object.freeze({
  name: "order-support",
  entries: [
    {
      id: "support",
      kind: "agent",
      module: "./agent.ts",
      export: "supportAgent",
      label: "Order Support",
    },
  ],
});

/** Error annotated with the failing starter identifier and release-gate phase. */
export class StarterGateError extends Error {
  constructor(starterId, phase, message) {
    super(`[${starterId}] (${phase}) ${message}`);
    this.name = "StarterGateError";
    this.starterId = starterId;
    this.phase = phase;
  }
}

function serializedContains(value, needle) {
  if (typeof value === "string") return value.includes(needle);
  if (value === undefined || value === null) return false;
  return JSON.stringify(value).includes(needle);
}

/**
 * Documented Omega starters covered by the per-starter release gate.
 * Each entry defines clean setup + revision-1/2 documented HTTP requests and output validators.
 */
export const STARTER_RELEASE_SPECS = Object.freeze([
  {
    id: "studio-tab1",
    label: "Studio Tab 1 (order-support)",
    async prepare({ projectDir, npmCacheDir, registry, env, runChecked }) {
      await runChecked(npmCommand(), ["init", "-y"], { cwd: projectDir, env });
      const installArgs = ["install", "@future-agi/omega-core"];
      if (registry) installArgs.push("--registry", registry);
      await runChecked(npmCommand(), installArgs, {
        cwd: projectDir,
        env: { ...env, NPM_CONFIG_CACHE: npmCacheDir },
      });
      await writeFile(
        path.join(projectDir, "agent.ts"),
        tab1AgentSource({ offlineStub: true }),
        "utf8",
      );
      await writeFile(
        path.join(projectDir, "omega.studio.json"),
        `${JSON.stringify(TAB1_STUDIO_MANIFEST, null, 2)}\n`,
        "utf8",
      );
    },
    firstRequest: Object.freeze({ entry: "support", input: "Where is order 123?" }),
    isExpectedFirstOutput: (output) => serializedContains(output, "Echo: Where is order 123?"),
    secondRequest: Object.freeze({ entry: "support", input: "Where is order 123 on revision 2?" }),
    isExpectedSecondOutput: (output) =>
      serializedContains(output, "Echo: Where is order 123 on revision 2?"),
  },
  {
    id: "init-ts",
    label: "Omega CLI default starter (omega init)",
    async prepare({ omegaBin, projectDir, env, runChecked }) {
      await runChecked(omegaBin, ["init", ".", "--model", "echo", "--sandbox", "none", "--json"], {
        cwd: projectDir,
        env,
      });
    },
    // Documented direct request targets the agent entry ("agent") rather than the approval-gated workflow.
    firstRequest: Object.freeze({ entry: "agent", input: "Hello" }),
    isExpectedFirstOutput: (output) => serializedContains(output, "Echo: Hello"),
    secondRequest: Object.freeze({ entry: "agent", input: "Hello revision 2" }),
    isExpectedSecondOutput: (output) => serializedContains(output, "Echo: Hello revision 2"),
  },
  {
    id: "langgraph-python",
    label: "LangGraph Python starter (omega init --template langgraph-python)",
    async prepare({ omegaBin, projectDir, env, runChecked }) {
      await runChecked(omegaBin, ["init", ".", "--template", "langgraph-python", "--json"], {
        cwd: projectDir,
        env,
      });
    },
    firstRequest: Object.freeze({ entry: "agent", input: { changeme: "hello" } }),
    isExpectedFirstOutput: (output) =>
      output !== null &&
      typeof output === "object" &&
      output.changeme === "output from call_model for: hello",
    secondRequest: Object.freeze({ entry: "agent", input: { changeme: "hello rev 2" } }),
    isExpectedSecondOutput: (output) =>
      output !== null &&
      typeof output === "object" &&
      output.changeme === "output from call_model for: hello rev 2",
  },
]);

/** Parse `omega deploy --local-docker --json` stdout into normalized endpoint and revision metadata. */
export function parseDeployOutput(stdout) {
  const rawOut = String(stdout ?? "").trim();
  const jsonStart = rawOut.indexOf("{");
  if (jsonStart < 0) {
    throw new Error(`omega deploy --local-docker did not emit JSON: ${rawOut.slice(0, 400)}`);
  }
  const parsed = JSON.parse(rawOut.slice(jsonStart));
  const baseUrl =
    parsed.url ??
    parsed.endpoint ??
    parsed.baseUrl ??
    parsed.deployment?.url ??
    parsed.deployment?.endpoint ??
    parsed.localDocker?.url;
  const tokenFile =
    parsed.tokenFile ?? parsed.deployment?.tokenFile ?? parsed.localDocker?.tokenFile;
  const containerName =
    parsed.containerName ??
    parsed.containerId ??
    parsed.container ??
    parsed.deployment?.containerName ??
    parsed.deployment?.containerId ??
    parsed.localDocker?.containerName ??
    parsed.localDocker?.containerId ??
    parsed.deploymentId;
  return {
    raw: parsed,
    baseUrl,
    tokenFile,
    containerName,
    revision: parsed.revision,
    previousRevision: parsed.previousRevision,
  };
}

/** Poll `/health` until HTTP 200 OK with expected readiness and optional revision alignment. */
export async function waitForHealth(
  baseUrl,
  {
    fetchImpl = fetch,
    timeoutMs = 45_000,
    intervalMs = 1_000,
    expectedRevision,
    starterId = "starter",
    phase = "health",
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const target = `${baseUrl.replace(/\/$/, "")}/health`;
  let lastErr = "no response";
  while (true) {
    try {
      const res = await fetchImpl(target);
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (!body || typeof body !== "object") {
          lastErr = "HTTP 200 with invalid JSON /health body";
        } else if (body.status !== "ok") {
          lastErr = `/health status=${JSON.stringify(body.status)} (expected "ok")`;
        } else if (body.worker !== undefined && body.worker !== "ready") {
          lastErr = `/health worker=${JSON.stringify(body.worker)} (expected "ready")`;
        } else if (
          expectedRevision !== undefined &&
          body.deployment?.revision !== undefined &&
          body.deployment.revision !== expectedRevision
        ) {
          lastErr = `/health returned 200 OK for stale revision ${body.deployment.revision} (expected ${expectedRevision})`;
        } else {
          return body;
        }
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) {
      throw new StarterGateError(starterId, phase, `Health check failed at ${target}: ${lastErr}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Send one documented `POST /studio/v1/runs` request and fail unless HTTP succeeds,
 * run `status === "succeeded"`, and `validateOutput(body.output)` holds.
 */
export async function verifyDocumentedRun({
  starterId,
  phase,
  baseUrl,
  tokenFile,
  requestBody,
  validateOutput,
  fetchImpl = fetch,
  readFileImpl = readFile,
}) {
  if (!tokenFile || typeof tokenFile !== "string") {
    throw new StarterGateError(
      starterId,
      phase,
      "Deployment omitted tokenFile; cannot authenticate documented run request even though /health returned 200 OK.",
    );
  }
  const token = (await readFileImpl(tokenFile, "utf8")).trim();
  if (!token) {
    throw new StarterGateError(
      starterId,
      phase,
      `Deployment tokenFile ${tokenFile} is empty even though /health returned 200 OK.`,
    );
  }
  const runsUrl = `${baseUrl.replace(/\/$/, "")}/studio/v1/runs`;
  const res = await fetchImpl(runsUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(requestBody),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new StarterGateError(
      starterId,
      phase,
      `Documented request failed with HTTP ${res.status} at ${runsUrl} even though /health returned 200 OK: ${text.slice(0, 500)}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new StarterGateError(
      starterId,
      phase,
      `Documented request returned non-JSON body at ${runsUrl} even though /health returned 200 OK.`,
    );
  }
  if (parsed.status !== "succeeded") {
    throw new StarterGateError(
      starterId,
      phase,
      `Documented request returned run status=${JSON.stringify(parsed.status)} (expected "succeeded") even though /health returned 200 OK: ${text.slice(0, 500)}`,
    );
  }
  if (!validateOutput(parsed.output)) {
    throw new StarterGateError(
      starterId,
      phase,
      `Documented request returned unexpected output even though /health returned 200 OK: ${JSON.stringify(parsed.output).slice(0, 500)}`,
    );
  }
  return parsed;
}

async function deployStarterRevision({
  starterId,
  phase,
  omegaBin,
  projectDir,
  deployName,
  minRevision,
  previousRevision,
  extraArgs = [],
  baseImage,
  env,
  runImpl,
}) {
  const args = [
    "deploy",
    "--local-docker",
    "--name",
    deployName,
    ...(baseImage ? ["--base-image", baseImage] : []),
    ...extraArgs,
    "--json",
  ];
  const res = await runImpl(omegaBin, args, { cwd: projectDir, env, timeoutMs: 600_000 });
  if (res.code !== 0) {
    throw new StarterGateError(
      starterId,
      phase,
      `omega deploy --local-docker exited ${res.code}:\n${res.stdout}\n${res.stderr}`.slice(
        0,
        2_000,
      ),
    );
  }
  let deployed;
  try {
    deployed = parseDeployOutput(res.stdout);
  } catch (err) {
    throw new StarterGateError(starterId, phase, err instanceof Error ? err.message : String(err));
  }
  if (!deployed.baseUrl) {
    throw new StarterGateError(starterId, phase, `omega deploy returned no URL: ${res.stdout}`);
  }
  if (
    typeof deployed.revision !== "number" ||
    !Number.isInteger(deployed.revision) ||
    deployed.revision < minRevision ||
    (previousRevision !== undefined && deployed.revision <= previousRevision)
  ) {
    throw new StarterGateError(
      starterId,
      phase,
      `Expected deployed revision >= ${minRevision}${previousRevision === undefined ? "" : ` (and > ${previousRevision})`}, got ${JSON.stringify(deployed.revision)}`,
    );
  }
  return deployed;
}

/** Tear down local Docker deployment and sweep any lingering starter-scoped Docker artifacts. */
export async function cleanupStarterDocker({
  omegaBin,
  projectDir,
  deployName,
  containerName,
  workDir,
  env,
  runImpl = defaultRun,
}) {
  await runImpl(omegaBin, ["deploy", "teardown", "--local-docker", "--name", deployName, "--yes"], {
    cwd: projectDir,
    env,
  }).catch(() => {});

  if (containerName) {
    await runImpl("docker", ["rm", "-f", containerName], { cwd: workDir, env }).catch(() => {});
  }
  const containerFilter = `name=omega-deploy-${deployName}`;
  const ps = await runImpl("docker", ["ps", "-aq", "--filter", containerFilter], {
    cwd: workDir,
    env,
  }).catch(() => ({ stdout: "" }));
  for (const cid of (ps.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)) {
    await runImpl("docker", ["rm", "-f", cid], { cwd: workDir, env }).catch(() => {});
  }
  const vols = await runImpl("docker", ["volume", "ls", "-q", "--filter", containerFilter], {
    cwd: workDir,
    env,
  }).catch(() => ({ stdout: "" }));
  for (const vol of (vols.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)) {
    await runImpl("docker", ["volume", "rm", "-f", vol], { cwd: workDir, env }).catch(() => {});
  }
  const nets = await runImpl("docker", ["network", "ls", "-q", "--filter", containerFilter], {
    cwd: workDir,
    env,
  }).catch(() => ({ stdout: "" }));
  for (const net of (nets.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)) {
    await runImpl("docker", ["network", "rm", net], { cwd: workDir, env }).catch(() => {});
  }
  const imgs = await runImpl(
    "docker",
    ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=*${deployName}*`],
    { cwd: workDir, env },
  ).catch(() => ({ stdout: "" }));
  for (const img of (imgs.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)) {
    await runImpl("docker", ["rmi", "-f", img], { cwd: workDir, env }).catch(() => {});
  }
}

/** Verify one starter across revision 1 deploy, /health, documented request, revision 2 deploy, /health, and rev 2 request. */
export async function verifyStarterRelease(spec, ctx) {
  const {
    omegaBin,
    workDir,
    npmCacheDir,
    registry,
    baseImage,
    env,
    runImpl = defaultRun,
    runCheckedImpl = defaultRunChecked,
    fetchImpl = fetch,
    readFileImpl = readFile,
    healthTimeoutMs = 45_000,
    healthIntervalMs = 1_000,
  } = ctx;

  const projectDir = path.join(workDir, "starters", spec.id);
  await mkdir(projectDir, { recursive: true });
  const suffix = randomUUID().slice(0, 8);
  const deployName = `${spec.id}-gate-${suffix}`;
  let activeContainer;

  try {
    try {
      await spec.prepare({
        omegaBin,
        projectDir,
        npmCacheDir,
        registry,
        env,
        runChecked: runCheckedImpl,
      });
    } catch (err) {
      throw new StarterGateError(
        spec.id,
        "setup",
        err instanceof Error ? err.message : String(err),
      );
    }

    const r1 = await deployStarterRevision({
      starterId: spec.id,
      phase: "deploy-r1",
      omegaBin,
      projectDir,
      deployName,
      minRevision: 1,
      baseImage,
      env,
      runImpl,
    });
    activeContainer = r1.containerName;

    const health1 = await waitForHealth(r1.baseUrl, {
      fetchImpl,
      timeoutMs: healthTimeoutMs,
      intervalMs: healthIntervalMs,
      expectedRevision: r1.revision,
      starterId: spec.id,
      phase: "health-r1",
    });

    const run1 = await verifyDocumentedRun({
      starterId: spec.id,
      phase: "first-request",
      baseUrl: r1.baseUrl,
      tokenFile: r1.tokenFile,
      requestBody: spec.firstRequest,
      validateOutput: spec.isExpectedFirstOutput,
      fetchImpl,
      readFileImpl,
    });

    const r2 = await deployStarterRevision({
      starterId: spec.id,
      phase: "deploy-r2",
      omegaBin,
      projectDir,
      deployName,
      minRevision: 2,
      previousRevision: r1.revision,
      extraArgs: ["--env", "OMEGA_STARTER_REV=2"],
      baseImage,
      env,
      runImpl,
    });
    activeContainer = r2.containerName ?? activeContainer;

    const health2 = await waitForHealth(r2.baseUrl, {
      fetchImpl,
      timeoutMs: healthTimeoutMs,
      intervalMs: healthIntervalMs,
      expectedRevision: r2.revision,
      starterId: spec.id,
      phase: "health-r2",
    });

    const run2 = await verifyDocumentedRun({
      starterId: spec.id,
      phase: "second-request",
      baseUrl: r2.baseUrl,
      tokenFile: r2.tokenFile,
      requestBody: spec.secondRequest,
      validateOutput: spec.isExpectedSecondOutput,
      fetchImpl,
      readFileImpl,
    });

    return {
      id: spec.id,
      label: spec.label,
      ok: true,
      deployName,
      revision1: {
        revision: r1.revision,
        baseUrl: r1.baseUrl,
        health: health1,
        runId: run1.id,
        status: run1.status,
        output: run1.output,
      },
      revision2: {
        revision: r2.revision,
        baseUrl: r2.baseUrl,
        health: health2,
        runId: run2.id,
        status: run2.status,
        output: run2.output,
      },
    };
  } finally {
    await cleanupStarterDocker({
      omegaBin,
      projectDir,
      deployName,
      containerName: activeContainer,
      workDir,
      env,
      runImpl,
    });
  }
}

async function installReleaseCli({
  releaseDir,
  bundle,
  workDir,
  home,
  env,
  runImpl,
  runCheckedImpl,
  releaseServerImpl,
}) {
  const packedDir = path.join(workDir, "packed");
  await mkdir(packedDir, { recursive: true });
  const installer = path.join(releaseDir, "release-server", "install.sh");
  const { version } = JSON.parse(await readFile(path.join(bundle, "package.json"), "utf8"));
  const server = await releaseServerImpl();
  try {
    const packed = await runCheckedImpl(
      npmCommand(),
      ["pack", "--json", "--ignore-scripts", "--pack-destination", packedDir],
      { cwd: bundle, env: { ...env, NPM_CONFIG_CACHE: path.join(workDir, "npm-cache") } },
    );
    const bytes = await readFile(path.join(packedDir, JSON.parse(packed.stdout)[0].filename));
    server.offer({ version, sha256: createHash("sha256").update(bytes).digest("hex"), bytes });
    const install = await runImpl("sh", [installer], {
      cwd: workDir,
      env: { ...env, OMEGA_RELEASE_BASE_URL: server.url },
    });
    if (install.code !== 0) {
      throw new Error(
        `install.sh failed (rc=${install.code}):\n${install.stdout}\n${install.stderr}`,
      );
    }
    const omegaBin = path.join(home, ".local", "bin", "omega");
    const ver = await runCheckedImpl(omegaBin, ["--version"], { cwd: workDir, env });
    return { omegaBin, cliVersion: ver.stdout.trim() };
  } finally {
    server.server?.close();
  }
}

/**
 * Run the per-starter release gate across all selected starters and fail if any starter fails
 * its setup, rev-1 deploy/health/documented-request, or rev-2 deploy/health/documented-request.
 */
export async function runStarterReleaseGate({
  releaseDir,
  bundle,
  work,
  registry,
  baseImage,
  starterIds,
  omegaBin: providedOmegaBin,
  specs = STARTER_RELEASE_SPECS,
  runImpl = defaultRun,
  runCheckedImpl = defaultRunChecked,
  releaseServerImpl = defaultReleaseServer,
  fetchImpl = fetch,
  readFileImpl = readFile,
  healthTimeoutMs = 45_000,
  healthIntervalMs = 1_000,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  const selected = starterIds?.length
    ? specs.filter((spec) => starterIds.includes(spec.id))
    : [...specs];
  if (selected.length === 0) {
    throw new Error(`No matching starters selected (${JSON.stringify(starterIds)}).`);
  }

  const workDir =
    work ?? path.join(os.tmpdir(), `omega-starter-release-gate-${randomUUID().slice(0, 8)}`);
  const home = path.join(workDir, "home");
  const tmpDir = path.join(workDir, "tmp");
  const npmCacheDir = path.join(workDir, "npm-cache");
  await mkdir(home, { recursive: true });
  await mkdir(tmpDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tmpDir,
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    OMEGA_NO_UPDATE_CHECK: "1",
  };

  try {
    const installed = providedOmegaBin
      ? { omegaBin: providedOmegaBin, cliVersion: "injected" }
      : await installReleaseCli({
          releaseDir,
          bundle,
          workDir,
          home,
          env,
          runImpl,
          runCheckedImpl,
          releaseServerImpl,
        });
    log(`ok   starter release gate using omega ${installed.cliVersion}`);

    const results = [];
    const failures = [];
    for (const spec of selected) {
      try {
        const result = await verifyStarterRelease(spec, {
          omegaBin: installed.omegaBin,
          workDir,
          npmCacheDir,
          registry,
          baseImage,
          env,
          runImpl,
          runCheckedImpl,
          fetchImpl,
          readFileImpl,
          healthTimeoutMs,
          healthIntervalMs,
        });
        results.push(result);
        log(
          `ok   starter ${spec.id}: rev1=${result.revision1.status} -> rev2=${result.revision2.revision} (${result.revision2.status})`,
        );
      } catch (err) {
        const phase = err instanceof StarterGateError ? err.phase : "unknown";
        const message = err instanceof Error ? err.message : String(err);
        results.push({ id: spec.id, label: spec.label, ok: false, phase, error: message });
        failures.push(message);
        log(`FAIL starter ${spec.id}: ${message}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `Starter release gate failed for ${failures.length}/${selected.length} starter(s):\n- ${failures.join("\n- ")}`,
      );
    }

    return { cliVersion: installed.cliVersion, starters: results };
  } finally {
    if (!work) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      release: { type: "string" },
      bundle: { type: "string" },
      work: { type: "string" },
      registry: { type: "string" },
      "base-image": { type: "string" },
      starters: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (!values.release || !values.bundle) {
    process.stderr.write(
      "Usage: node scripts/release/starter-release-gate.mjs --release <dir> --bundle <dir> [--work <dir>] [--registry <url>] [--base-image <ref>] [--starters id1,id2] [--json]\n",
    );
    process.exit(2);
  }
  const starterIds = values.starters
    ? values.starters
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const summary = await runStarterReleaseGate({
    releaseDir: path.resolve(values.release),
    bundle: path.resolve(values.bundle),
    work: values.work ? path.resolve(values.work) : undefined,
    registry: values.registry,
    baseImage: values["base-image"],
    starterIds,
    log: values.json ? () => {} : undefined,
  });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }
}
