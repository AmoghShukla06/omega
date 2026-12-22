// Worker code runs as the host's user and can signal the host. SIGUSR1 must not open the host's Node inspector (which
// would let the worker run code in the host): a real spawning parent starts the real worker host on a project whose
// entry signals its parent at import, then reports whether its own inspector is open. POSIX only (no SIGUSR1 on Windows).
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { spawnChild } from "../../e2e/run-child.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ENTRY = String.raw`
process.kill(process.ppid, "SIGUSR1");
await new Promise((resolve) => setTimeout(resolve, 500));
export const workflow = { id: "signal-probe", name: "Signal probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`;

const PARENT = String.raw`
const [hostUrl, root] = process.argv.slice(2);
const inspector = await import("node:inspector");
process.debugPort = 0; // a free port, if the inspector were opened
const { StudioWorkerHost } = await import(hostUrl);
const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, reload: "restart", typescript: { loader: "none", execArgv: [] } });
await new Promise((resolve) => setTimeout(resolve, 500));
const url = inspector.url();
inspector.close();
await host.close();
process.stdout.write(JSON.stringify({ inspector: url === undefined ? "closed" : "open", loaded: host.project.entries.some((item) => item.id === "probe" && item.loadError === undefined) }));
`;

describe.skipIf(process.platform === "win32")("studio worker host and SIGUSR1", () => {
  it("keeps the host's inspector closed when worker code sends it SIGUSR1", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-studio-sigusr1-"));
    roots.push(root);
    const project = path.join(root, "project");
    await mkdir(project);
    await writeFile(
      path.join(project, "omega.studio.json"),
      JSON.stringify({
        entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }],
      }),
    );
    await writeFile(path.join(project, "entry.mjs"), ENTRY);
    await writeFile(path.join(root, "parent.mjs"), PARENT);
    const result = await spawnChild(
      process.execPath,
      [
        path.join(root, "parent.mjs"),
        new URL("../../dist/worker/host.js", import.meta.url).href,
        project,
      ],
      {
        cwd: root,
        env: {
          HOME: root,
          USERPROFILE: root,
          OMEGA_HOME: root,
          TMPDIR: root,
          OMEGA_FI_TRACING: "off",
          OMEGA_TRACE_EXPORT_MODE: "off",
          PATH: process.env.PATH ?? "",
        },
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
      },
    );
    expect(result.status, "build the Studio tree before running this regression").toBe(0);
    expect(JSON.parse(String(result.stdout))).toEqual({ inspector: "closed", loaded: true });
    expect(String(result.stderr)).not.toContain("Debugger listening");
  }, 40_000);
});
