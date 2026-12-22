// A module outside both admitted roots is refused with a fixed, path-free message (crash telemetry reads the message)
// and details that name the refused file and the admitted directories, which the CLI prints to the terminal. The rule
// itself (what is admitted) is unchanged and covered by caller-guard-policy.test.ts; policy.ts and worker-main.ts
// carry the same twin block.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioIpcRemoteError, toIpcError } from "../worker/ipc.js";
import { admitLocation } from "./policy.js";

const MESSAGE =
  "The module file is outside the admitted project root and the installed Omega runtime directory.";

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "outside-roots-message-")));
  scratches.push(dir);
  return dir;
}

function file(at: string): string {
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, "export const marker = 1;\n");
  return at;
}

type Refusal = Error & { code?: string; details?: Readonly<Record<string, string>> };

function refusal(action: () => unknown): Refusal {
  try {
    action();
  } catch (error) {
    return error as Refusal;
  }
  throw new Error("expected a refusal");
}

describe("a module outside the admitted roots is refused with its paths in details, not in the message", () => {
  it("keeps the message fixed and path-free, and names the file and both roots in details", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    mkdirSync(project);
    mkdirSync(runtime);
    const outside = file(path.join(dir, "elsewhere", "helper.mjs"));
    const error = refusal(() =>
      admitLocation(
        pathToFileURL(outside).href,
        { projectRoot: project, installedRuntimeRoot: runtime },
        "project",
      ),
    );
    expect(error.code).toBe("POLICY_DENIED");
    expect(error.message).toBe(MESSAGE);
    for (const local of [dir, outside, project, runtime])
      expect(error.message).not.toContain(local);
    expect(error.details).toEqual({
      refusedFile: outside,
      projectRoot: project,
      installedRuntimeDir: runtime,
    });
  });

  it("names a refused file under a node_modules folder the same way", () => {
    const dir = scratch();
    const workspace = path.join(dir, "workspace");
    const project = path.join(workspace, "agents");
    const runtime = path.join(workspace, "node_modules", "@future-agi", "omega");
    mkdirSync(project, { recursive: true });
    mkdirSync(runtime, { recursive: true });
    const dependency = file(path.join(workspace, "node_modules", "zod", "index.js"));
    const error = refusal(() =>
      admitLocation(
        pathToFileURL(dependency).href,
        { projectRoot: project, installedRuntimeRoot: runtime },
        "project",
      ),
    );
    expect(error.message).toBe(MESSAGE);
    expect(error.details).toEqual({
      refusedFile: dependency,
      projectRoot: project,
      installedRuntimeDir: runtime,
    });
  });

  it("before the project loads, details name the runtime directory and no project root", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    mkdirSync(runtime);
    const early = file(path.join(project, "workflow.mjs"));
    const error = refusal(() =>
      admitLocation(
        pathToFileURL(early).href,
        { projectRoot: project, installedRuntimeRoot: runtime },
        "bootstrap",
      ),
    );
    expect(error.message).toBe(MESSAGE);
    expect(error.details).toEqual({ refusedFile: early, installedRuntimeDir: runtime });
  });

  it("keeps the details and the path-free message across the worker's IPC reply", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    mkdirSync(project);
    mkdirSync(runtime);
    const outside = file(path.join(dir, "elsewhere", "helper.mjs"));
    const error = refusal(() =>
      admitLocation(
        pathToFileURL(outside).href,
        { projectRoot: project, installedRuntimeRoot: runtime },
        "project",
      ),
    );
    const rebuilt = new StudioIpcRemoteError(JSON.parse(JSON.stringify(toIpcError(error))));
    expect(rebuilt.name).toBe("StudioBoundaryRefusal");
    expect(rebuilt.message).toBe(MESSAGE);
    expect(rebuilt.details).toEqual({
      refusedFile: outside,
      projectRoot: project,
      installedRuntimeDir: runtime,
    });
  });
});
