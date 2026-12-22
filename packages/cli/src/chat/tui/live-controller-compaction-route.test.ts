/**
 * A compaction fast tier (`compaction.fastModel` in models.json) sends the summary to a second model. That call is a
 * live model call like any other: it takes the session's held-secret admission gate.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { createLiveTuiController } from "./live-controller.js";

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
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
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];

async function createController(overlayModels: readonly object[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-compaction-route-"));
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "omega-home");
  execFileSync("mkdir", ["-p", workspaceRoot]);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(home, "models.json"),
    `${JSON.stringify({ compaction: { fastModel: "route-local-fast" }, ...(overlayModels.length > 0 ? { models: overlayModels } : {}) })}\n`,
  );
  const providersFile = path.join(root, "providers.json");
  await writeFile(
    providersFile,
    `${JSON.stringify({
      providers: [
        {
          id: "route-local",
          label: "Route Local",
          kind: "openai-compatible",
          baseUrl: "https://route-local.test/v1",
          apiKeyEnv: "ROUTE_LOCAL_KEY",
          defaultModel: "route-local-model",
          models: ["route-local-model", "route-local-fast"],
        },
      ],
    })}\n`,
  );
  vi.stubEnv("OMEGA_HOME", home);
  resetModelRegistryCache();
  const models: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: unknown }).model);
    models.push(model);
    const content = model === "route-local-fast" ? "Summary of the earlier harbour notes." : "ok";
    return Response.json({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 12, completion_tokens: 4 },
    });
  }) as typeof fetch;
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      fetch: fetchImpl,
      env: {
        ...process.env,
        OMEGA_HOME: home,
        OMEGA_PROVIDERS_FILE: providersFile,
        ROUTE_LOCAL_KEY: "route-local-test-key",
      } as NodeJS.ProcessEnv,
    },
    args: [
      "--backend",
      "route-local",
      "--model",
      "route-local-model",
      "--no-society-auto",
      "--lean",
    ],
    workspaceRoot,
  });
  started.push({ controller, root });
  await controller.start(c.handlers);
  // One turn, padded past the floor so /compact --keep 0 makes its summary call.
  controller.submit(
    `remember the word PELICAN ${"synthetic harbour note for the fold ".repeat(24)}`,
  );
  await vi.waitFor(
    () =>
      expect(
        c.status.some((s) => s.settledTurn === true),
        c.messages.map((m) => m.text).join("\n"),
      ).toBe(true),
    { timeout: 20_000 },
  );
  return { controller, c, models };
}

async function compact(
  controller: ChatTuiController,
  c: ReturnType<typeof collector>,
): Promise<string> {
  const floor = c.messages.length;
  controller.dispatchSlash!("/compact --keep 0");
  await vi.waitFor(
    () => expect(c.messages.slice(floor).some((m) => /compact/u.test(m.text))).toBe(true),
    { timeout: 20_000 },
  );
  await vi.waitFor(() => expect(c.status.at(-1)?.busy).not.toBe(true), { timeout: 20_000 });
  return c.messages
    .slice(floor)
    .map((m) => m.text)
    .join("\n");
}

afterEach(async () => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/compact on a configured fast tier", () => {
  it("sends the summary to the fast model", async () => {
    const { controller, c, models } = await createController();
    const turnCalls = models.length;
    const out = await compact(controller, c);
    expect(models.slice(turnCalls), out).toContain("route-local-fast");
  }, 120_000);

  it("folds on the active model when the fast model's window cannot hold the summary request", async () => {
    const { controller, c, models } = await createController([
      { id: "route-local-fast", provider: "route-local", contextWindow: 400 },
    ]);
    const turnCalls = models.length;
    const out = await compact(controller, c);
    expect(out).not.toMatch(/exceed the estimated model window/u);
    expect(models.slice(turnCalls), out).toEqual(["route-local-model"]);
  }, 120_000);

  // Last: the held-secret refusal is a process-lifetime latch.
  it("never reaches the fast model once held-secret admission is refused", async () => {
    const { controller, c, models } = await createController();
    const turnCalls = models.length;
    try {
      registerHeldSecretValues([42 as unknown as string]);
    } catch {
      /* the real latch */
    }
    await compact(controller, c);
    expect(models.slice(turnCalls)).toEqual([]);
  }, 120_000);
});
