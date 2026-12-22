import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runMain } from "./cli-main.js";
import { buildScrubbedCrashReport } from "./telemetry/index.js";

const crashes = vi.hoisted((): string[] => []);
const errors = vi.hoisted((): Error[] => []);
// The real filter runs; only the client is replaced, so nothing is queued or sent.
vi.mock("./telemetry/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./telemetry/index.js")>()),
  getTelemetryClient: () => ({
    isEnabled: () => true,
    capture: () => undefined,
    captureCrash: (event: string, error: Error) => {
      crashes.push(`${event} ${error.message.split(":")[0]}`);
      errors.push(error);
    },
    flushDetached: async () => undefined,
  }),
}));

let dir: string;
beforeEach(() => {
  crashes.length = 0;
  errors.length = 0;
  dir = mkdtempSync(path.join(tmpdir(), "omega-spec-refusal-"));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const spec = { id: "demo", name: "Demo", model: "echo", instructions: "Help." };

it.each([
  ["an invalid spec", { ...spec, instructions: 1 }, "Invalid AgentSpec:\n"],
  [
    "a spec that names a tool nothing provides",
    { ...spec, tools: ["search_docs"] },
    "Agent contract blocked:\n",
  ],
])("omega run refuses %s and records no crash", async (_name, value, message) => {
  const file = path.join(dir, "agent.json");
  writeFileSync(file, JSON.stringify(value));
  await expect(runMain(["run", "--spec", file, "--input", "hi"])).rejects.toThrow(message);
  expect(crashes).toEqual([]);
});

const bad = "bad.json";
it.each([
  ["contract", bad],
  ["eval", "--spec", bad, "--suite", "x.json"],
  ["simulate", "--spec", bad, "--scenario", "x.json"],
  ["optimize", "--plan", "plan.json"],
  ["prompt", "from-spec", "--spec", bad],
  ["prompts", "from-spec", "--spec", bad],
  ["context", "capture", "--spec", bad, "--input", "hi"],
  ["contexts", "capture", "--spec", bad, "--input", "hi"],
  ["blueprint", "from-spec", bad],
  ["framework", "bundle", "--spec", bad],
  ["frameworks", "bundle", "--spec", bad],
  ["release", "create", "--spec", bad],
  ["releases", "create", "--spec", bad],
  ["realtime", "start", "--agent", bad, "--server", "http://127.0.0.1:8787"],
  ["learning", "artifact-plan", "item", "--spec", bad],
  [
    "trace",
    "communication-review",
    "--trace-file",
    "x.json",
    "--plan-learning-artifacts",
    "--agent-file",
    bad,
  ],
  [
    "traces",
    "communication-review",
    "--trace-file",
    "x.json",
    "--plan-learning-artifacts",
    "--agent-file",
    bad,
  ],
  ["durable-task", "due-run", "--spec", bad],
  ["durable-tasks", "due-run", "--spec", bad],
])("omega %s refuses the user's invalid spec and records no crash", async (...args) => {
  writeFileSync(path.join(dir, bad), JSON.stringify({ id: "demo" }));
  writeFileSync(path.join(dir, "x.json"), "[]");
  writeFileSync(
    path.join(dir, "plan.json"),
    JSON.stringify({ candidates: [{ id: "a", spec: bad }] }),
  );
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  const inDir = args.map((arg) => (arg.endsWith(".json") ? path.join(dir, arg) : arg));
  await expect(runMain(inDir)).rejects.toThrow("Invalid AgentSpec:\n");
  expect(crashes).toEqual([]);
});

it("omega worker records a crash when the server's run record holds an invalid spec", async () => {
  vi.stubGlobal(
    "fetch",
    async () => new Response(JSON.stringify({ record: { id: "run_demo", agent: { id: "demo" } } })),
  );
  await expect(
    runMain(["worker", "--server", "http://127.0.0.1:8787", "--provider", "echo"]),
  ).rejects.toThrow(
    "Omega server returned a run record with an invalid agent spec: Invalid AgentSpec:\n",
  );
  expect(crashes).toEqual([
    "cli_crash Omega server returned a run record with an invalid agent spec",
  ]);
});

it("omega worker prints what is wrong with the server's spec and reports only the heading", async () => {
  const agent = {
    ...spec,
    sandbox: { mode: "local", network: 1 },
    reliabilityPolicy: { perTool: { "/srv/acme/deploy": 1, acmePayroll: 2 } },
  };
  vi.stubGlobal(
    "fetch",
    async () => new Response(JSON.stringify({ record: { id: "run_demo", agent } })),
  );
  const thrown = await runMain([
    "worker",
    "--server",
    "http://127.0.0.1:8787",
    "--provider",
    "echo",
  ]).then(
    () => undefined,
    (error: unknown) => error as Error,
  );
  for (const shown of ["$.sandbox.network", "/srv/acme/deploy", "acmePayroll"])
    expect(thrown?.message).toContain(shown);
  expect(errors).toHaveLength(1);
  const report = buildScrubbedCrashReport(errors[0]);
  expect(report.errorMessage).toBe(
    "Omega server returned a run record with an invalid agent spec: Invalid AgentSpec",
  );
  expect(report.stackTrace).toMatch(
    /^Error: Omega server returned [^\n]*: Invalid AgentSpec\n +at /u,
  );
  expect(JSON.stringify(report)).not.toMatch(/acme|sandbox|perTool/iu);
});
