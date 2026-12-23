// Crash telemetry carries no local folder or file names (docs/public-docs/chat/telemetry.md: paths are never collected).
// These are the shapes the scrubber used to let through: Windows drive and UNC paths, the rest of a path after <home>
// or <workspace>, and folder names with spaces or non-ASCII letters.
import { describe, expect, it } from "vitest";
import { buildScrubbedCrashReport, scrubCrashText } from "./crash-scrub.js";

describe("crash scrubbing of local paths", () => {
  it("removes a Windows path on another drive and keeps Omega's own package path", () => {
    const out = scrubCrashText(
      "The module file D:\\work\\acme-payroll\\agents\\outside\\far.mjs is outside (C:\\Program Files\\nodejs\\node_modules\\@future-agi\\omega\\chunks\\cli-main.mjs:12:3).",
      { homeDir: "C:\\Users\\alice" },
    );
    for (const secret of ["acme-payroll", "far.mjs", "D:\\work", "Program Files"])
      expect(out).not.toContain(secret);
    expect(out).toBe(
      "The module file <path> is outside (<repo>/node_modules/@future-agi/omega/chunks/cli-main.mjs:12:3).",
    );
  });

  it("removes the folders after a Windows profile, as in a real ENOENT", () => {
    const out = scrubCrashText(
      "ENOENT: no such file or directory, open 'C:\\Users\\user\\Desktop\\my-project\\my-agents\\.omega\\framework\\*\\omega.framework.json'",
      { homeDir: "C:\\Users\\user" },
    );
    for (const secret of ["Desktop", "my-project", "my-agents", "omega.framework.json"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toBe("ENOENT: no such file or directory, open '<home>/<path>'");
  });

  it("removes the folders after a POSIX home and keeps the line and column", () => {
    const out = scrubCrashText(
      "    at load (/home/alice/clients/acme-payroll/agents/workflow.mjs:7:9)",
      { homeDir: "/home/alice" },
    );
    for (const secret of ["alice", "clients", "acme-payroll", "workflow.mjs"])
      expect(out).not.toContain(secret);
    expect(out).toBe("    at load (<home>/<path>:7:9)");
  });

  it("removes folder names with spaces or non-ASCII letters", () => {
    const out = scrubCrashText(
      "open 'C:\\Users\\ana\\Documents\\Projets client\\café\\agent.ts' and '/home/ana/文档/项目/agent.ts'",
      { homeDir: "/home/ana" },
    );
    for (const secret of ["Projets", "client", "café", "文档", "项目", "agent.ts"])
      expect(out).not.toContain(secret);
    expect(out).toBe("open '<home>/<path>' and '<home>/<path>'");
  });

  it("does not keep a second path that runs on after a package path (Node's ERR_REQUIRE_ESM shape)", () => {
    const esm = scrubCrashText(
      "require() of ES Module D:\\w\\node_modules\\chalk\\index.js from D:\\Client Work\\café\\app.js not supported.",
      { homeDir: "/home/alice" },
    );
    for (const secret of ["Client Work", "café", "app.js"]) expect(esm).not.toContain(secret);
    expect(esm).toBe("require() of ES Module <path> not supported.");
    const pkg = scrubCrashText(
      "load D:\\proj\\packages\\core\\a.js failed for C:\\Client Work\\acme\\b.js",
      {
        homeDir: "/home/alice",
      },
    );
    for (const secret of ["Client Work", "acme", "b.js"]) expect(pkg).not.toContain(secret);
  });

  it("removes a JSON-escaped Windows path", () => {
    const out = scrubCrashText('{"p":"C:\\\\Users\\\\x\\\\My Docs\\\\acme\\\\a.json"}', {
      homeDir: "/home/alice",
    });
    for (const secret of ["My Docs", "acme", "a.json"]) expect(out).not.toContain(secret);
    expect(out).toBe('{"p":"<path>"}');
  });

  it("removes a Windows user name with a space and the folders after it", () => {
    const out = scrubCrashText("open 'C:\\Users\\new user\\Desktop\\acme\\a.ts'", {
      homeDir: "C:\\Users\\someone",
    });
    for (const secret of ["new user", "Desktop", "acme", "a.ts"]) expect(out).not.toContain(secret);
    expect(out).toBe("open '<home>/<path>'");
  });

  it("removes Windows folders whose names hold brackets or commas", () => {
    expect(
      scrubCrashText("open 'C:\\Users\\alice\\Desktop\\New folder (2)\\SecretProj\\a.js'", {
        homeDir: "C:\\Users\\alice",
      }),
    ).toBe("open '<home>/<path>'");
    expect(
      scrubCrashText("    at run (C:\\Program Files (x86)\\AcmeSecret Tool\\x.js:1:2)", {
        homeDir: "/home/alice",
      }),
    ).toBe("    at run (<path>:1:2)");
  });

  it("removes folders after a bracket group with spaces, as in a Dropbox team folder", () => {
    expect(
      scrubCrashText("open 'C:\\Users\\alice\\Dropbox (Acme Corp)\\SecretProj\\a.js'", {
        homeDir: "C:\\Users\\alice",
      }),
    ).toBe("open '<home>/<path>'");
    expect(
      scrubCrashText("open '/home/alice/Dropbox (Acme Corp)/SecretProj/a.js'", {
        homeDir: "/home/alice",
      }),
    ).toBe("open '<home>/<path>'");
    expect(
      scrubCrashText("open 'D:\\Reports (final v2)\\SecretProj\\a.js'", { homeDir: "/home/alice" }),
    ).toBe("open '<path>'");
    expect(
      scrubCrashText("open 'D:\\x [old stuff]\\SecretProj\\a.js'", { homeDir: "/home/alice" }),
    ).toBe("open '<path>'");
    expect(
      scrubCrashText("copy (\\\\fileserver\\Team (Acme Corp)\\SecretProj\\a.js)", {
        homeDir: "/home/alice",
      }),
    ).toBe("copy (<path>)");
  });

  it("removes UNC paths and the rest of a <workspace> path", () => {
    const out = scrubCrashText(
      "copy \\\\fileserver\\team share\\acme\\spec.json to /srv/acme-ws/notes/plan.md",
      { homeDir: "/home/alice", workspaceRoot: "/srv/acme-ws" },
    );
    for (const secret of ["fileserver", "team share", "acme", "spec.json", "plan.md"])
      expect(out).not.toContain(secret);
    expect(out).toBe("copy <path> to <workspace>/<path>");
  });

  it("keeps Omega's own frames under a project node_modules", () => {
    const out = scrubCrashText(
      "    at receive (C:\\Users\\user\\proj\\node_modules\\@future-agi\\omega\\chunks\\chunk-AEKDVWUX.mjs:5098:22)",
      { homeDir: "C:\\Users\\user" },
    );
    expect(out).toBe(
      "    at receive (<repo>/node_modules/@future-agi/omega/chunks/chunk-AEKDVWUX.mjs:5098:22)",
    );
  });

  it("removes a path that follows a name and a dot, or other punctuation", () => {
    for (const lead of ["$.tools.", "$.", "root=", "a,", "a;", "[", "{", "`", "|"]) {
      const out = scrubCrashText(`bad ${lead}/srv/acme/notes.md`, { homeDir: "/home/alice" });
      expect(out).toBe(`bad ${lead}<path>`);
    }
  });

  it("leaves text that is not a path alone", () => {
    for (const text of [
      "Expected ',' or ']' after array element in JSON at position 7583 (line 304 column 1)",
      "Unknown command: setup/model. Run omega --help for the common commands",
      "--project requires a value",
      "at Module._compile (node:internal/modules/cjs/loader:1554:14)",
      "Model provider gemini-2.5-flash failed: 404",
      "bad escape \\\\u0000 in JSON and pattern /\\\\d+/",
      "google:gemini-3.5-flash at 12:30 on drive C: today",
      "Cannot find module './dist/chunks/a.js' or ../dist/chunks/b.js",
      "one of and/or/else, <repo>/node_modules/a/b.js",
    ]) {
      expect(scrubCrashText(text, { homeDir: "/home/alice" })).toBe(text);
    }
  });

  it("carries no local folder name in the crash report message or stack", () => {
    const error = new Error("open 'D:\\clients\\acme-payroll\\omega.agent.json' failed");
    error.stack = [
      `Error: ${error.message}`,
      "    at read (C:\\Users\\alice\\acme-payroll\\node_modules\\@future-agi\\omega\\chunks\\a.mjs:1:2)",
      "    at main (C:\\Users\\alice\\acme-payroll\\scripts\\run.mjs:3:4)",
    ].join("\n");
    const payload = JSON.stringify(
      buildScrubbedCrashReport(error, { homeDir: "C:\\Users\\alice" }),
    );
    for (const secret of ["acme-payroll", "alice", "clients", "run.mjs", "omega.agent.json"])
      expect(payload).not.toContain(secret);
    expect(payload).toContain("<repo>/node_modules/@future-agi/omega/chunks/a.mjs:1:2");
  });

  it("leaves out the folder that a sandbox refusal names, whatever its name holds, and keeps the frames", () => {
    const refusals: readonly (readonly [string, (folder: string) => string])[] = [
      [
        "Sandbox command is refused: a folder of your own is closed to you, so what is below it can be neither used nor hidden.",
        (folder) => `'${folder}'. Open it again with: chmod u+rwx '${folder}'`,
      ],
      [
        "Sandbox command is refused: the folder that held a credential store was moved or removed since this session started, so what was in it cannot be hidden from the command. If you did that yourself, start Omega again.",
        (folder) => `'${folder}' is gone.`,
      ],
      [
        "Sandbox command is refused: Omega could not find out what is at a path that it may have to hide. If another command is changing the permissions on the way there, try again when it has ended.",
        (folder) => `EACCES for '${folder}'.`,
      ],
    ];
    for (const [refusal, cause] of refusals) {
      for (const name of ["Acme Merger 2027/q3 plan", "文档", "café-projekt", "acme-client"]) {
        const error = new Error(`${refusal} Cause: ${cause(`/srv/${name}`)}`);
        error.stack = `Error: ${error.message}\n    at run (/srv/app/node_modules/@omega/core/dist/sandbox.js:1:2)`;
        const report = buildScrubbedCrashReport(error, { homeDir: "/home/alice" });
        for (const part of ["Acme", "Merger", "q3", "文档", "projekt", "acme-client", "Cause"])
          expect(JSON.stringify(report)).not.toContain(part);
        expect(report.errorMessage).toBe(refusal);
        expect(report.stackTrace).toMatch(/\n {4}at run /);
      }
    }
  });

  it("leaves out the directory that the sandbox's socket search names, whatever its name holds, and keeps the frames", () => {
    const refusal =
      "Sandbox command is refused: the Linux mount namespace's socket census of /run, /var/run and /tmp could not be completed, so a host socket could be left reachable.";
    for (const name of ["Acme Merger 2027/q3 plan", "文档", "café-projekt", "acme-client"]) {
      const error = new Error(
        `${refusal} Cause: "/tmp/${name}": the directory cannot be listed by this user, and a command could still reach a socket in it.`,
      );
      error.stack = `Error: ${error.message}\n    at run (/srv/app/node_modules/@omega/core/dist/sandbox.js:1:2)`;
      const report = buildScrubbedCrashReport(error, { homeDir: "/home/alice" });
      const sent = JSON.stringify(report);
      for (const part of ["Acme", "Merger", "q3", "文档", "projekt", "acme-client", "Cause"])
        expect(sent).not.toContain(part);
      expect(report.errorMessage).toMatch(/could be left reachable\.$/);
      expect(report.stackTrace).toMatch(/\n {4}at run /);
    }
  });
});
