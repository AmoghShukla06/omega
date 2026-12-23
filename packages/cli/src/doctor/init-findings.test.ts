import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCTOR_CHECK_IDS } from "./checks.js";
import { collectDoctorChecks, formatDoctorCheckRows, runDoctorCommand } from "./doctor-command.js";
import { CONFINING_HOST } from "./host-sandbox.test-helper.js";

/**
 * RC walk R8 (UX grade 3.6): in an `omega init` project, `omega doctor` says what init found about the sandbox (a row
 * in the project group when `.omega/first-run.json` records the sandbox posture as not ready, with where the fixes
 * are, never as a command), and the AI connection row says an echo-model project needs no connection. Everything
 * else keeps its bytes. Every project here is synthetic, in a temp directory.
 */
const SANDBOX_ROW = "    ▲ sandbox · omega init found the agent's shell commands refused on this host · fix: see README.md, Sandbox section";
const ECHO_CONNECTION_ROW = "    ▲ AI connection · none connected (this project's echo model needs none) · fix: omega login";
const TODAY_CONNECTION_ROW = "    ▲ AI connection · none connected · fix: omega login";

/** A synthetic first-run record in the shape `omega init` writes (every field parseFirstRunItem requires). */
function firstRunRecord(sandboxStatus: string, sandboxNext = "Fix: use a docker sandbox with network: \"none\"."): unknown {
  return {
    score: 60,
    items: [
      {
        id: "model-credential",
        kind: "credential",
        label: "Model Credential",
        status: "ready",
        detail: "echo model uses the local provider and does not require an external model secret",
        evidence: "OMEGA_MODEL_API_KEY",
        next: "Set the model secret before switching from the echo model to a hosted one.",
        command: "export OMEGA_MODEL_API_KEY=..."
      },
      {
        id: "sandbox-posture",
        kind: "sandbox",
        label: "Sandbox Posture",
        status: sandboxStatus,
        detail: "local workspace; network \"none\" refused on this host (no mechanism): its shell commands will be refused; 60000ms cap",
        evidence: "no mechanism",
        next: sandboxNext,
        command: "node packages/cli/dist/index.js validate --spec omega.agent.json --json"
      },
      {
        id: "trace-path",
        kind: "trace",
        label: "Trace Path",
        status: "ready",
        detail: "Durable run and workflow stream commands create inspectable runtime evidence.",
        evidence: "3 workflow nodes; output final",
        next: "Run the workflow with streaming enabled and keep the emitted run id for review."
      }
    ],
    commands: []
  };
}

describe("omega doctor in an omega init project (RC walk R8)", () => {
  let workspace: string;
  let home: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-doctor-init-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-doctor-init-home-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, PATH: "", OMEGA_DOCTOR_BROWSER_PROBE: "off", ...extra } as NodeJS.ProcessEnv);
  const run = async (args: string[], extra: Record<string, string> = {}, cwd: string = workspace): Promise<{ code: number; out: string }> => {
    let out = "";
    const code = await runDoctorCommand(args, {
      ...CONFINING_HOST,
      env: env(extra),
      workspace: cwd,
      stdout: { write(value: string) { out += value; return true; } }
    });
    return { code, out };
  };
  const writeSpecText = (text: string, dir: string = workspace): void => {
    writeFileSync(path.join(dir, "omega.agent.json"), text, "utf8");
  };
  const writeSpec = (model: unknown, dir: string = workspace): void => {
    writeSpecText(JSON.stringify({ id: "demo", name: "demo", model, instructions: "Answer briefly.", sandbox: { mode: "local", network: "none" } }, null, 2), dir);
  };
  const writeFirstRunText = (text: string, dir: string = workspace): void => {
    mkdirSync(path.join(dir, ".omega"), { recursive: true });
    writeFileSync(path.join(dir, ".omega", "first-run.json"), text, "utf8");
  };
  const writeFirstRun = (sandboxStatus: string, dir: string = workspace): void => {
    writeFirstRunText(JSON.stringify(firstRunRecord(sandboxStatus), null, 2), dir);
  };
  const ids = (dir: string = workspace, extra: Record<string, string> = {}): string[] => collectDoctorChecks(env(extra), dir).results.map((r) => r.id);

  describe("the sandbox init found refused", () => {
    it("the walk's project (echo model, sandbox refused, nothing connected): the full output, exit 0", async () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const { code, out } = await run([]);
      expect(code).toBe(0);
      expect(out).toBe([
        "omega doctor — checking your setup",
        "",
        "  core",
        `    ✓ Node.js · Node ${process.version}`,
        "    ✓ Windows shell prerequisites · not applicable",
        "    ✓ update cache · none yet",
        "    ✓ browser tools · not checked",
        "  model",
        ECHO_CONNECTION_ROW,
        "    ✓ chat default model · no user or project chat config — connect defaults apply",
        "    ✓ backend vendor · default backend selection",
        "  mcp",
        "    ✓ MCP config · no MCP servers configured",
        "    ✓ MCP commands · no stdio servers",
        "    ✓ MCP placeholders · no MCP servers configured",
        "  project",
        "    ✓ project chat config · none — defaults apply",
        "    ✓ user config · none — defaults apply",
        SANDBOX_ROW,
        "",
        "  ▲ 2 warnings: AI connection, sandbox. Next: omega login",
        ""
      ].join("\n"));
    });

    it("the row is in the project group, after the rows it had, with no criterion in parentheses", async () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const lines = (await run([])).out.split("\n");
      const project = lines.indexOf("  project");
      expect(project).toBeGreaterThan(lines.indexOf("  mcp"));
      expect(lines.slice(project + 1, project + 4)).toEqual([
        "    ✓ project chat config · none — defaults apply",
        "    ✓ user config · none — defaults apply",
        SANDBOX_ROW
      ]);
      expect(lines.find((line) => line.includes("▲ sandbox"))).not.toContain("· (");
    });

    it("the fix is not a command: with the sandbox the only warning, the footer has no Next", async () => {
      writeSpec("anthropic/claude-sonnet-4-6");
      writeFirstRun("blocked");
      const { code, out } = await run([], { OPENAI_API_KEY: "doctor-fixture-only" });
      expect(code).toBe(0);
      expect(out.split("\n")).toContain(SANDBOX_ROW);
      expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: sandbox.", ""]);
      expect(out).not.toContain("Next: see README.md");
      expect(out).not.toContain("omega doctor --fix");
    });

    it("never names README.md as the Next command, whatever the other warnings", async () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const footer = (await run([])).out.split("\n").slice(-2)[0] ?? "";
      expect(footer).toBe("  ▲ 2 warnings: AI connection, sandbox. Next: omega login");
      expect(footer).not.toContain("Next: see");
    });

    it("only a host refusal init recorded (blocked, with a Fix:) shows the row; needs_review does not", async () => {
      writeSpec("echo");
      writeFirstRun("needs_review");
      const out = (await run([])).out;
      expect(out).not.toContain("▲ sandbox");
      expect(out).not.toContain("README.md, Sandbox section");
    });

    it("an `omega init --sandbox none` project (blocked, no host Fix:) gets no row and no README hint (lens P2)", async () => {
      writeSpec("echo");
      mkdirSync(path.join(workspace, ".omega"), { recursive: true });
      writeFileSync(path.join(workspace, ".omega", "first-run.json"), JSON.stringify(firstRunRecord("blocked", "Add a concrete sandbox mode before first run.")));
      const out = (await run([])).out;
      expect(out).not.toContain("▲ sandbox");
      expect(out).not.toContain("refused on this host");
      expect(out).not.toContain("README.md, Sandbox section");
    });

    it("--json gains the row additively, in the same shape as the other rows", async () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const { code, out } = await run(["--json"]);
      expect(code).toBe(0);
      const report = JSON.parse(out) as { protocol: string; ok: boolean; summary: Record<string, number>; checks: Array<Record<string, unknown>> };
      expect(report.protocol).toBe("omega-doctor-report/v1");
      expect(report.ok).toBe(true);
      expect(report.summary).toEqual({ ok: 11, warn: 2, fail: 0 });
      expect(report.checks.map((r) => r.id)).toEqual([...DOCTOR_CHECK_IDS, "init-sandbox"]);
      const row = report.checks[report.checks.length - 1]!;
      expect(row).toMatchObject({
        id: "init-sandbox",
        group: "project",
        label: "sandbox",
        status: "warn",
        measured: "omega init found the agent's shell commands refused on this host",
        fixHint: "see README.md, Sandbox section"
      });
      expect(typeof row["expected"]).toBe("string");
      expect(Object.hasOwn(row, "fixCommand")).toBe(false);
      expect(Object.hasOwn(row, "fix")).toBe(false);
      for (const key of ["id", "group", "label", "status", "measured", "expected"]) {
        expect(typeof row[key]).toBe("string");
      }
    });

    it("the chat /doctor rows (formatDoctorCheckRows over collectDoctorChecks) show the same row", () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const rows = formatDoctorCheckRows(collectDoctorChecks(env(), workspace).results, "    ");
      expect(rows).toContain(`  ${SANDBOX_ROW}`);
    });

    it("--fix with nothing to repair keeps the row and the same footer", async () => {
      writeSpec("echo");
      writeFirstRun("blocked");
      const { code, out } = await run(["--fix"]);
      expect(code).toBe(0);
      expect(out.split("\n")).toContain(SANDBOX_ROW);
      expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 2 warnings: AI connection, sandbox. Next: omega login", ""]);
    });
  });

  describe("no sandbox row, and no throw, when the record does not say the sandbox is not ready", () => {
    const cases: Array<[string, () => void]> = [
      ["no .omega/first-run.json", () => writeSpec("echo")],
      ["a record that says the sandbox is ready", () => { writeSpec("echo"); writeFirstRun("ready"); }],
      ["a record that is not JSON", () => { writeSpec("echo"); writeFirstRunText("{broken"); }],
      ["a record that is a JSON array", () => { writeSpec("echo"); writeFirstRunText("[]"); }],
      ["a record with no items array", () => { writeSpec("echo"); writeFirstRunText(JSON.stringify({ score: 0, items: "blocked" })); }],
      ["a record whose sandbox item lacks a required field", () => {
        writeSpec("echo");
        const record = firstRunRecord("blocked") as { items: Array<Record<string, unknown>> };
        delete record.items[1]!["detail"];
        writeFirstRunText(JSON.stringify(record));
      }],
      ["a record whose sandbox item has an unknown status", () => { writeSpec("echo"); writeFirstRun("refused"); }],
      ["a record that is a directory", () => { writeSpec("echo"); mkdirSync(path.join(workspace, ".omega", "first-run.json"), { recursive: true }); }],
      ["a sandbox status held only by Object.prototype's shape (a __proto__ key)", () => {
        writeSpec("echo");
        writeFirstRunText('{"score":0,"items":[{"__proto__":{"kind":"sandbox","status":"blocked"},"id":"x"}],"commands":[]}');
      }]
    ];
    for (const [name, arrange] of cases) {
      it(name, async () => {
        arrange();
        expect(() => collectDoctorChecks(env(), workspace)).not.toThrow();
        expect(ids()).toEqual([...DOCTOR_CHECK_IDS]);
        const { code, out } = await run([]);
        expect(code).toBe(0);
        expect(out).not.toContain("▲ sandbox");
        expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
      });
    }

    it("a record in a parent directory, not the current one: no row", async () => {
      writeFirstRun("blocked");
      const child = path.join(workspace, "child");
      mkdirSync(child);
      writeSpec("echo", child);
      expect(ids(child)).toEqual([...DOCTOR_CHECK_IDS]);
      expect((await run([], {}, child)).out).not.toContain("▲ sandbox");
    });
  });

  describe("the AI connection row of an echo-model project", () => {
    it("no vendor and the spec names echo: says the echo model needs none, still warn with omega login", async () => {
      writeSpec("echo");
      const row = collectDoctorChecks(env(), workspace).results.find((r) => r.id === "credentials");
      expect(row).toMatchObject({
        status: "warn",
        measured: "none connected (this project's echo model needs none)",
        expected: "at least one vendor connected",
        fixCommand: "omega login"
      });
      const { code, out } = await run([]);
      expect(code).toBe(0);
      expect(out.split("\n")).toContain(ECHO_CONNECTION_ROW);
      expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
    });

    it("--json carries the same measured text, and the summary counts are unchanged", async () => {
      writeSpec("echo");
      const report = JSON.parse((await run(["--json"])).out) as { summary: Record<string, number>; checks: Array<Record<string, unknown>> };
      expect(report.summary).toEqual({ ok: 11, warn: 1, fail: 0 });
      expect(report.checks.map((r) => r.id)).toEqual([...DOCTOR_CHECK_IDS]);
      expect(report.checks.find((r) => r.id === "credentials")).toMatchObject({
        status: "warn",
        measured: "none connected (this project's echo model needs none)",
        fixCommand: "omega login"
      });
    });

    const todays: Array<[string, () => void]> = [
      ["outside a project (no omega.agent.json)", () => undefined],
      ["a spec naming another model", () => writeSpec("anthropic/claude-sonnet-4-6")],
      ["a spec whose model is not a string", () => writeSpec(["echo"])],
      ["a spec with no model", () => writeSpecText(JSON.stringify({ id: "demo", name: "demo" }))],
      ["a spec that is not JSON", () => writeSpecText("{broken")],
      ["a spec that is a JSON array", () => writeSpecText('["echo"]')],
      ["a spec that is a JSON string", () => writeSpecText('"echo"')],
      ["a spec that is a directory", () => mkdirSync(path.join(workspace, "omega.agent.json"))],
      ["a spec whose model is only under a __proto__ key", () => writeSpecText('{"__proto__":{"model":"echo"},"id":"demo"}')],
      ["an echo model only in a nested section", () => writeSpecText(JSON.stringify({ id: "demo", chat: { model: "echo" } }))]
    ];
    for (const [name, arrange] of todays) {
      it(`${name}: today's bytes`, async () => {
        arrange();
        expect(() => collectDoctorChecks(env(), workspace)).not.toThrow();
        expect(collectDoctorChecks(env(), workspace).results.find((r) => r.id === "credentials")).toMatchObject({
          status: "warn", measured: "none connected", fixCommand: "omega login"
        });
        const { out } = await run([]);
        expect(out.split("\n")).toContain(TODAY_CONNECTION_ROW);
        expect(out).not.toContain("echo model needs none");
      });
    }

    it("a connected vendor with an echo spec keeps today's ok row", async () => {
      writeSpec("echo");
      const { out } = await run([], { ANTHROPIC_API_KEY: "sk-ant-doctor-fixture-only-0000" });
      expect(out.split("\n")).toContain(
        "    ✓ AI connection · key found: anthropic (API-key env var, not stored), not checked with anthropic. Check it: omega provider check anthropic/claude-opus-5-5 --live"
      );
      expect(out).not.toContain("echo model needs none");
    });

    it("the spec is read from the current directory only", async () => {
      writeSpec("echo");
      const child = path.join(workspace, "child");
      mkdirSync(child);
      expect((await run([], {}, child)).out.split("\n")).toContain(TODAY_CONNECTION_ROW);
    });
  });

  describe("guard: everything else keeps its bytes", () => {
    it("a plain directory: the registry ids, the rows and the footer are today's", async () => {
      expect(ids()).toEqual([...DOCTOR_CHECK_IDS]);
      const { code, out } = await run([]);
      expect(code).toBe(0);
      const lines = out.split("\n");
      expect(lines).toContain(TODAY_CONNECTION_ROW);
      expect(lines).toContain("    ✓ user config · none — defaults apply");
      expect(lines.indexOf("    ✓ user config · none — defaults apply")).toBe(lines.length - 4);
      expect(lines.slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
    });

    it("the chat-backend echo trap still warns in an echo-model project with an echo chat pin", async () => {
      writeSpec("echo");
      mkdirSync(path.join(workspace, ".omega"), { recursive: true });
      writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ backend: "echo" }), "utf8");
      const { out } = await run([]);
      expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 2 warnings: AI connection, chat default model. Next: omega login", ""]);
    });
  });
});
