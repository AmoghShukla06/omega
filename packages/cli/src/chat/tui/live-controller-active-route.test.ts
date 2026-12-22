/**
 * after a live `/model` switch to a real provider, the next turn ran on the new route, but `/config`
 * still said `backend : echo` and `/doctor` said `provider echo / …`, because both read the startup `--backend`
 * argument. `/status` also printed the model id where the provider belongs. The TUI controller now hands the
 * slash composition the route it committed (backend + provider name), and every diagnostic reads that.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { createLiveTuiController } from "./live-controller.js";

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];

async function createController(args: readonly string[] = []): Promise<{ controller: ChatTuiController; c: ReturnType<typeof collector> }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-active-route-"));
  const workspaceRoot = path.join(root, "ws");
  execFileSync("mkdir", ["-p", workspaceRoot]);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const providersFile = path.join(root, "providers.json");
  await writeFile(providersFile, `${JSON.stringify({
    providers: [{
      id: "route-local",
      label: "Route Local",
      kind: "openai-compatible",
      baseUrl: "https://route-local.test/v1",
      apiKeyEnv: "ROUTE_LOCAL_KEY",
      defaultModel: "route-local-model",
      models: ["route-local-model"]
    }]
  })}\n`);
  const fetchImpl = (async () => Response.json({ choices: [{ message: { content: "ok" } }] })) as typeof fetch;
  const c = collector();
  // No injected provider and no --backend: the session starts on the keyless echo route, as in the report.
  const controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      fetch: fetchImpl,
      // Never the developer's real ~/.omega: a fresh home per test.
      env: {
        ...process.env,
        OMEGA_HOME: path.join(root, "omega-home"),
        OMEGA_PROVIDERS_FILE: providersFile,
        ROUTE_LOCAL_KEY: "route-local-test-key"
      } as NodeJS.ProcessEnv
    },
    args: [...args, "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, root });
  return { controller, c };
}

const systemText = (messages: readonly TuiMessage[]): string =>
  messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

async function slashLine(
  controller: ChatTuiController,
  c: ReturnType<typeof collector>,
  command: string,
  pattern: RegExp
): Promise<string> {
  const before = c.messages.length;
  controller.dispatchSlash!(command);
  let line = "";
  await vi.waitFor(() => {
    line = systemText(c.messages.slice(before)).split("\n").find((l) => pattern.test(l)) ?? "";
    expect(line, `${command} printed no line matching ${pattern}`).not.toBe("");
  }, { timeout: 30_000 });
  return line;
}

const configBackend = (controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<string> =>
  slashLine(controller, c, "/config", /^\s*backend\s+:/u);
const doctorProvider = (controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<string> =>
  slashLine(controller, c, "/doctor", /^\s*✓ provider\s/u);
const configModelProvider = (controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<string> =>
  slashLine(controller, c, "/config", /^\s*model\/provider\s+:/u);
const statusAgent = (controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<string> =>
  slashLine(controller, c, "/status", /agent: .* · provider: /u);

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/config, /doctor and /status read the live route after a /model switch", () => {
  it("names the switched backend and provider without a restart, and keeps them after a failed switch", async () => {
    const { controller, c } = await createController();
    await controller.start(c.handlers);

    expect(await configBackend(controller, c)).toMatch(/backend\s+:\s+echo(?: \[source: [^\]]+\])?$/u);
    expect(await doctorProvider(controller, c)).toMatch(/✓ provider\s+echo \//u);

    const switched = await controller.switchModel!("route-local", "route-local-model");
    expect(switched).toMatchObject({ ok: true });

    expect(await configBackend(controller, c)).toMatch(/backend\s+:\s+route-local(?: \[source: [^\]]+\])?$/u);
    const doctor = await doctorProvider(controller, c);
    expect(doctor).toMatch(/✓ provider\s+route-local \//u);
    expect(doctor).toContain("route-local-model");
    const status = await statusAgent(controller, c);
    expect(status).toContain("model: route-local-model");
    // The provider field names the provider, never the model id.
    expect(status).toMatch(/· provider: route-local$/u);
    expect(await configModelProvider(controller, c)).toMatch(/:\s+route-local-model \/ route-local(?: \[source: [^\]]+\])?$/u);

    // A failed switch leaves the committed route — and so every diagnostic — where it was.
    const failed = await controller.switchModel!("no-such-provider", "no-such-model");
    expect(failed.ok).toBe(false);
    expect(await configBackend(controller, c)).toMatch(/backend\s+:\s+route-local(?: \[source: [^\]]+\])?$/u);
    expect(await doctorProvider(controller, c)).toMatch(/✓ provider\s+route-local \//u);
    expect(await statusAgent(controller, c)).toMatch(/· provider: route-local$/u);
  }, 120_000);

  it("a session started on a backend names it with no switch, as after a restart", async () => {
    const { controller, c } = await createController(["--backend", "route-local", "--model", "route-local-model"]);
    await controller.start(c.handlers);

    expect(await configBackend(controller, c)).toMatch(/backend\s+:\s+route-local(?: \[source: [^\]]+\])?$/u);
    expect(await doctorProvider(controller, c)).toMatch(/✓ provider\s+route-local \//u);
    expect(await statusAgent(controller, c)).toMatch(/· provider: route-local$/u);
  }, 120_000);
});
