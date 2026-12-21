// the project-core refusal names what was refused, why, and the fix.
// `omega init` from a source checkout prints a `pnpm install` that places a copy or link of the core in the
// project's node_modules. Served by another omega, that @omega/core is refused at the one catch in
// projectDependencyNamespaces (module-scope.ts), and the user sees only this message. The catch covers more than
// that case: a published @future-agi/omega-core copy whose files fail Studio's checks, and a node_modules Studio
// cannot walk safely. So the message states Studio's rule (the serving core, or a published copy that passes its
// checks) and that neither was confirmed, which is true on every branch, then the two ways out.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importProjectDependency, ModuleScopeError, PUBLISHED_CORE } from "./module-scope.js";
import { withProjectCoreEntries } from "./worker/project-core-entry-scope.js";

const REFUSAL = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";

const scratch: string[] = [];
afterEach(async () => { for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function project(): Promise<{ readonly root: string; readonly url: string }> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-core-refusal-copy-")));
  scratch.push(root);
  await writeFile(path.join(root, "entry.mjs"), "export const workflow = {};\n");
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
  }));
  return { root, url: pathToFileURL(path.join(root, "entry.mjs")).href };
}

async function coreDirectory(directory: string, name: string, exportsField: unknown): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ name, type: "module", exports: exportsField }));
  await writeFile(path.join(directory, "index.mjs"), "export const refusalCopyProbe = true;\n");
}

function load(root: string, url: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  // A plain native startup: no flags, so a conditional root export has a launch to be checked against.
  return withProjectCoreEntries({ kind: "project", path: root }, () => importProjectDependency(url, {
    execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: ""
  }));
}

describe("the project-core refusal says what was refused, why, and the fix", () => {
  it.each([
    ["an @omega/core link to a core that is not the serving one", async (root: string) => {
      const other = path.join(root, "other-core");
      await coreDirectory(other, "@omega/core", { ".": { import: "./index.mjs" } });
      await mkdir(path.join(root, "node_modules", "@omega"), { recursive: true });
      await symlink(other, path.join(root, "node_modules", "@omega", "core"), "dir");
    }],
    ["a published copy whose root export Studio refuses", async (root: string) => {
      await coreDirectory(path.join(root, "node_modules", PUBLISHED_CORE), PUBLISHED_CORE, { ".": { import: "../outside.mjs" } });
    }],
    ["a node_modules that is a link Studio does not walk", async (root: string) => {
      const elsewhere = path.join(root, "elsewhere");
      await mkdir(path.join(elsewhere, "left-pad"), { recursive: true });
      await symlink(elsewhere, path.join(root, "node_modules"), "dir");
    }]
  ] as const)("%s", async (_label, arrange) => {
    const { root, url } = await project();
    await arrange(root);
    const error = await load(root, url).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ModuleScopeError);
    expect((error as ModuleScopeError).code).toBe("ERR_OMEGA_MODULE_SCOPE");
    const message = (error as ModuleScopeError).message;
    // What: this project's own Omega core, in its node_modules.
    expect(message).toContain("Studio refused this project's own Omega core");
    expect(message).toContain("in the project's node_modules");
    // Why: Studio's rule, and that it was not met (true for each branch above).
    expect(message).toContain("only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks");
    expect(message).toContain("could not confirm either here (or could not check the project's node_modules safely)");
    // Fix: either way out.
    expect(message).toContain("Serve the project with the omega that created it");
    expect(message).toContain("remove the project's node_modules copy of the core");
    expect(message).toBe(REFUSAL);
  });

  // Control for the wording: a published copy that passes the checks loads, although it is not the serving core,
  // so the message cannot claim "a different core" as the reason on its own.
  it("a published copy that passes Studio's checks loads", async () => {
    const { root, url } = await project();
    await coreDirectory(path.join(root, "node_modules", PUBLISHED_CORE), PUBLISHED_CORE, { ".": { import: "./index.mjs" } });
    const namespaces = await load(root, url);
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0]?.["refusalCopyProbe"]).toBe(true);
  });
});
