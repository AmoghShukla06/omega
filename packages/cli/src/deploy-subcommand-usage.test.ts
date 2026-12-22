import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deployCommand, type DeployCommandIo } from "./deploy-command.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture(extra: Partial<DeployCommandIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const home = mkdtempSync(path.join(tmpdir(), "omega-deploy-usage-home-"));
  dirs.push(home);
  const io: DeployCommandIo = {
    print: (line) => out.push(line),
    printError: (line) => err.push(line),
    env: { HOME: home, OMEGA_HOME: home },
    isTty: false,
    ...extra,
  };
  return { io, out, err };
}

describe("deploy subcommand usage with no control plane", () => {
  const cases: ReadonlyArray<readonly [string, readonly string[], string]> = [
    ["alerts list", ["alerts", "list"], "omega deploy alerts list "],
    ["alerts targets", ["alerts", "targets"], "omega deploy alerts targets "],
    [
      "alerts create",
      [
        "alerts",
        "create",
        "--metric",
        "error_rate",
        "--threshold",
        "0.05",
        "--window",
        "5",
        "--yes",
      ],
      "omega deploy alerts create ",
    ],
    ["alerts delete", ["alerts", "delete", "al_1", "--yes"], "omega deploy alerts delete "],
    ["previews", ["previews"], "omega deploy previews "],
    ["previews get", ["previews", "get", "12"], "omega deploy previews get "],
    ["previews rm", ["previews", "rm", "12", "--yes"], "omega deploy previews rm "],
    ["github status", ["github", "status"], "omega deploy github status "],
    ["github repos", ["github", "repos"], "omega deploy github repos "],
    ["github connect", ["github", "connect", "acme/agent"], "omega deploy github connect "],
    ["github disconnect", ["github", "disconnect", "--yes"], "omega deploy github disconnect "],
    [
      "github rotate-secret",
      ["github", "rotate-secret", "--yes"],
      "omega deploy github rotate-secret ",
    ],
    ["run-limits show", ["run-limits", "show"], "omega deploy run-limits show "],
    ["run-limits set", ["run-limits", "set", "--clear", "--yes"], "omega deploy run-limits set "],
  ];

  it.each(cases)(
    "%s prints its own control-plane usage instead of omega deploy list",
    async (_label, args, expectedPrefix) => {
      const run = capture();
      const code = await deployCommand(args, run.io);
      const stderr = run.err.join("\n");
      expect(code).not.toBe(0);
      expect(stderr).not.toContain("omega deploy list");
      expect(stderr).toContain(expectedPrefix);
      expect(stderr).toContain("--control-plane");
    },
  );
});

describe("deploy refusal cause forwarded to Studio onDeploy", () => {
  it("emits a structured local_path_dependency refusal naming the package before returning 1", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-deploy-local-dep-"));
    dirs.push(dir);
    writeFileSync(
      path.join(dir, "omega.studio.json"),
      JSON.stringify({
        name: "local-dep-app",
        entries: [{ id: "agent", kind: "agent", module: "./agent.mjs" }],
      }),
    );
    writeFileSync(path.join(dir, "agent.mjs"), "export default {};\n");
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "local-dep-app",
        dependencies: { "local-lib": "file:../local-lib" },
      }),
    );
    const events: unknown[] = [];
    const run = capture({ onDeploy: (event) => events.push(event) });
    const code = await deployCommand(["--local-docker", "--project", dir], run.io);
    expect(code).toBe(1);
    expect(run.err.join("\n")).toContain("local-lib");
    expect(events).toContainEqual({
      refusal: { reason: "local_path_dependency", dependency: "local-lib" },
    });
  });
});
