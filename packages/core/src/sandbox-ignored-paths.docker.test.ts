import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, SandboxProtectedPathMutationError } from "./sandbox.js";

/**
 * LIVE (opt-in: OMEGA_SANDBOX_DOCKER_LIVE=1, Docker and alpine:3.19): `protectIgnoredPaths` in a real container. The root is
 * writable by the container's user, so only the read-only mounts keep a command from the paths Git ignores.
 */
const live = process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";
const roots: string[] = [];

describe.skipIf(!live)(
  "DockerSandbox protectIgnoredPaths (live container)",
  { timeout: 120_000 },
  () => {
    afterEach(async () => {
      await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    });

    async function repository(): Promise<string> {
      const base = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-tests");
      await mkdir(base, { recursive: true });
      const root = await mkdtemp(path.join(base, "omega-ignored-live-"));
      roots.push(root);
      execFileSync("git", ["init", "-q"], { cwd: root });
      await mkdir(path.join(root, "modules", "one"), { recursive: true });
      await mkdir(path.join(root, "app"));
      await writeFile(path.join(root, ".gitignore"), "modules/\n.env\n*.map\n");
      for (const file of ["modules/one/index.js", ".env", "app/kept.map", "app/main.js"])
        await writeFile(path.join(root, file), "before\n");
      // Writes ignored paths the command line does not name.
      await writeFile(
        path.join(root, "w.sh"),
        "echo x > .env; rm -rf modules; echo x > modules/one/index.js; echo x > modules/new.js; rm -f app/kept.map; echo made > made.txt\n",
      );
      for (const entry of [
        ".",
        "app",
        "modules",
        "modules/one",
        ".env",
        "app/kept.map",
        "modules/one/index.js",
        "w.sh",
        ".gitignore",
      ])
        await chmod(path.join(root, entry), 0o777);
      return root;
    }
    const sandbox = (root: string, protectIgnoredPaths: boolean): DockerSandbox =>
      new DockerSandbox({
        mode: "docker",
        image: "alpine:3.19",
        root,
        network: "none",
        inheritEnv: false,
        timeoutMs: 60_000,
        antiLeak: { protectIgnoredPaths },
      });
    const sh = (line: string) => ({ command: "sh", args: ["-c", line] });
    const contents = (root: string) =>
      Promise.all(
        ["modules/one/index.js", ".env", "app/kept.map"].map((file) =>
          readFile(path.join(root, file), "utf8").catch(() => "gone"),
        ),
      );

    it("a script cannot change what Git ignores, and can without the setting (the control)", async () => {
      const root = await repository();
      const held = await sandbox(root, true).run(sh("sh ./w.sh"));
      expect(held.stderr).toMatch(/Read-only file system/u);
      expect(await contents(root)).toEqual(["before\n", "before\n", "before\n"]);
      expect(await readFile(path.join(root, "made.txt"), "utf8")).toBe("made\n");
      expect((await sandbox(root, true).run(sh("cat .env modules/one/index.js"))).stdout).toBe(
        "before\nbefore\n",
      );
      await sandbox(root, false).run(sh("sh ./w.sh"));
      expect(await contents(root)).toEqual(["gone", "x\n", "gone"]);
    });

    it("a command that edits .gitignore opens nothing for the next one", async () => {
      const root = await repository();
      const docker = sandbox(root, true);
      expect((await docker.run(sh("echo > .gitignore"))).exitCode).toBe(0);
      await docker.run(sh("sh ./w.sh"));
      expect(await contents(root)).toEqual(["before\n", "before\n", "before\n"]);
    });

    const failureOf = (running: Promise<unknown>): Promise<unknown> =>
      running.then(
        () => undefined,
        (error: unknown) => error,
      );

    it("an ignored file moved with the folder above it is reported and put back", async () => {
      const root = await repository();
      await writeFile(
        path.join(root, "m.sh"),
        "mv app moved; echo x > moved/kept.map; mkdir -m 777 app; echo x > app/kept.map\n",
      );
      const failure = await failureOf(sandbox(root, true).run(sh("sh ./m.sh")));
      expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect(failure).toMatchObject({
        protectedPath: path.join("app", "kept.map"),
        reverted: true,
      });
      expect(await readFile(path.join(root, "moved", "kept.map"), "utf8")).toBe("before\n");
      expect(await contents(root)).toEqual(["before\n", "before\n", "before\n"]);
    });

    it("a folder replaced by a link to itself is reported, and nothing runs until it is back", async () => {
      const root = await repository();
      await writeFile(path.join(root, ".gitignore"), "app/kept.map\n");
      await writeFile(path.join(root, "l.sh"), "mv app moved; ln -s moved app\n");
      await writeFile(path.join(root, "x.sh"), "echo x > moved/kept.map; rm -f moved/kept.map\n");
      const docker = sandbox(root, true);
      expect(await failureOf(docker.run(sh("sh ./l.sh")))).toBeInstanceOf(
        SandboxProtectedPathMutationError,
      );
      expect(await failureOf(docker.run(sh("sh ./x.sh")))).toMatchObject({
        message: expect.stringMatching(/app\/kept\.map is below a link/u),
      });
      expect(await readFile(path.join(root, "moved", "kept.map"), "utf8")).toBe("before\n");
      await rm(path.join(root, "app"));
      await rename(path.join(root, "moved"), path.join(root, "app"));
      expect((await docker.run(sh("cat app/kept.map"))).stdout).toBe("before\n");
    });

    it("holds names with a comma and a double quote, and a tracked file in an ignored folder", async () => {
      const root = path.join(await repository(), 'with, a "comma"');
      await mkdir(path.join(root, "settings"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root });
      await writeFile(path.join(root, ".gitignore"), "*.map\nsettings/\n");
      const names = ["a,b.map", 'a"b.map', "settings/shared.json"];
      for (const name of names) {
        await writeFile(path.join(root, name), "before\n");
        await chmod(path.join(root, name), 0o777);
      }
      for (const entry of [".", "settings"]) await chmod(path.join(root, entry), 0o777);
      execFileSync("git", ["add", "-f", "settings/shared.json"], { cwd: root });
      const docker = sandbox(root, true);
      await writeFile(path.join(root, "w.sh"), "for f in a*.map; do echo x > $f; done\n");
      expect((await docker.run(sh("sh ./w.sh"))).stderr).toMatch(/Read-only file system/u);
      expect((await docker.run(sh("cat settings/shared.json"))).stdout).toBe("before\n");
      expect((await docker.run(sh("echo x > settings/shared.json"))).stderr).toMatch(
        /Read-only file system/u,
      );
      for (const name of names)
        expect(await readFile(path.join(root, name), "utf8"), name).toBe("before\n");
    });

    it("a build may write the folder it made before", async () => {
      const root = await repository();
      await writeFile(path.join(root, ".gitignore"), "dist/\n");
      await writeFile(path.join(root, "b.sh"), "mkdir -p dist; echo built >> dist/out.js\n");
      const docker = sandbox(root, true);
      for (let run = 0; run < 2; run += 1)
        expect((await docker.run(sh("sh ./b.sh"))).exitCode).toBe(0);
      expect((await docker.run(sh("cat dist/out.js"))).stdout).toBe("built\nbuilt\n");
    });

    it("a verification attempt may write what Git ignores in its own copy", async () => {
      const root = await repository();
      const attempt = await sandbox(root, true).beginExecutedVerificationAttempt();
      try {
        expect((await attempt.sandbox.run(sh("echo built > .env; cat .env"))).stdout).toBe(
          "built\n",
        );
        await attempt.sandbox.writeFile("app/new.map", "x");
      } finally {
        await attempt.dispose();
      }
      expect(await contents(root)).toEqual(["before\n", "before\n", "before\n"]);
    });

    it("holds 2,000 separate files", async () => {
      const root = await repository();
      await Promise.all(
        Array.from({ length: 1_997 }, (_, index) =>
          writeFile(
            path.join(root, "app", `a-long-enough-generated-file-name-${index}.map`),
            "before\n",
          ),
        ),
      );
      const result = await sandbox(root, true).run(sh("rm -f app/a-long* ; ls app | wc -l"));
      expect(result.stdout.trim(), result.stderr.slice(0, 300)).toBe("1999");
    });
  },
);
