import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  createSandbox, registerRemoteSandboxProvider, resetRemoteSandboxProvidersForTests,
  OMEGA_PUBLISHED_CORE_PACKAGE, type AgentSpec, type SandboxPolicy
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { initCommand } from "./init-command.js";
import { scaffoldDependencyPlan } from "./scaffold-dependencies.js";

vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-remote-bootstrap-")));
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
  resetRemoteSandboxProvidersForTests();
});
afterEach(() => {
  resetRemoteSandboxProvidersForTests();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function packageAt(dir: string, name: string, dependencies: Record<string, string> = {}): string {
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.2.3", dependencies }));
  writeFileSync(path.join(dir, "dist", "index.js"), "export {};\n");
  return realpathSync(dir);
}

function localOrigin(kind: "checkout" | "runtime-image"): {
  origin: CliOrigin; fromDir: string; coreDir: string; hostedDir: string; memoryDir: string;
} {
  const base = path.join(root, kind);
  const fromDir = kind === "checkout" ? path.join(base, "packages", "cli", "dist") : path.join(base, "dist");
  mkdirSync(fromDir, { recursive: true });
  const coreDir = packageAt(kind === "checkout" ? path.join(base, "packages", "core") : path.join(base, "node_modules", "@omega", "core"), "@omega/core", { "@omega/memory": kind === "checkout" ? "workspace:*" : "1.2.3" });
  const hostedDir = packageAt(kind === "checkout" ? path.join(base, "packages", "sandbox-hosted-provider") : path.join(base, "node_modules", "@omega", "sandbox-hosted-provider"), "@omega/sandbox-hosted-provider", { "@omega/core": kind === "checkout" ? "workspace:*" : "1.2.3", "@omega/hosted-helper": "workspace:*" });
  const memoryDir = packageAt(path.join(base, "node_modules", "@omega", "memory"), "@omega/memory");
  packageAt(path.join(base, "node_modules", "@omega", "hosted-helper"), "@omega/hosted-helper");
  return { origin: { kind, root: base, coreDir }, fromDir, coreDir, hostedDir, memoryDir };
}

function publishedOrigin(kind: "release" | "bundle"): CliOrigin {
  return kind === "release"
    ? { kind, identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } }
    : { kind, version: "1.2.3", manifestDir: root };
}

function publicPackages(kind: "release" | "bundle"): { core: string; hosted: string } {
  return kind === "release"
    ? { core: "@synthetic/omega-core", hosted: "@synthetic/omega-sandbox-hosted-provider" }
    : { core: OMEGA_PUBLISHED_CORE_PACKAGE, hosted: "@future-agi/omega-sandbox-hosted-provider" };
}

describe("J21-001 standalone remote quickstart", () => {
  for (const kind of ["release", "bundle", "checkout"] as const) {
    it.each(["e2b", "daytona"])(`${kind}: generated start registers %s before reaching the remote factory`, async (provider) => {
      const local = kind === "checkout" ? localOrigin(kind) : undefined;
      const origin = kind === "checkout" ? local!.origin : publishedOrigin(kind);
      const names = kind === "checkout" ? { core: "@omega/core", hosted: "@omega/sandbox-hosted-provider" } : publicPackages(kind);
      vi.mocked(detectCliOrigin).mockReturnValue(origin);
      // A release or bundle CLI refuses init without an explicit pin until packages are published; its own version keeps the same scaffold.
      if (kind !== "checkout") vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "1.2.3");
      const target = path.join(root, "project");
      expect(await initCommand([target, "--id", "remote-demo", "--model", "echo", "--sandbox", "remote", "--sandbox-provider", provider], {
        stdout: { write: () => undefined }, stderr: { write: () => undefined }, pnpmVersion: () => "10.12.1"
      })).toBe(0);
      const spec = JSON.parse(readFileSync(path.join(target, "omega.agent.json"), "utf8")) as AgentSpec;
      const source = readFileSync(path.join(target, "quickstart.ts"), "utf8");
      const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as { dependencies: Record<string, string> };

      // Execute the generated entrypoint against real core registry/dispatch and synthetic vendor factories.
      // No CLI registration, account, HTTP, Docker or host command can rescue a missing bootstrap.
      const run = vi.fn(async () => ({ exitCode: 0, stdout: "synthetic-node\n", stderr: "", timedOut: false }));
      const factory = vi.fn((_policy: SandboxPolicy) => ({
        mode: "remote" as const, run,
        readFile: async () => "", writeFile: async () => undefined, listFiles: async () => []
      }));
      const register = vi.fn(() => {
        registerRemoteSandboxProvider("e2b", factory);
        registerRemoteSandboxProvider("daytona", factory);
      });
      class Registry { register(): this { return this; } }
      class Runtime {
        async run(agent: AgentSpec): Promise<{ content: string }> {
          const result = await createSandbox(agent.sandbox).run({ command: "node", args: ["--version"] });
          return { content: result.stdout };
        }
      }
      const log = vi.fn();
      const error = vi.fn();
      const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
      const execution = runInNewContext(`(async () => {\n${js}\n})()`, {
        exports: {}, console: { log, error },
        require(id: string): unknown {
          if (id === names.core) return { EchoModelProvider: class {}, OmegaRuntime: Runtime, ProviderRegistry: Registry, SkillRegistry: Registry, ToolRegistry: Registry };
          if (id === names.hosted) return { registerHostedSandboxProviders: register };
          if (id === "./omega.agent.json") return { default: spec };
          if (id === "./tools.js") return { scaffoldTools: [] };
          if (id === "./skills.js") return { scaffoldSkills: [] };
          throw new Error(`Unexpected generated import: ${id}`);
        }
      }) as Promise<void>;
      await expect(execution).resolves.toBeUndefined();
      expect(register).toHaveBeenCalledOnce();
      expect(factory).toHaveBeenCalledWith(expect.objectContaining({ mode: "remote", provider }));
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: "node", args: ["--version"] }));
      // stdout is the reply only; the next step goes to stderr (RC walk R4).
      expect(log.mock.calls).toEqual([["synthetic-node\n"]]);
      expect(error.mock.calls).toEqual([["Next: omega dev opens Studio, where you can run this agent and see each step."]]);
      expect(manifest.dependencies[names.hosted]).toBe(local === undefined ? "1.2.3" : `link:${local.hostedDir}`);
      expect(manifest.dependencies[names.core]).toBeDefined();
    });
  }

  it.each(["release", "bundle"] as const)("%s: remote dependencies keep the hosted release and share an overridden core", (kind) => {
    const names = publicPackages(kind);
    for (const override of ["2.3.4", "file:/synthetic/core-pin.tgz"]) {
      const input = { fromDir: root, origin: publishedOrigin(kind), override, includeHostedSandbox: true };
      const plan = scaffoldDependencyPlan(input);
      expect(plan.dependencies).toEqual({ [names.core]: override, [names.hosted]: "1.2.3" });
      expect(plan.overrides[names.core]).toBe(override);
      expect(JSON.stringify(plan)).not.toContain("@omega/");
    }
  });

  it.each(["checkout", "runtime-image"] as const)("%s: both dependency closures share the app's core instance", (kind) => {
    const fixture = localOrigin(kind);
    const input = { fromDir: fixture.fromDir, origin: fixture.origin, includeHostedSandbox: true };
    const plan = scaffoldDependencyPlan(input);
    expect(plan.dependencies["@omega/sandbox-hosted-provider"]).toBe(`link:${fixture.hostedDir}`);
    expect(plan.dependencies["@omega/core"]).toBe(`link:${fixture.coreDir}`);
    expect(plan.overrides["@omega/core"]).toBe(plan.dependencies["@omega/core"]);
    expect(plan.overrides["@omega/memory"]).toBe(`link:${fixture.memoryDir}`);
    expect(plan.overrides["@omega/hosted-helper"]).toMatch(/^link:/);
    expect(plan.warnings).toEqual([]);
  });

  it("keeps an explicit core override when linking the hosted package", () => {
    const fixture = localOrigin("checkout");
    const input = { fromDir: fixture.fromDir, origin: fixture.origin, includeHostedSandbox: true, override: "2.3.4" };
    const plan = scaffoldDependencyPlan(input);
    expect(plan.dependencies["@omega/core"]).toBe("2.3.4");
    expect(plan.overrides["@omega/core"]).toBe("2.3.4");
    expect(plan.dependencies["@omega/sandbox-hosted-provider"]).toBe(`link:${fixture.hostedDir}`);
    expect(plan.linksLocalCheckout).toBe(true);
  });

  it.each(["checkout", "runtime-image"] as const)("%s: missing hosted package cannot be replaced by an ancestor's copy", (kind) => {
    const fixture = localOrigin(kind);
    rmSync(fixture.hostedDir, { recursive: true, force: true });
    packageAt(path.join(root, "node_modules", "@omega", "sandbox-hosted-provider"), "@omega/sandbox-hosted-provider");
    const input = { fromDir: fixture.fromDir, origin: fixture.origin, includeHostedSandbox: true };
    expect(() => scaffoldDependencyPlan(input)).toThrow(/needs @omega\/sandbox-hosted-provider inside/);
  });

  it("does not add hosted dependencies or bootstrap to non-remote projects", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(publishedOrigin("release"));
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "1.2.3"); // the release's own version: without an explicit pin, init refuses
    const target = path.join(root, "local-project");
    await initCommand([target, "--sandbox", "none", "--model", "echo"], { stdout: { write: () => undefined }, pnpmVersion: () => "10.12.1" });
    const source = readFileSync(path.join(target, "quickstart.ts"), "utf8");
    const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8"));
    expect(manifest.dependencies).toEqual({ "@synthetic/omega-core": "1.2.3" });
    expect(source).not.toContain("registerHostedSandboxProviders");
  });
});
