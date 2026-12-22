import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox, SandboxProtectedPathMutationError } from "./index.js";

// A command that changes a protected path (as `git commit` changes a protected `.git` when the kernel
// does not confine the shell) has already run when the after-the-fact check sees it. The error says
// so, keeps the command's result, and says the change stays (known issue: "A protected .git reports
// a successful git commit as a failure").

// The path is built at run time, so the line check cannot see it; only the after-the-fact check can.
const WRITE_HEAD = "require('fs').writeFileSync(['.g', 'it'].join('') + '/HEAD', 'changed'); console.log('committed')";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-protected-mutation-"));
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a command that changed a protected path", () => {
  it("is reported as having run, with its result, and the change stays", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } });
    const failure = await sandbox.run({ command: process.execPath, args: ["-e", WRITE_HEAD] }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
    const error = failure as SandboxProtectedPathMutationError;
    expect(error.message).toBe(
      "Sandbox anti-leak policy detected command mutation of protected path: .git (the command ran and exited 0; its changes stay)"
    );
    expect(error.protectedPath).toBe(".git");
    expect(error.commandResult).toMatchObject({ exitCode: 0, stdout: "committed\n" });
    expect(await readFile(path.join(root, ".git", "HEAD"), "utf8")).toBe("changed");
  });

  it("ignores concurrent mutations inside commandMutationExemptPaths subdirectories and lockfiles", async () => {
    await mkdir(path.join(root, ".omega", "chat-sessions.v2"), { recursive: true });
    await writeFile(path.join(root, ".omega", "state.json"), "{\"ok\":true}\n");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "off",
      antiLeak: {
        forbiddenPaths: [".omega"],
        commandMutationMetadataOnlyPaths: [".omega"],
        commandMutationExemptPaths: [
          ".omega/chat-sessions.json",
          ".omega/chat-sessions.json.lock",
          ".omega/chat-sessions.v2",
          ".omega/chat-sessions.v2.lock"
        ]
      }
    });

    // Mutating exempt session store lock/record files inside .omega must NOT throw.
    const exemptScript = [
      "const fs = require('fs');",
      "const dir = ['.o', 'mega'].join('');",
      "fs.writeFileSync(dir + '/chat-sessions.v2/index.json.lock', 'lock');",
      "fs.writeFileSync(dir + '/chat-sessions.json', '[]');",
      "console.log('ok');"
    ].join(" ");
    const res = await sandbox.run({ command: process.execPath, args: ["-e", exemptScript] });
    expect(res.exitCode).toBe(0);

    // Mutating non-exempt protected state.json MUST still be caught.
    const tamperScript = "const dir = ['.o', 'mega'].join(''); require('fs').writeFileSync(dir + '/state.json', JSON.stringify({ tampered: true }))";
    const failure = await sandbox.run({ command: process.execPath, args: ["-e", tamperScript] }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
  });
});
