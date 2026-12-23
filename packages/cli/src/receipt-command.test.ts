import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { receiptCommand } from "./receipt-command.js";

describe("receipt CLI command", () => {
  it("writes a signed in-toto session receipt with changed files and session evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-receipt-cli-"));
    const home = path.join(root, "omega-home");
    const events = path.join(root, "events.json");
    const mcp = path.join(root, "mcp.json");
    const skill = path.join(root, "SKILL.md");
    const output = path.join(root, "receipt.json");
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
      await writeFile(path.join(root, "changed.txt"), "before\n", "utf8");
      execFileSync("git", ["add", "changed.txt"], { cwd: root });
      execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });
      await writeFile(path.join(root, "changed.txt"), "after\n", "utf8");
      await writeFile(
        events,
        JSON.stringify({
          sessionId: "session-from-events",
          commands: [{ command: "omega chat", sandboxMode: "local", profile: "default" }],
          egressDecisions: [{ host: "api.example.com", port: 443, allowed: true }],
          approvalDecisions: [{ id: "approval-1", decision: "allow", action: "read" }],
          models: ["model-from-events"],
        }),
        "utf8",
      );
      await writeFile(mcp, '{"server":"filesystem"}\n', "utf8");
      await writeFile(skill, "# Review\n", "utf8");

      const outputChunks: string[] = [];
      const code = await receiptCommand(
        ["--out", output, "--events-file", events, "--mcp-file", mcp, "--skill-file", skill],
        {
          cwd: root,
          env: { ...process.env, OMEGA_HOME: home },
          stdout: {
            write: (chunk: string): void => {
              outputChunks.push(chunk);
            },
          },
        },
      );

      expect(code).toBe(0);
      expect(outputChunks.join("")).toContain("Public key fingerprint:");
      const receipt = JSON.parse(await readFile(output, "utf8")) as Record<string, any>;
      expect(receipt._type).toBe("https://in-toto.io/Statement/v1");
      expect(receipt.subject).toEqual(
        expect.arrayContaining([{ name: "changed.txt", digest: { sha256: expect.any(String) } }]),
      );
      expect(receipt.predicate).toMatchObject({
        sessionId: "session-from-events",
        commands: [{ command: "omega chat", sandboxMode: "local" }],
        egressDecisions: [{ host: "api.example.com", allowed: true }],
        approvalDecisions: [{ id: "approval-1", decision: "allow" }],
        models: ["model-from-events"],
      });
      expect(receipt.predicate.mcpServers).toHaveLength(1);
      expect(receipt.predicate.skills).toHaveLength(1);
      expect(receipt.signature.algorithm).toBe("ed25519");
      expect((await stat(path.join(home, "session-receipt-signing.key"))).mode & 0o077).toBe(0);

      const verifyChunks: string[] = [];
      expect(
        await receiptCommand(["verify", output], {
          cwd: root,
          stdout: {
            write: (chunk: string): void => {
              verifyChunks.push(chunk);
            },
          },
        }),
      ).toBe(0);
      expect(verifyChunks.join("")).toContain("Receipt verified");

      receipt.predicate.models = ["tampered"];
      await writeFile(output, `${JSON.stringify(receipt)}\n`, "utf8");
      expect(
        await receiptCommand(["verify", output], {
          cwd: root,
          stdout: { write: (): void => undefined },
        }),
      ).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("lists neither itself nor its own file, and takes no option it does not know", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-receipt-self-"));
    const home = await mkdtemp(path.join(tmpdir(), "omega-receipt-self-home-"));
    const { OMEGA_CURRENT_COMMAND: _command, OMEGA_SESSION_ID: _session, ...env } = process.env;
    const create = async (...args: string[]) => {
      const code = await receiptCommand(["create", ...args], {
        cwd: root,
        env: { ...env, OMEGA_HOME: home },
        stdout: { write: (): void => undefined },
      });
      expect(code).toBe(0);
      return JSON.parse(await readFile(path.join(root, ".omega/session-receipt.json"), "utf8"));
    };
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@e", "commit", "-qm", "x", "--allow-empty"],
        { cwd: root },
      );
      await writeFile(path.join(root, "changed.txt"), "after\n", "utf8");
      await create();
      const receipt = await create();
      expect(receipt.subject.map((item: { name: string }) => item.name)).toEqual(["changed.txt"]);
      expect(receipt.predicate).toMatchObject({ sessionId: "not-recorded", commands: [] });
      await expect(create("--last")).rejects.toThrow("Unknown option for omega receipt: --last");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses a corrupt or unreadable signing key and never replaces it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-receipt-key-"));
    // The Omega home sits outside the git worktree, so the receipt's changed files never include the key.
    const home = await mkdtemp(path.join(tmpdir(), "omega-receipt-key-home-"));
    const keyFile = path.join(home, "session-receipt-signing.key");
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
      await writeFile(path.join(root, "changed.txt"), "before\n", "utf8");
      execFileSync("git", ["add", "changed.txt"], { cwd: root });
      execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });
      await writeFile(path.join(root, "changed.txt"), "after\n", "utf8");
      await mkdir(home, { recursive: true });
      const run = async (): Promise<{ code: number; stderr: string }> => {
        const stderr: string[] = [];
        const code = await receiptCommand(["create", "--out", path.join(root, "receipt.json")], {
          cwd: root,
          env: { ...process.env, OMEGA_HOME: home },
          stdout: { write: (): void => undefined },
          stderr: { write: (chunk: string): void => void stderr.push(chunk) },
        });
        return { code, stderr: stderr.join("") };
      };

      const corrupt = "-----BEGIN PRIVATE KEY-----\ntruncated\n";
      await writeFile(keyFile, corrupt, { encoding: "utf8", mode: 0o600 });
      const refused = await run();
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("is not a valid private key");
      expect(refused.stderr).toContain(keyFile);
      expect(await readFile(keyFile, "utf8")).toBe(corrupt);

      await rm(keyFile);
      await mkdir(keyFile);
      const unreadable = await run();
      expect(unreadable.code).toBe(1);
      expect(unreadable.stderr).toContain("cannot be read");
      expect((await stat(keyFile)).isDirectory()).toBe(true);

      await rm(keyFile, { recursive: true });
      await symlink(path.join(root, "missing-key-target"), keyFile);
      const dangling = await run();
      expect(dangling.code).toBe(1);
      expect(dangling.stderr).toContain("cannot be read");
      expect((await lstat(keyFile)).isSymbolicLink()).toBe(true);

      await rm(keyFile);
      expect((await run()).code).toBe(0);
      const created = await readFile(keyFile, "utf8");
      expect(created).toContain("BEGIN PRIVATE KEY");
      expect((await run()).code).toBe(0);
      expect(await readFile(keyFile, "utf8")).toBe(created);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
  it("names changed files from the worktree root in a subdirectory, keeps non-ASCII names and creates on a leading flag", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-receipt-sub-"));
    const home = await mkdtemp(path.join(tmpdir(), "omega-receipt-sub-home-"));
    const sub = path.join(root, "sub");
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
      await mkdir(sub);
      await writeFile(path.join(sub, "tracked.txt"), "before\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });
      await writeFile(path.join(sub, "tracked.txt"), "after\n", "utf8");
      // Git quotes this name (core.quotePath) unless asked for raw, NUL-separated output.
      await writeFile(path.join(sub, "résumé.txt"), "new\n", "utf8");
      const stdout: string[] = [];
      const run = (args: readonly string[]): Promise<number> =>
        receiptCommand(args, {
          cwd: sub,
          env: { ...process.env, OMEGA_HOME: home },
          stdout: { write: (chunk: string): void => void stdout.push(chunk) },
        });
      const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

      expect(await run(["--out", path.join(home, "receipt.json")])).toBe(0);
      const receipt = JSON.parse(await readFile(path.join(home, "receipt.json"), "utf8")) as Record<
        string,
        any
      >;
      expect(receipt.subject).toEqual(
        expect.arrayContaining([
          { name: "sub/tracked.txt", digest: { sha256: sha256("after\n") } },
          { name: "sub/résumé.txt", digest: { sha256: sha256("new\n") } },
        ]),
      );
      expect(receipt.subject).toHaveLength(2);

      stdout.length = 0;
      expect(await run(["--json", "--out", path.join(home, "receipt-json.json")])).toBe(0);
      expect(JSON.parse(stdout.join("")).action).toBe("receipt.create");
      expect(await run([])).toBe(0);
      expect((await stat(path.join(sub, ".omega", "session-receipt.json"))).isFile()).toBe(true);
      await expect(run(["sign"])).rejects.toThrow("Unknown receipt command: sign");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
});
