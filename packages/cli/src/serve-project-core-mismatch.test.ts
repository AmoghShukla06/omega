// `omega serve` when the project carries its own @omega/core that is not the core this omega runs (ready bar S4, part b).
// Studio's project-core refusal (module-scope.ts) stays a catch-all inside the worker; it is not loosened. After that
// refusal the CLI reads the project's node_modules/@omega/core (its manifest version and whether it lives in an Omega
// checkout) and throws a refusal envelope { kind, code, cause, next } with code SERVE_PROJECT_CORE_MISMATCH. The cause
// names the two cores by version, not by path; next is the command that serves the project: the omega of the checkout
// the project links, with the same serve arguments. The worker's refusal is injected as the parent receives it
// (worker/ipc.ts StudioIpcRemoteError fields), as serve-command.refusal.test.ts does. Names are synthetic.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";

const injected = vi.hoisted(() => ({ refusal: undefined as Error | undefined }));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return {
    ...actual,
    startAgentServer: async (options: Parameters<typeof actual.startAgentServer>[0]) => {
      if (injected.refusal !== undefined) throw injected.refusal;
      return actual.startAgentServer(options);
    }
  };
});
const { serveCommand } = await import("./serve-command.js");
const { serveProjectCoreRefusal, STUDIO_PROJECT_CORE_REFUSAL } = await import("./serve-project-core.js");

const LINE = "omega serve: the server did not start, so nothing is being served (the reason is below).";
const CHECKOUT_CORE = realpathSync(fileURLToPath(new URL("../../core", import.meta.url)));
const SERVING_CORE_VERSION = (JSON.parse(readFileSync(path.join(CHECKOUT_CORE, "package.json"), "utf8")) as { readonly version: string }).version;
const dirs: string[] = [];
afterEach(() => { injected.refusal = undefined; vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function remoteShaped(): Error {
  return Object.assign(new Error(STUDIO_PROJECT_CORE_REFUSAL), { name: "ModuleScopeError", code: "ERR_OMEGA_MODULE_SCOPE", status: undefined, details: undefined });
}

/** An Omega checkout shape (pnpm-workspace.yaml, packages/core named @omega/core, a built packages/cli) with its core at `version`. */
function otherCheckout(root: string, version: string): string {
  mkdirSync(path.join(root, "packages", "core"), { recursive: true });
  mkdirSync(path.join(root, "packages", "cli", "dist"), { recursive: true });
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  writeFileSync(path.join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", version, type: "module" }));
  writeFileSync(path.join(root, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli", version }));
  writeFileSync(path.join(root, "packages", "cli", "dist", "index.js"), "");
  return root;
}

/** A project as `omega init` writes it from a checkout, after its `pnpm install`: node_modules/@omega/core links `core`. */
function linkedProject(base: string, core: string): string {
  const project = path.join(base, "demo");
  mkdirSync(path.join(project, "node_modules", "@omega"), { recursive: true });
  writeFileSync(path.join(project, "omega.agent.json"), JSON.stringify({ id: "sample-agent", name: "Sample Agent", instructions: "Answer briefly.", model: "echo" }));
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "demo", private: true, type: "module", dependencies: { "@omega/core": `link:${core}` } }));
  symlinkSync(path.relative(path.join(project, "node_modules", "@omega"), core), path.join(project, "node_modules", "@omega", "core"));
  return project;
}

describe("omega serve: a project whose own @omega/core is not the core this omega runs", () => {
  it("throws the refusal envelope: kind setup, code SERVE_PROJECT_CORE_MISMATCH, both core versions in the cause and the checkout's omega in next", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-core-"))); dirs.push(base);
    const checkout = otherCheckout(path.join(base, "other-omega"), "9.8.7");
    const project = linkedProject(base, path.join(checkout, "packages", "core"));
    vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
    injected.refusal = remoteShaped();
    const args = ["--project", project, "--port", "0", "--store", path.join(project, "serve.sqlite")];
    const errors: string[] = [], printed: string[] = [];
    let thrown: unknown;
    try { await serveCommand(args, { print: (line) => printed.push(line), printError: (line) => errors.push(line) }); }
    catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBe(injected.refusal);
    const refusal = thrown as Error & Record<string, unknown>;
    expect({ kind: refusal["kind"], code: refusal["code"] }).toEqual({ kind: "setup", code: "SERVE_PROJECT_CORE_MISMATCH" });
    const cause = String(refusal["cause"]);
    // Both cores, by version: the project's and the one this omega runs. No path of either.
    expect(cause).toContain("@omega/core 9.8.7");
    expect(cause).toContain(`@omega/core ${SERVING_CORE_VERSION}`);
    expect(cause).not.toContain(base);
    expect(cause).not.toContain(CHECKOUT_CORE);
    // The command that serves this project: the linked checkout's own omega, with the same serve arguments.
    expect(refusal["next"]).toBe(`node ${path.join(checkout, "packages", "cli", "dist", "index.js")} serve ${args.join(" ")}`);
    // The printed message carries the same three fields, under Studio's own refusal sentence.
    expect(refusal.message.split("\n")).toEqual([
      STUDIO_PROJECT_CORE_REFUSAL,
      "omega serve refused this project: SERVE_PROJECT_CORE_MISMATCH (setup)",
      `  cause  ${cause}`,
      `  next   ${String(refusal["next"])}`
    ]);
    expect(errors).toEqual([LINE]);
    expect(printed).toEqual([]);
  });
  it("a project whose @omega/core links the core this omega runs keeps Studio's refusal as it is (re-thrown, same object)", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-core-same-"))); dirs.push(base);
    const project = linkedProject(base, CHECKOUT_CORE);
    vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
    injected.refusal = remoteShaped();
    const errors: string[] = [];
    let thrown: unknown;
    try { await serveCommand(["--project", project, "--port", "0", "--store", path.join(project, "serve.sqlite")], { print: () => undefined, printError: (line) => errors.push(line) }); }
    catch (error) { thrown = error; }
    expect(thrown).toBe(injected.refusal);
    expect(errors).toEqual([LINE]);
  });

  it("an installed omega (the bundle) names the core built into it, and for a copy that links no built clone, next removes the copy", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-core-bundle-"))); dirs.push(base);
    const bundle = path.join(base, "prefix", "lib", "node_modules", "@omega", "cli");
    mkdirSync(path.join(bundle, "chunks"), { recursive: true });
    writeFileSync(path.join(bundle, "package.json"), JSON.stringify({ name: "@omega/cli", version: "3.4.5", bin: { omega: "./omega-launch.cjs" } }));
    const copy = path.join(base, "copied-core");
    mkdirSync(copy, { recursive: true });
    writeFileSync(path.join(copy, "package.json"), JSON.stringify({ name: "@omega/core", version: "9.8.7" }));
    const project = linkedProject(base, copy);
    const refusal = serveProjectCoreRefusal(STUDIO_PROJECT_CORE_REFUSAL, project, ["--port", "0"], path.join(bundle, "chunks"));
    expect(refusal?.envelope()).toEqual({
      kind: "setup", code: "SERVE_PROJECT_CORE_MISMATCH",
      cause: "this project's @omega/core 9.8.7 (a link) is not the core this omega runs (the @omega/core built into omega 3.4.5, installed); " +
        "Studio loads only the core of the omega that serves the project, so it refused the project's copy.",
      next: `pnpm --dir ${project} remove @omega/core && omega serve --port 0`,
      docs: "https://docs.futureagi.com/docs/omega/reference/cli/serve#project-core-mismatch", retryable: false
    });
  });

  it("another module-scope refusal (same code, another sentence) is re-thrown as the same object, even with a project copy of @omega/core", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-core-other-"))); dirs.push(base);
    const checkout = otherCheckout(path.join(base, "other-omega"), "9.8.7");
    const project = linkedProject(base, path.join(checkout, "packages", "core"));
    vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
    injected.refusal = Object.assign(new Error("Studio refused project-core entry admission."), { name: "ProjectCoreAdmissionError", code: "ERR_OMEGA_MODULE_SCOPE" });
    let thrown: unknown;
    try { await serveCommand(["--project", project, "--port", "0", "--store", path.join(project, "serve.sqlite")], { print: () => undefined, printError: () => undefined }); }
    catch (error) { thrown = error; }
    expect(thrown).toBe(injected.refusal);
  });

  it("next shows a placeholder for the --run-store-url value, and a checkout-shaped folder inside the project is not offered as a command", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-core-inside-"))); dirs.push(base);
    const project = path.join(base, "demo");
    const inside = otherCheckout(path.join(project, "vendor", "omega"), "9.8.7");
    linkedProject(base, path.join(inside, "packages", "core"));
    const refusal = serveProjectCoreRefusal(STUDIO_PROJECT_CORE_REFUSAL, project,
      ["--run-store-url", "postgres://user:secret-value@db:5432/app?sslmode=disable", "--run-store-url=postgres://user:secret-value@db/app"]);
    expect(refusal?.cause).toContain("@omega/core 9.8.7 (a link)");
    expect(refusal?.next).toBe(`pnpm --dir ${project} add @omega/core@link:${CHECKOUT_CORE} && node ${path.join(path.dirname(CHECKOUT_CORE), "cli", "dist", "index.js")} serve --run-store-url '<run store URL>' '--run-store-url=<run store URL>'`);
    expect(refusal?.message).not.toContain("secret-value");
  });
});
