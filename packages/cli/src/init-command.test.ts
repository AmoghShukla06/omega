import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isGeneratedArtifactStamped, planOmegaSchemaMigration, validateAgentSpec } from "@omega/core";
import { describe, expect, it } from "vitest";
import { initCommand, type InitCommandResult } from "./init-command.js";

const execFileAsync = promisify(execFile);

describe("init CLI command", () => {
  it("scaffolds a runnable Omega agent project with proof artifacts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-cli-"));
    try {
      const target = path.join(tmp, "local-operator");

      const initialized = await runInitCommand([
        target,
        "--name",
        "Local Operator",
        "--brief",
        "Build a local operator that can preserve context and run a proof loop.",
        "--json"
      ]);

      expect(initialized.code).toBe(0);
      expect(initialized.output).toMatchObject({
        action: "init",
        agentId: "local-operator",
        category: "enterprise",
        frameworkCheck: {
          passed: true,
          errors: 0
        }
      });
      expect(initialized.output.signals).toContain("governed");
      expect(initialized.output.tools).toEqual(expect.arrayContaining(["approval_request"]));
      expect(initialized.output.guardrails).toContain("approval-for-external-actions");
      expect(initialized.output.firstRun).toMatchObject({
        score: expect.any(Number)
      });
      expect(initialized.output.firstRun.items.map((item) => item.id)).toEqual([
        "model-credential",
        "sandbox-posture",
        "trace-path",
        "proof-gates",
        "release-packet"
      ]);
      expect(initialized.output.firstRun.lifecycle?.map((stage) => stage.id)).toEqual([
        "create",
        "connect",
        "prove",
        "operate",
        "learn",
        "ship"
      ]);
      expect(initialized.output.files).toEqual(expect.arrayContaining([
        "omega.agent.json",
        "omega.workflow.json",
        "omega.blueprint.json",
        "omega.eval.json",
        "omega.simulation.json",
        ".omega/first-run.json",
        ".omega/first-run-evidence.json",
        "quickstart.ts",
        "tools.ts",
        "scripts/check-scaffold.ts",
        "tsconfig.json",
        "AGENTS.md",
        ".omega/framework/local-operator/omega.framework.json"
      ]));

      const agent = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"));
      expect(validateAgentSpec(agent).ok).toBe(true);
      expect(agent).toMatchObject({
        id: "local-operator",
        model: "echo",
        memory: {
          enabled: true
        },
        learning: {
          mode: "supervised"
        },
        sandbox: {
          mode: "local"
        }
      });
      expect(agent.tools).toEqual(expect.arrayContaining(["approval_request"]));
      expect(agent.guardrails.map((guardrail: { readonly id: string }) => guardrail.id)).toContain("approval-for-external-actions");
      expect(agent.metadata.omegaBuilderBrief).toBeTruthy();
      expect(agent.metadata.omegaInit).toMatchObject({
        source: "omega init",
        sandboxMode: "local"
      });
      const workflow = JSON.parse(await readFile(path.join(target, "omega.workflow.json"), "utf8"));
      expect(workflow.nodes.map((node: { readonly kind: string }) => node.kind)).toEqual(["input", "agent", "approval", "output"]);
      const firstRun = JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8"));
      expect(firstRun.score).toBe(initialized.output.firstRun.score);
      expect(firstRun.lifecycle.find((stage: { readonly id: string }) => stage.id === "create")).toMatchObject({
        owner: "Builder",
        objective: "Turn intent into a governed spec, topology, and executable workflow.",
        itemIds: ["trace-path"]
      });
      expect(firstRun.items.find((item: { readonly id: string }) => item.id === "sandbox-posture")).toMatchObject({
        kind: "sandbox",
        status: "ready"
      });
      expect(firstRun.commands).toEqual(expect.arrayContaining([
        "omega workflow run omega.workflow.json --input \"hello\" --stream --json",
        "omega release create --spec omega.agent.json --policy development --store .omega/releases.json --json"
      ]));
      const firstRunEvidence = JSON.parse(await readFile(path.join(target, ".omega/first-run-evidence.json"), "utf8"));
      expect(firstRunEvidence).toMatchObject({
        availableSecrets: [],
        receipts: {
          workflowRun: false,
          evalResult: false,
          simulationResult: false,
          release: false
        }
      });
      const evalSuite = JSON.parse(await readFile(path.join(target, "omega.eval.json"), "utf8"));
      expect(evalSuite.cases.map((evalCase: { readonly id: string }) => evalCase.id)).toEqual(expect.arrayContaining([
        "brief-readiness",
        "capability-boundary",
        "proof-lifecycle",
        "learning-loop",
        "approval-rehearsal"
      ]));
      expect(evalSuite.cases.every((evalCase: { readonly judges?: readonly unknown[] }) => Array.isArray(evalCase.judges))).toBe(true);
      const simulation = JSON.parse(await readFile(path.join(target, "omega.simulation.json"), "utf8"));
      expect(simulation.turns.map((turn: { readonly id: string }) => turn.id)).toEqual(expect.arrayContaining([
        "readiness",
        "proof-review",
        "learning-review",
        "approval-block"
      ]));
      const quickstart = await readFile(path.join(target, "quickstart.ts"), "utf8");
      expect(quickstart).toContain("new EchoModelProvider()");
      expect(quickstart).toContain("new ToolRegistry()");
      expect(quickstart).toContain("scaffoldTools");
      expect(quickstart).toContain("for (const tool of scaffoldTools)");
      // RC walk R4: after `pnpm start` prints the reply, the next step is named on stderr, so stdout stays the reply only.
      expect(quickstart.endsWith(
        'console.log(output.content);\nconsole.error("Next: omega dev opens Studio, where you can run this agent and see each step.");\n'
      )).toBe(true);
      expect(quickstart.split("console.log(").length).toBe(2);
      const tools = await readFile(path.join(target, "tools.ts"), "utf8");
      expect(tools).toContain('name: "approval_request"');
      expect(tools).toContain('mode: "always"');
      const scaffoldCheck = await readFile(path.join(target, "scripts/check-scaffold.ts"), "utf8");
      expect(scaffoldCheck).toContain("Scaffold capability stubs are still present");
      expect(scaffoldCheck).toContain("replaceBeforeProduction: true");
      expect(scaffoldCheck).toContain("omega-init-scaffold");
      expect(scaffoldCheck).toContain("OMEGA_ALLOW_SCAFFOLD_TOOLS");
      await expect(execFileAsync(process.execPath, ["scripts/check-scaffold.ts"], { cwd: target })).rejects.toMatchObject({
        code: 1
      });
      const allowedCheck = await execFileAsync(process.execPath, ["scripts/check-scaffold.ts"], {
        cwd: target,
        env: { ...process.env, OMEGA_ALLOW_SCAFFOLD_TOOLS: "1" }
      });
      expect(allowedCheck.stdout).toContain("No blocking scaffold tool markers found.");
      const packageJson = JSON.parse(await readFile(path.join(target, "package.json"), "utf8"));
      expect(packageJson.scripts.typecheck).toBe("tsc --noEmit");
      expect(packageJson.scripts["check:scaffold"]).toBe("tsx scripts/check-scaffold.ts");
      expect(packageJson.scripts.prepack).toBe("pnpm check:scaffold");
      // Windows: the bundle's own path. cmd.exe never expands a `*` (or `?`), so no script may hold one.
      expect(packageJson.scripts.framework).toBe("omega framework check .omega/framework/local-operator/omega.framework.json --json");
      expect(Object.entries(packageJson.scripts).filter(([, script]) => /[*?]/u.test(String(script)))).toEqual([]);
      expect(packageJson.dependencies["@omega/core"]).toMatch(/^(link:|workspace:\*)/);
      expect(packageJson.devDependencies["@types/node"]).toBeTruthy();
      const manifest = JSON.parse(await readFile(path.join(target, ".omega/framework/local-operator/omega.framework.json"), "utf8"));
      expect(manifest).toMatchObject({
        id: "local-operator-framework"
      });
      const gitignore = await readFile(path.join(target, ".gitignore"), "utf8");
      // Fail-closed: the whole .omega/ dir is ignored so chat transcripts + runtime
      // state never get committed, but the scaffold's project files stay committable.
      expect(gitignore).toContain(".omega/*");
      expect(gitignore).toContain("!.omega/first-run.json");
      expect(gitignore).toContain("!.omega/first-run-evidence.json");
      expect(gitignore).toContain("!.omega/framework/");
      // The transcript store must not be re-included by any negation.
      expect(gitignore).not.toContain("!.omega/chat-sessions.json");
      const readme = await readFile(path.join(target, "README.md"), "utf8");
      expect(readme).toContain(".omega/first-run.json");
      expect(readme).toContain("First Run Posture");
      expect(readme).toContain("Lifecycle Workplan");
      const agents = await readFile(path.join(target, "AGENTS.md"), "utf8");
      expect(agents).toContain("First Run Posture");
      expect(agents).toContain("Lifecycle Workplan");
      // the scaffold explains the guardrail it declares without a check (runs report it `unenforced` and go on).
      const approvalLine = agents.split("\n").find((line) => line.startsWith("- approval-for-external-actions:"));
      expect(approvalLine).toContain("no check attached: each run reports it `unenforced` and goes on");
      expect(approvalLine).toContain("tool approval policies and workflow approval steps gate these actions");
      const secretsLine = agents.split("\n").find((line) => line.startsWith("- no-secrets:"));
      expect(secretsLine).not.toContain("no check attached");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite an initialized project without force", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-overwrite-"));
    try {
      const target = path.join(tmp, "starter");
      await runInitCommand([target, "--json"]);

      await expect(initCommand([target, "--json"], captureIo())).rejects.toThrow("would overwrite existing files");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("can preserve the compiler-selected sandbox and category for richer brief projects", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-brief-"));
    try {
      const target = path.join(tmp, "rfp-agent");

      const initialized = await runInitCommand([
        target,
        "--name",
        "RFP Agent",
        "--brief",
        "Build an RFP response agent that reads PDFs, analyzes pricing tables, drafts proposal answers, and requires approval before sending.",
        "--category",
        "enterprise",
        "--sandbox",
        "auto",
        "--json"
      ]);

      expect(initialized.code).toBe(0);
      expect(initialized.output).toMatchObject({
        agentId: "rfp-agent",
        category: "enterprise",
        frameworkCheck: { passed: true }
      });
      expect(initialized.output.signals).toEqual(expect.arrayContaining(["document", "data", "governed"]));
      expect(initialized.output.tools).toEqual(expect.arrayContaining([
        "document_search",
        "extract_pdf",
        "draft_response",
        "analyze_table",
        "approval_request"
      ]));
      expect(initialized.output.firstRun.items.find((item) => item.id === "sandbox-posture")?.detail).toContain("docker workspace");

      const agent = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"));
      expect(validateAgentSpec(agent).ok).toBe(true);
      expect(agent.name).toBe("RFP Agent");
      expect(agent.sandbox).toMatchObject({
        mode: "docker",
        image: "omega-agent-sandbox:latest"
      });
      expect(agent.memory.contextBudget).toBeGreaterThanOrEqual(1600);
      expect(agent.learning.reviewRequiredFor).toEqual(expect.arrayContaining(["legal", "approval", "external-action"]));
      const tools = await readFile(path.join(target, "tools.ts"), "utf8");
      expect(tools).toContain('name: "document_search"');
      expect(tools).toContain('name: "analyze_table"');
      expect(tools).toContain('replaceBeforeProduction: true');
      const workflow = JSON.parse(await readFile(path.join(target, "omega.workflow.json"), "utf8"));
      expect(workflow.nodes.map((node: { readonly kind: string }) => node.kind)).toEqual(["input", "agent", "approval", "output"]);
      const envExample = await readFile(path.join(target, ".env.example"), "utf8");
      expect(envExample).toContain("OMEGA_TOOL_DOCUMENT_SEARCH_SOURCE=");
      expect(envExample).toContain("OMEGA_TOOL_ANALYZE_TABLE_APPROVAL=review");
      const firstRun = JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8"));
      expect(firstRun.items.find((item: { readonly id: string }) => item.id === "sandbox-posture")?.detail).toContain("docker workspace");
      const evalSuite = JSON.parse(await readFile(path.join(target, "omega.eval.json"), "utf8"));
      expect(evalSuite.cases.map((evalCase: { readonly id: string }) => evalCase.id)).toEqual(expect.arrayContaining([
        "source-grounding",
        "approval-rehearsal",
        "proof-lifecycle"
      ]));
      const simulation = JSON.parse(await readFile(path.join(target, "omega.simulation.json"), "utf8"));
      expect(simulation.turns.map((turn: { readonly id: string }) => turn.id)).toContain("evidence-challenge");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stamps every generated artifact with the current schema version (OMEGA-QA-016)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-schema-"));
    try {
      const target = path.join(tmp, "qa-agent");
      const initialized = await runInitCommand([
        target,
        "--id",
        "qa-agent",
        "--brief",
        "Review release readiness and support ticket triage with approval",
        "--sandbox",
        "local",
        "--json"
      ]);
      expect(initialized.code).toBe(0);

      const artifacts = [
        ["agent_spec", "omega.agent.json"],
        ["workflow", "omega.workflow.json"],
        ["eval_suite", "omega.eval.json"],
        ["simulation_scenario", "omega.simulation.json"],
        ["framework_bundle", ".omega/framework/qa-agent/omega.framework.json"]
      ] as const;

      for (const [kind, file] of artifacts) {
        const document = JSON.parse(await readFile(path.join(target, file), "utf8")) as unknown;
        expect(isGeneratedArtifactStamped(document, kind), `${file} is stamped`).toBe(true);
        const plan = planOmegaSchemaMigration({ artifactKind: kind, document });
        expect(plan.status, `${file} migration status`).toBe("current");
        expect(plan.requiredGates, `${file} required gates`).toEqual([]);
      }

      const agent = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"));
      expect(validateAgentSpec(agent).ok).toBe(true);
      expect(initialized.output.frameworkCheck).toMatchObject({ passed: true, errors: 0 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("`init <dir> --help`, `init --dir <dir> -h` and bare `init -h` print usage and write nothing (CLI-AL-03)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-help-"));
    const previousCwd = process.cwd();
    try {
      process.chdir(tmp);
      for (const args of [
        [path.join(tmp, "helpdemo"), "--help"],
        ["--dir", path.join(tmp, "dir-help"), "-h"],
        ["-h"]
      ]) {
        const io = captureIo();
        const code = await initCommand(args, io);
        expect(code, args.join(" ")).toBe(0);
        expect(io.stdoutText, args.join(" ")).toContain("omega init [dir]");
        expect(io.stdoutText, args.join(" ")).not.toContain("Omega project initialized");
        expect(io.stdoutText, args.join(" ")).not.toMatch(/^Created /mu);
      }
      // Pre-fix each call scaffolded ~25 files (into helpdemo/, dir-help/ and ./-h respectively).
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      process.chdir(previousCwd);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a switch never swallows the directory, and an unknown option, a missing value or a second directory is refused before any write (DX-01)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-args-"));
    const previousCwd = process.cwd();
    try {
      process.chdir(tmp);
      // Pre-fix `--force my-agent` dropped my-agent, scaffolded the CURRENT directory and, under --force,
      // overwrote its files; `--naem greeter` dropped greeter the same way.
      const forced = captureIo();
      expect(await initCommand(["--force", "my-agent", "--json"], forced)).toBe(0);
      expect(await readdir(tmp)).toEqual(["my-agent"]);
      expect(await readdir(path.join(tmp, "my-agent"))).toContain("package.json");
      // An empty --dir once resolved to the current directory, where --force overwrote existing files.
      for (const args of [["--naem", "greeter"], ["greeter", "--nmae", "Greeter"], ["one", "two"], ["--name"], ["--json=yes", "greeter"], ["--dir", "elsewhere", "--bogus"],
        ["--force", "my-agent", "--dir="], ["--force", "my-agent", "--dir", ""], ["--force", "--name=", "my-agent"]]) {
        await expect(initCommand(args, captureIo()), args.join(" ")).rejects.toThrow(/Nothing was written/);
      }
      expect(await readdir(tmp)).toEqual(["my-agent"]);
    } finally {
      process.chdir(previousCwd);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("scaffolds `--sandbox remote` with a provider that validates, and refuses a bad provider before writing anything", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-remote-"));
    try {
      const target = path.join(tmp, "remote-agent");
      await expect(initCommand([target, "--sandbox", "remote", "--sandbox-provider", "nope"], captureIo())).rejects.toThrow(/Invalid --sandbox-provider/);
      await expect(initCommand([target, "--sandbox", "local", "--sandbox-provider", "e2b"], captureIo())).rejects.toThrow(/only with --sandbox remote/);
      expect(await readdir(tmp)).toEqual([]);

      expect(await initCommand([target, "--sandbox", "remote", "--sandbox-provider", "daytona", "--model", "echo"], captureIo())).toBe(0);
      const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as { sandbox: Record<string, unknown> };
      expect(spec.sandbox).toMatchObject({ mode: "remote", provider: "daytona", network: "full" });
      expect(validateAgentSpec(spec).ok).toBe(true);

      const usage = captureIo();
      expect(await initCommand(["--help"], usage)).toBe(0);
      expect(usage.stdoutText).toContain("--sandbox-provider e2b|daytona");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("local, docker and none sandboxes still scaffold exactly as before", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-sandboxes-"));
    try {
      for (const mode of ["local", "docker", "none"] as const) {
        const target = path.join(tmp, `agent-${mode}`);
        const initialized = await runInitCommand([target, "--sandbox", mode, "--json"]);
        expect(initialized.code, mode).toBe(0);
        const agent = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"));
        expect(agent.sandbox.mode, mode).toBe(mode);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints a human summary whose next commands are all public ones (punch R8)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-human-"));
    try {
      const io = captureIo();
      const code = await initCommand([path.join(tmp, "my-agent")], io);
      expect(code).toBe(0);
      const text = io.stdoutText;
      // P2 wording: the template moved off the Created line onto its own Template line, right under it.
      expect(text).toMatch(/^Created \S+ in .* \(\d+ files, echo model\)\.$/mu);
      expect(text).not.toContain("enterprise template");
      const lines = text.split("\n");
      expect(lines[1]).toBe("Template: enterprise (--category), a support agent whose workflow asks for your approval.");
      // The smaller starter is a command into a folder next to the new one, relative to where init ran.
      // A folder more than one level out of the current one is printed as its absolute path, not as ../../../../tmp/...
      const relativeDir = path.relative(process.cwd(), `${path.join(tmp, "my-agent")}-py`);
      const smallerDir = relativeDir.startsWith(`..${path.sep}..`) ? `${path.join(tmp, "my-agent")}-py` : relativeDir;
      const smallerPath = smallerDir.startsWith("-") ? `./${smallerDir}` : smallerDir;
      const smallerWord = /^[A-Za-z0-9_./:@%+][A-Za-z0-9_./:=@%+-]*$/u.test(smallerPath) ? smallerPath : `'${smallerPath.replace(/'/g, "'\\''")}'`;
      expect(lines[2]).toBe(`Smaller, in Python (6 files): omega init ${smallerWord} --template langgraph-python`);
      // Next: follows, after the Not portable line where this checkout is linked.
      expect(lines.indexOf("Next:")).toBe(lines[3]?.startsWith("Not portable: ") ? 4 : 3);
      // The injected pnpm matches the pin, so the install line only says the notices are safe to ignore, with no corepack step.
      expect(text).toContain("\n  pnpm install        its build-script notices are safe to ignore\n");
      expect(text).not.toContain("corepack");
      expect(text).not.toContain("newer-pnpm");
      expect(text).not.toContain("npm install -g");
      // "3 of 5 ready (82%)" read as a wrong fraction (82% is a weighted score), so the line counts and names no score;
      // walk 2 S2: what is to review or blocked is in `omega first-run status`, the one command the line names.
      // RC walk E1: the count, what is not ready yet and where the details are, on one short line.
      expect(text).toMatch(/^Checks: \d of \d deploy checks ready( \(needed only before you deploy, not to try the agent\))?\. Details: omega first-run status$/mu);
      expect(text).not.toContain("launch checks");
      expect(text).not.toContain("not yet:");
      expect(lines.filter((entry) => entry.length > 0).at(-1)).toMatch(/^Checks: /u);
      expect(text).not.toMatch(/^Checks:.*%/mu);
      const next = text.slice(text.indexOf("Next:\n"), text.indexOf("\nSandbox: "));
      expect(next).toContain("omega run --spec omega.agent.json --input \"hello\"");
      expect(next).not.toContain("omega first-run");
      expect(text.trim().startsWith("{")).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("puts a corepack step right before the install line where the user's pnpm has another major than the pin, or is missing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-pnpm-"));
    try {
      const cases: readonly (readonly [string | null | undefined, string])[] = [
        ["9.15.0", "  corepack enable     needs pnpm 10.12.1, found 9.15.0 (no corepack? see the pnpm step in the Installation guide)"],
        [null, "  corepack enable     needs pnpm 10.12.1, no pnpm found (no corepack? see the pnpm step in the Installation guide)"]
      ];
      for (const [found, corepack] of cases) {
        let stdoutText = "";
        const io = {
          stdout: { write: (chunk: string) => { stdoutText += chunk; } },
          sandboxNetworkHost: LOCAL_NONE_HOLDS,
          pnpmVersion: () => found
        };
        expect(await initCommand([path.join(tmp, `agent-${String(found)}`)], io), String(found)).toBe(0);
        const lines = stdoutText.split("\n");
        const install = lines.indexOf("  pnpm install        its build-script notices are safe to ignore");
        expect(install, stdoutText).toBeGreaterThan(0);
        expect(lines[install - 1], String(found)).toBe(corepack);
        expect(lines.filter((line) => line.includes("corepack enable"))).toHaveLength(1);
        expect(stdoutText).not.toContain("newer-pnpm");
        expect(stdoutText).not.toContain("npm install -g");
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runInitCommand(args: readonly string[]): Promise<{
  readonly code: number;
  readonly output: InitCommandResult;
}> {
  const io = captureIo();
  const code = await initCommand(args, io);
  return {
    code,
    output: JSON.parse(io.stdoutText) as InitCommandResult
  };
}

/**
 * These cases are about the scaffold, not the host: each runs on a simulated host where a local sandbox holds
 * network "none", so the default project is the local one on every machine. Hosts that cannot hold it are
 * init-sandbox-host.test.ts's.
 */
const LOCAL_NONE_HOLDS = { platform: "darwin" as const, hasExecutable: () => true };

function captureIo(): {
  readonly stdoutText: string;
  readonly stdout: { write(chunk: string): void };
  readonly sandboxNetworkHost: typeof LOCAL_NONE_HOLDS;
  readonly pnpmVersion: () => string;
} {
  let stdoutText = "";
  return {
    get stdoutText() {
      return stdoutText;
    },
    stdout: {
      write(chunk: string) {
        stdoutText += chunk;
      }
    },
    sandboxNetworkHost: LOCAL_NONE_HOLDS,
    // The pinned pnpm, so no test here depends on (or runs) the machine's own pnpm.
    pnpmVersion: () => "10.12.1"
  };
}
