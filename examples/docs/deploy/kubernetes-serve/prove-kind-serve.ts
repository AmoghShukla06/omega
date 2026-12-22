#!/usr/bin/env node
/**
 * Live `kind` proof for serving a packaged agent (`support-bot` on the keyless `echo` model)
 * behind Kubernetes manifests in `examples/docs/deploy/kubernetes-serve/`.
 *
 *   node --import tsx examples/docs/deploy/kubernetes-serve/prove-kind-serve.ts
 *
 * Safety invariants (modeled on examples/multinode/deploy/k8s/prove-kind-failover.mjs):
 * 1. Never edits the caller's default kubeconfig (`--kubeconfig <scratch>`, `--context kind-<cluster>`).
 * 2. Only deletes the uniquely-named cluster, image tag, and scratch directory this run created.
 */
import { type ChildProcessByStdio, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../../..");
const SUPPORT_BOT_DIR = path.join(REPO_ROOT, "examples/docs/deploy/omega-deploy/support-bot");
const CLI_ENTRY = path.join(REPO_ROOT, "packages/cli/dist/index.js");
const NAMESPACE = "omega-serve";

interface CheckResult {
  id: string;
  text: string;
  ok: boolean;
  detail: string;
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface PodItem {
  metadata: { name: string; namespace: string; deletionTimestamp?: string };
  status?: {
    phase?: string;
    conditions?: Array<{ type: string; status: string }>;
  };
}

function runningContainers(): Map<string, string> {
  const out = execFileSync("docker", ["ps", "--no-trunc", "--format", "{{.ID}} {{.Names}}"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  return new Map(
    out
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id, ...name] = line.split(" ");
        return [id!, name.join(" ")];
      }),
  );
}

function namesContainer(argv: readonly string[], id: string, name: string): boolean {
  return argv.some(
    (word) => word === name || word === `/${name}` || (word.length >= 12 && id.startsWith(word)),
  );
}

function untouchedByThisRun(
  before: Map<string, string>,
  sent: readonly string[][],
): { ok: boolean; detail: string } {
  const after = runningContainers();
  const gone = [...before].filter(([id]) => !after.has(id));
  const named = gone.filter(([id, name]) => sent.some((argv) => namesContainer(argv, id, name)));
  const byOthers = gone.filter((entry) => !named.includes(entry));
  const list = (entries: Array<[string, string]>) =>
    entries.length === 0 ? "none" : entries.map(([, name]) => name).join(", ");
  return {
    ok: named.length === 0,
    detail:
      `${before.size} running before, ${after.size} after; ` +
      `gone and named by this run: ${list(named)}; ` +
      `stopped externally: ${list(byOthers)}`,
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function stopChild(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolveStop();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
}

async function waitForPortForward(
  kubeconfig: string,
  context: string,
): Promise<{
  child: ChildProcessByStdio<null, Readable, Readable>;
  port: number;
  logs: () => string;
}> {
  const child = spawn(
    "kubectl",
    [
      "--kubeconfig",
      kubeconfig,
      "--context",
      context,
      "-n",
      NAMESPACE,
      "port-forward",
      "svc/omega-serve",
      "0:8080",
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, KUBECONFIG: kubeconfig },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    const deadline = setTimeout(() => {
      rejectPort(new Error(`port-forward timed out:\n${out}\n${err}`));
    }, 30_000);
    const check = () => {
      const match = /Forwarding from 127\.0\.0\.1:(\d+) -> 8080/.exec(out);
      if (match?.[1]) {
        clearTimeout(deadline);
        resolvePort(Number(match[1]));
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(deadline);
      rejectPort(new Error(`port-forward exited (${code}):\n${out}\n${err}`));
    });
  });

  return { child, port, logs: () => `${out}\n${err}` };
}

export interface ProveOptions {
  keepUp?: boolean;
  keepImage?: boolean;
}

export async function main(options: ProveOptions = {}): Promise<{ passed: number; total: number }> {
  const args = new Set(process.argv.slice(2));
  const keepUp = options.keepUp ?? args.has("--keep-up");
  const keepImage = options.keepImage ?? args.has("--keep-image");

  const runId = randomBytes(4).toString("hex");
  const cluster = `omega-serve-${runId}`;
  const context = `kind-${cluster}`;
  const image = `support-bot:k8s-${runId}`;
  const workDir = mkdtempSync(path.join(os.tmpdir(), "omega-kind-serve-"));
  const kubeconfig = path.join(workDir, "kubeconfig");
  const tokenFile = path.join(workDir, "token");
  const transcript = path.join(workDir, "transcript.log");

  const dockerCommands: string[][] = [];
  const results: CheckResult[] = [];
  let clusterCreated = false;
  let imageBuilt = false;

  const say = (line = "") => {
    process.stdout.write(`${line}\n`);
    appendFileSync(transcript, `${line}\n`);
  };
  const section = (title: string) => {
    say(`\n======================================================================`);
    say(`  ${title}`);
    say(`======================================================================`);
  };
  const check = (id: string, text: string, ok: boolean, detail: unknown = "") => {
    const detailText = typeof detail === "string" ? detail : JSON.stringify(detail);
    results.push({ id, text, ok, detail: detailText });
    say(`  ${ok ? "PASS" : "FAIL"}  ${id}  ${text}${detailText ? `  [${detailText}]` : ""}`);
  };

  const run = (
    bin: string,
    argv: string[],
    opts: {
      allowFailure?: boolean;
      echo?: boolean;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): CommandResult => {
    const { allowFailure = false, echo = true, timeoutMs = 300_000, env = process.env } = opts;
    if (bin === "docker") dockerCommands.push(argv);
    if (echo) say(`$ ${bin} ${argv.join(" ")}`);
    const res = spawnSync(bin, argv, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: timeoutMs,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = res.stdout ?? "";
    const stderr = res.stderr ?? "";
    appendFileSync(transcript, `$ ${bin} ${argv.join(" ")}\n${stdout}${stderr}\n`);
    if (res.error) throw res.error;
    if (!allowFailure && res.status !== 0) {
      throw new Error(`${bin} ${argv.join(" ")} exited ${res.status}:\n${stdout}\n${stderr}`);
    }
    return { status: res.status, stdout, stderr };
  };

  const assertContextIsOurs = () => {
    const raw = readFileSync(kubeconfig, "utf8");
    const match = /^current-context:\s*(\S+)/m.exec(raw);
    if (match?.[1] !== context) {
      throw new Error(
        `refusing kubectl outside ${context}: kubeconfig current-context=${match?.[1]}`,
      );
    }
  };

  const kubectl = (
    argv: string[],
    opts: { allowFailure?: boolean; echo?: boolean; timeoutMs?: number } = {},
  ) => {
    assertContextIsOurs();
    return run("kubectl", ["--kubeconfig", kubeconfig, "--context", context, ...argv], {
      ...opts,
      env: { ...process.env, KUBECONFIG: kubeconfig },
    }).stdout;
  };

  const kubectlJson = <T>(argv: string[]): T =>
    JSON.parse(kubectl([...argv, "-o", "json"], { echo: false })) as T;

  say(`omega serve on Kubernetes (kind live proof)`);
  say(`run ${runId} · cluster ${cluster} · image ${image}`);

  const contextBefore = run("kubectl", ["config", "current-context"], {
    allowFailure: true,
    echo: false,
  }).stdout.trim();
  const containersBefore = runningContainers();
  let clustersBefore = run("kind", ["get", "clusters"], { allowFailure: true, echo: false })
    .stdout.trim()
    .split("\n")
    .filter(Boolean);

  let failure: unknown;
  let portForward:
    | { child: ChildProcessByStdio<null, Readable, Readable>; port: number; logs: () => string }
    | undefined;

  try {
    section("preflight checks");
    for (const tool of ["docker", "kind", "kubectl"]) {
      const toolArgs =
        tool === "docker" ? ["info"] : tool === "kubectl" ? ["version", "--client"] : ["version"];
      const checkTool = run(tool, toolArgs, {
        allowFailure: true,
        echo: false,
        timeoutMs: 15_000,
      });
      if (checkTool.status !== 0) throw new Error(`${tool} is unavailable: ${checkTool.stderr}`);
    }
    const builtCli = statSync(CLI_ENTRY, { throwIfNoEntry: false });
    if (!builtCli?.isFile()) {
      throw new Error(`built CLI not found at ${CLI_ENTRY}; run pnpm build first`);
    }

    section("1. omega deploy build on support-bot");
    imageBuilt = true;
    run(
      process.execPath,
      [CLI_ENTRY, "deploy", "build", "--project", SUPPORT_BOT_DIR, "--tag", image],
      {
        timeoutMs: 420_000,
        env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" },
      },
    );
    check("b1", "omega deploy build created support-bot image", true, image);

    section("2. generate omega serve token and digest");
    const tokenRes = run(process.execPath, [CLI_ENTRY, "serve", "token", "--file", tokenFile], {
      echo: false,
      env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" },
    });
    const digest = tokenRes.stdout.trim();
    const token = readFileSync(tokenFile, "utf8").trim();
    const fileMode = statSync(tokenFile).mode & 0o777;
    check(
      "t1",
      "omega serve token printed sha256 digest and wrote 0600 bearer file",
      /^sha256:[0-9a-f]{64}$/.test(digest) && token.length >= 32 && fileMode === 0o600,
      `digest=${digest.slice(0, 19)}... mode=${fileMode.toString(8)}`,
    );

    section("3. create fresh kind cluster and verify system pods");
    clustersBefore = run("kind", ["get", "clusters"], { allowFailure: true, echo: false })
      .stdout.trim()
      .split("\n")
      .filter(Boolean);
    if (clustersBefore.includes(cluster)) {
      throw new Error(`cluster ${cluster} already exists`);
    }
    clusterCreated = true;
    run("kind", [
      "create",
      "cluster",
      "--name",
      cluster,
      "--kubeconfig",
      kubeconfig,
      "--wait",
      "150s",
    ]);

    const inotifyOut = run(
      "docker",
      ["exec", `${cluster}-control-plane`, "sysctl", "-n", "fs.inotify.max_user_instances"],
      { allowFailure: true, echo: false },
    );
    const inotifyVal = Number.parseInt(inotifyOut.stdout.trim(), 10);
    if (Number.isInteger(inotifyVal) && inotifyVal < 512) {
      say(`Raising fs.inotify.max_user_instances from ${inotifyVal} to 1024`);
      run("docker", [
        "run",
        "--rm",
        "--privileged",
        "--label",
        `omega.serve.run=${runId}`,
        "alpine:3",
        "sysctl",
        "-w",
        "fs.inotify.max_user_instances=1024",
      ]);
    }

    for (const attempt of [1, 2, 3]) {
      const kubeSystem = kubectlJson<{ items: PodItem[] }>([
        "-n",
        "kube-system",
        "get",
        "pods",
      ]).items;
      const storage = kubectlJson<{ items: PodItem[] }>([
        "-n",
        "local-path-storage",
        "get",
        "pods",
      ]).items;
      const unhealthy = [...kubeSystem, ...storage].filter(
        (pod) =>
          !(pod.status?.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True"),
      );
      if (unhealthy.length === 0) {
        say(`system pods ready on attempt ${attempt}`);
        break;
      }
      for (const pod of unhealthy) {
        kubectl(
          ["-n", pod.metadata.namespace, "delete", "pod", pod.metadata.name, "--wait=false"],
          {
            allowFailure: true,
          },
        );
      }
      sleepSync(15_000);
    }

    section("4. kind load docker-image");
    run("kind", ["load", "docker-image", image, "--name", cluster]);
    const crictlOut = run("docker", ["exec", `${cluster}-control-plane`, "crictl", "images"], {
      allowFailure: true,
      echo: false,
    }).stdout;
    check("k1", "kind node loaded support-bot image", crictlOut.includes(`k8s-${runId}`), image);

    section("5. create omega-serve Secret and apply manifests");
    kubectl(["apply", "-f", path.join(HERE, "00-namespace.yaml")]);
    run(
      "kubectl",
      [
        "--kubeconfig",
        kubeconfig,
        "--context",
        context,
        "-n",
        NAMESPACE,
        "create",
        "secret",
        "generic",
        "omega-serve",
        `--from-literal=digest=${digest}`,
      ],
      { echo: false, env: { ...process.env, KUBECONFIG: kubeconfig } },
    );

    const renderedDir = path.join(workDir, "manifests");
    mkdirSync(renderedDir, { recursive: true });
    for (const file of readdirSync(HERE)
      .filter((entry) => entry.endsWith(".yaml"))
      .sort()) {
      const text = readFileSync(path.join(HERE, file), "utf8");
      writeFileSync(
        path.join(renderedDir, file),
        text.replaceAll("support-bot:1.0", image),
        "utf8",
      );
    }
    say(kubectl(["apply", "-f", renderedDir]));
    say(kubectl(["-n", NAMESPACE, "rollout", "status", "deployment/omega", "--timeout=180s"]));

    const deployment = kubectlJson<{
      spec: {
        strategy?: { type?: string };
        template: {
          spec: {
            securityContext?: { runAsUser?: number; runAsGroup?: number; fsGroup?: number };
            containers: Array<{
              image?: string;
              imagePullPolicy?: string;
              readinessProbe?: { httpGet?: { path?: string; port?: number } };
              livenessProbe?: { httpGet?: { path?: string; port?: number } };
              env?: Array<{
                name: string;
                valueFrom?: { secretKeyRef?: { name?: string; key?: string } };
              }>;
            }>;
          };
        };
      };
    }>(["-n", NAMESPACE, "get", "deployment", "omega"]);

    const pvc = kubectlJson<{ status?: { phase?: string } }>([
      "-n",
      NAMESPACE,
      "get",
      "pvc",
      "omega-data",
    ]);
    const svc = kubectlJson<{ spec: { ports?: Array<{ port?: number; targetPort?: number }> } }>([
      "-n",
      NAMESPACE,
      "get",
      "service",
      "omega-serve",
    ]);

    const container = deployment.spec.template.spec.containers[0]!;
    const podSec = deployment.spec.template.spec.securityContext;
    const tokenEnv = container.env?.find((entry) => entry.name === "OMEGA_SERVE_TOKEN");
    check(
      "m1",
      "API server Deployment enforces IfNotPresent, fsGroup 1000, /health probes, Secret ref, no :latest",
      container.imagePullPolicy === "IfNotPresent" &&
        !String(container.image).endsWith(":latest") &&
        podSec?.fsGroup === 1000 &&
        podSec?.runAsUser === 1000 &&
        container.readinessProbe?.httpGet?.path === "/health" &&
        container.livenessProbe?.httpGet?.path === "/health" &&
        tokenEnv?.valueFrom?.secretKeyRef?.name === "omega-serve" &&
        tokenEnv?.valueFrom?.secretKeyRef?.key === "digest",
      `policy=${container.imagePullPolicy} fsGroup=${podSec?.fsGroup}`,
    );
    check("m2", "PVC omega-data is Bound", pvc.status?.phase === "Bound", pvc.status?.phase ?? "");
    check(
      "m3",
      "Service omega-serve exposes port 8080 -> 8080",
      svc.spec.ports?.[0]?.port === 8080 && svc.spec.ports?.[0]?.targetPort === 8080,
      JSON.stringify(svc.spec.ports),
    );

    section("6. port-forward and verify /health, /studio/v1/entries, and POST /studio/v1/runs");
    portForward = await waitForPortForward(kubeconfig, context);
    const baseUrl = `http://127.0.0.1:${portForward.port}`;
    say(`port-forward listening at ${baseUrl}`);

    let healthStatus = 0;
    let healthBody: { status?: string; worker?: string; deployment?: { name?: string } } = {};
    for (let attempt = 0; attempt < 30 && healthStatus !== 200; attempt += 1) {
      try {
        const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3_000) });
        healthStatus = res.status;
        if (res.ok) healthBody = (await res.json()) as typeof healthBody;
      } catch {
        healthStatus = 0;
      }
      if (healthStatus !== 200) sleepSync(500);
    }
    check(
      "h1",
      "GET /health returns 200 with ready support-bot worker",
      healthStatus === 200 &&
        healthBody.status === "ok" &&
        healthBody.worker === "ready" &&
        healthBody.deployment?.name === "support-bot",
      `status=${healthStatus} body=${JSON.stringify(healthBody)}`,
    );

    const unauthRes = await fetch(`${baseUrl}/studio/v1/entries`, {
      signal: AbortSignal.timeout(5_000),
    });
    await unauthRes.arrayBuffer();
    check(
      "e1",
      "GET /studio/v1/entries without bearer token returns 401",
      unauthRes.status === 401,
      `status=${unauthRes.status}`,
    );

    const authHeader = { authorization: `Bearer ${token}` };
    const entriesRes = await fetch(`${baseUrl}/studio/v1/entries`, {
      headers: authHeader,
      signal: AbortSignal.timeout(5_000),
    });
    const entriesJson = (await entriesRes.json()) as {
      entries?: Array<{ id: string; status?: string }>;
    };
    const hasSupport = Boolean(entriesJson.entries?.some((entry) => entry.id === "support"));
    check(
      "e2",
      "GET /studio/v1/entries with bearer token returns 200 and lists support",
      entriesRes.status === 200 && hasSupport,
      `status=${entriesRes.status} entries=${JSON.stringify(entriesJson.entries?.map((e) => e.id))}`,
    );

    const runRes = await fetch(`${baseUrl}/studio/v1/runs`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ entry: "support", input: "hello" }),
      signal: AbortSignal.timeout(15_000),
    });
    const runJson = (await runRes.json()) as {
      id?: string;
      status?: string;
      entryId?: string;
      output?: unknown;
    };
    check(
      "r1",
      'POST /studio/v1/runs {"entry":"support","input":"hello"} returns 200 succeeded Echo output',
      runRes.status === 200 &&
        runJson.status === "succeeded" &&
        runJson.entryId === "support" &&
        runJson.output === "Echo: hello",
      `status=${runRes.status} runId=${runJson.id} output=${JSON.stringify(runJson.output)}`,
    );

    assertContextIsOurs();
    const sqliteCheck = run(
      "kubectl",
      [
        "--kubeconfig",
        kubeconfig,
        "--context",
        context,
        "-n",
        NAMESPACE,
        "exec",
        "deployment/omega",
        "--",
        "test",
        "-f",
        "/data/studio.sqlite",
      ],
      { allowFailure: true, echo: false, env: { ...process.env, KUBECONFIG: kubeconfig } },
    );
    check(
      "p1",
      "SQLite store exists at /data/studio.sqlite on the PVC",
      sqliteCheck.status === 0,
      "/data/studio.sqlite",
    );
  } catch (err) {
    failure = err;
    say(`\nRUN FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  } finally {
    if (portForward) {
      await stopChild(portForward.child).catch(() => undefined);
    }

    section("teardown and isolation checks");
    if (!keepUp && clusterCreated) {
      run("kind", ["delete", "cluster", "--name", cluster], { allowFailure: true });
    }
    if (!keepUp && !keepImage && imageBuilt) {
      run("docker", ["image", "rm", "-f", image], { allowFailure: true });
    }

    const clustersAfter = run("kind", ["get", "clusters"], { allowFailure: true, echo: false })
      .stdout.trim()
      .split("\n")
      .filter(Boolean);
    check(
      "z1",
      "ephemeral kind cluster deleted and pre-existing clusters preserved",
      keepUp ||
        (!clustersAfter.includes(cluster) &&
          clustersBefore.every((c) => clustersAfter.includes(c))),
      `before=${JSON.stringify(clustersBefore)} after=${JSON.stringify(clustersAfter)}`,
    );

    const untouched = untouchedByThisRun(containersBefore, dockerCommands);
    check(
      "z2",
      "no pre-existing host container was named by this run",
      keepUp || untouched.ok,
      untouched.detail,
    );

    const leftovers = run(
      "docker",
      ["ps", "-a", "--filter", `label=omega.serve.run=${runId}`, "--format", "{{.Names}}"],
      { allowFailure: true, echo: false },
    ).stdout.trim();
    check(
      "z3",
      "no run-labeled container survives teardown",
      keepUp || leftovers.length === 0,
      leftovers.length === 0 ? "none" : leftovers,
    );

    const contextAfter = run("kubectl", ["config", "current-context"], {
      allowFailure: true,
      echo: false,
    }).stdout.trim();
    check(
      "z4",
      "caller default kubeconfig current-context is unchanged",
      contextAfter === contextBefore,
      `${contextBefore || "(unset)"} -> ${contextAfter || "(unset)"}`,
    );
  }

  section("summary");
  const failed = results.filter((entry) => !entry.ok);
  const passed = results.length - failed.length;
  say(`${passed}/${results.length} assertions passed`);
  for (const item of failed) {
    say(`  FAILED ${item.id}  ${item.text}: ${item.detail}`);
  }
  if (!keepUp) {
    rmSync(workDir, { recursive: true, force: true });
  }
  if (failure !== undefined || failed.length > 0) {
    if (failure !== undefined) throw failure;
    throw new Error(`${failed.length} assertion(s) failed`);
  }
  return { passed, total: results.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
