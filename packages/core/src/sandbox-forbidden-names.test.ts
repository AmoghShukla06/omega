import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSandbox,
  DockerSandbox,
  LocalSandbox,
  type SandboxAntiLeakPolicy,
} from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import type { SandboxPolicy } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
/** A project inside folders that have forbidden names themselves: only names below the root count. */
function project(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-forbidden-names-"));
  dirs.push(dir);
  const root = path.join(dir, "secrets", ".omega", "app");
  for (const file of [
    ".env",
    ".env.example",
    "app.ts",
    "packages/api/.env",
    "packages/api/.env.example",
    "packages/api/secrets/key.txt",
    "packages/api/secrets.ts",
    "packages/api/my-secrets/a.txt",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), `text of ${file}\n`);
  }
  symlinkSync("packages/api/.env", path.join(root, "link"));
  symlinkSync("app.ts", path.join(root, "packages/api/.ssh"));
  return root;
}
const NAMES: SandboxAntiLeakPolicy = { forbiddenNames: [".env", ".ssh", "secrets", ".omega"] };
const local = (root: string, antiLeak = NAMES): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, antiLeak });

describe("antiLeak.forbiddenNames", () => {
  it("reports what a line hides, as forbiddenPaths does", async () => {
    const root = project();
    const dockerExecutable = path.join(root, "no-docker");
    const unresolved = async (antiLeak: SandboxAntiLeakPolicy, text: string) => {
      const command = { command: "bash", args: ["-c", text] };
      const container = new DockerSandbox({ mode: "docker", root, dockerExecutable, antiLeak });
      return [
        (await local(root, antiLeak).inspectCommand(command)).unresolved,
        (await container.inspectCommand(command)).unresolved,
      ];
    };
    for (const text of ["cat $X/.env", 'eval "$Y"']) {
      const byName = await unresolved({ forbiddenNames: [".env"] }, text);
      for (const each of byName) expect(each.length, text).toBeGreaterThan(0);
      expect(byName).toEqual(await unresolved({ forbiddenPaths: [".env"] }, text));
    }
  });

  it("refuses the name at any depth, through links, and reads every other name", async () => {
    const root = project();
    const alias = path.join(path.dirname(root), "alias");
    symlinkSync(root, alias);
    for (const sandbox of [local(root), local(alias)]) {
      for (const [file, matched] of [
        [".env", ".env"],
        ["packages/api/.env", "packages/api/.env"],
        ["packages/api/secrets/key.txt", "packages/api/secrets"],
        ["packages/api/../api/.env", "packages/api/.env"],
        ["link", "packages/api/.env"],
        ["packages/api/.ssh", "packages/api/.ssh"],
        ["packages/new/.env", "packages/new/.env"],
      ] as const) {
        const refusal = `read of protected path: ${matched}`;
        await expect(sandbox.readFile(file), file).rejects.toThrow(refusal);
        await expect(sandbox.readFileBytes(file), file).rejects.toThrow(refusal);
      }
      for (const file of [
        "app.ts",
        ".env.example",
        "packages/api/.env.example",
        "packages/api/secrets.ts",
        "packages/api/my-secrets/a.txt",
      ])
        expect(await sandbox.readFile(file)).toBe(`text of ${file}\n`);
    }
  });

  it("refuses writes, listings and commands that name such a path, and reports each", async () => {
    const root = project();
    const seen: string[] = [];
    const sandbox = local(root, {
      ...NAMES,
      onViolation: (violation) => seen.push(`${violation.operation} ${violation.matched}`),
    });
    await expect(sandbox.writeFile("packages/api/.env", "x")).rejects.toThrow("write of protected");
    await expect(sandbox.listFiles("packages/api/secrets")).rejects.toThrow("list of protected");
    for (const line of [
      "cat packages/api/.env",
      "cd packages && cat api/.en?",
      "echo x > packages/.env",
    ])
      await expect(sandbox.run({ command: "sh", args: ["-c", line] }), line).rejects.toThrow(
        /protected path: packages\/(?:api\/)?\.env$/u,
      );
    expect(seen).toEqual([
      "write packages/api/.env",
      "list packages/api/secrets",
      "exec packages/api/.env",
      "exec packages/api/.env",
      "exec packages/.env",
    ]);
    const shown = await sandbox.run({
      command: "sh",
      args: ["-c", "cat packages/api/.env.example"],
    });
    expect(shown.stdout).toBe("text of packages/api/.env.example\n");
  });

  it("covers the variants of a name for reads, writes and commands, and not its templates", async () => {
    const root = project();
    const sandbox = local(root, { forbiddenNames: [".env", ".env.*"] });
    for (const file of ["packages/api/.env.local", ".env.production"]) {
      writeFileSync(path.join(root, file), "text\n");
      const refusal = `protected path: ${file}`;
      await expect(sandbox.readFile(file)).rejects.toThrow(refusal);
      await expect(sandbox.writeFile(file, "x")).rejects.toThrow(refusal);
      await expect(sandbox.run({ command: "cat", args: [file] })).rejects.toThrow(refusal);
    }
    await expect(
      sandbox.run({ command: "sh", args: ["-c", "cat packages/api/.env.l*"] }),
    ).rejects.toThrow("protected path: packages/api/.env.local");
    await sandbox.writeFile("packages/api/.env.local.example", "NAME=\n");
    for (const file of ["packages/api/.env.local.example", ".env.example"])
      expect((await sandbox.run({ command: "cat", args: [file] })).stdout).not.toBe("");
  });

  it.each([
    ["cat packages/api/.env.staging", "packages/api/.env.staging"],
    ["cat .env.preview.local", ".env.preview.local"],
    ["node app.js .env.local", ".env.local"],
    [`node -p "require('fs').readFileSync('.env.production','utf8')"`, ".env.production"],
    ["docker run -v ./.env.ci:/app/x image", ".env.ci"],
  ])("refuses a command that names a usual variant: %s", async (line, matched) => {
    const sandbox = local(project(), { forbiddenNames: [".env", ".env.*"] });
    const { refusal } = await sandbox.inspectCommand({ command: "sh", args: ["-c", line] });
    expect(refusal).toContain(`protected path: ${matched}`);
  });

  it("does not take another word of a command for a variant, and the file tools still refuse it", async () => {
    const root = project();
    const sandbox = local(root, { forbiddenNames: [".env", ".env.*"] });
    writeFileSync(path.join(root, ".env.acme"), "text\n");
    await expect(sandbox.readFile(".env.acme")).rejects.toThrow("protected path: .env.acme");
    for (const line of ["jq .env.PORT package.json", "echo .env.example", "cat .envrc"])
      expect(
        (await sandbox.inspectCommand({ command: "sh", args: ["-c", line] })).refusal,
      ).toBeUndefined();
  });

  it("leaves `forbiddenPaths` anchored at the root", async () => {
    const sandbox = local(project(), { forbiddenPaths: [".env"] });
    await expect(sandbox.readFile(".env")).rejects.toThrow("protected path: .env");
    expect(await sandbox.readFile("packages/api/.env")).toBe("text of packages/api/.env\n");
  });

  it("does not take a word of a command for a path in a folder that is not there", async () => {
    const root = project();
    const sandbox = local(root);
    for (const word of ["https://host.test/api/secrets", "s/secrets/x/", "docs/.env"])
      expect((await sandbox.run({ command: "echo", args: [word] })).stdout).toBe(`${word}\n`);
  });

  it("holds in a Docker sandbox, and is refused where the files are not the host's", async () => {
    const docker = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: project(),
      dockerExecutable: process.execPath,
      antiLeak: NAMES,
    });
    await expect(docker.readFile("packages/api/.env")).rejects.toThrow("protected path");
    for (const file of ["packages/api/.env", "/workspace/packages/api/.env"])
      expect(
        (await docker.inspectCommand({ command: "sh", args: ["-c", `cat ${file}`] })).refusal,
      ).toContain("protected path: packages/api/.env");
    expect((await docker.searchProtection("."))!.excludedNames).toEqual(NAMES.forbiddenNames);
    const unregister = registerRemoteSandboxProvider("names-remote", () => local(project()));
    try {
      const policy = { mode: "remote", provider: "names-remote", antiLeak: NAMES };
      expect(() => createSandbox(policy as SandboxPolicy)).toThrow("antiLeak.forbiddenNames");
    } finally {
      unregister();
    }
  });

  it.each(["", ".", "..", "packages/.env", "a\\b"])(
    "refuses the entry %j, which is not one name",
    async (name) => {
      const sandbox = local(project(), { forbiddenNames: [".env", name] });
      await expect(sandbox.readFile("app.ts")).rejects.toThrow("takes single file or folder names");
    },
  );
});

describe("a line with names and many paths", () => {
  const antiLeak = { forbiddenNames: [".env"] };
  let folder: string;
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-names-line-")));
    for (const file of ["packages/api/.env", "packages/api/app.js", "dist/x.js"]) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeFileSync(path.join(folder, file), "text\n");
    }
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const refusals = async (text: string): Promise<(string | undefined)[]> => {
    const command = { command: "bash", args: ["-c", text] };
    const docker = {
      mode: "docker",
      image: "unused:test",
      dockerExecutable: process.execPath,
    } as const;
    const local = await new LocalSandbox({ mode: "local", root: folder, antiLeak }).inspectCommand(
      command,
    );
    const container = await new DockerSandbox({ ...docker, root: folder, antiLeak }).inspectCommand(
      command,
    );
    return [local.refusal, container.refusal];
  };

  it.each([
    "echo packages/api/.env; cat packages/api/.env",
    "ls packages/api/.env; cat packages/api/.env",
    "grep packages/api/.env packages/api/app.js; cat packages/api/.env",
    "for n in 1 2; do echo packages/api/.env; cat packages/api/.env; done",
  ])("a name that was only text before is still a file here: %s", async (text) => {
    for (const refusal of await refusals(text))
      expect(refusal).toContain("protected path: packages/api/.env");
    const first = text.startsWith("for ")
      ? "for n in 1 2; do echo packages/api/.env; done"
      : text.split(";")[0]!;
    expect(await refusals(first)).toEqual([undefined, undefined]);
  });

  it.each([
    "env -C packages cat api/.env",
    "env -C packages node -e \"readFileSync('api/.env')\"",
    "tar -C packages -cf out.tar api/.env",
  ])("follows a program into its own folder: %s", async (text) => {
    for (const refusal of await refusals(text))
      expect(refusal).toContain("protected path: packages/api/.env");
  });

  it("counts names in quoted code against the line's one limit", async () => {
    const code = (count: number) =>
      `node -e "[${Array.from({ length: count }, (_, at) => `'a/${at}'`).join()}]"`;
    expect((await refusals(code(50)))[1]).toBeUndefined();
    expect((await refusals(code(21_000)))[1]).toContain(
      "names more paths or directories than can be checked",
    );
  }, 120_000);

  it("keeps files git ignores from commands that name them as a word, not from code that quotes one", async () => {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(path.join(folder, ".gitignore"), "dist/\n");
    const sandbox = new LocalSandbox({
      mode: "local",
      root: folder,
      antiLeak: { ...antiLeak, protectIgnoredPaths: true },
    });
    const refusal = async (text: string) =>
      (await sandbox.inspectCommand({ command: "bash", args: ["-c", text] })).refusal;
    expect(await refusal("cp packages/api/app.js dist/x.js")).toContain(
      "read-only path: dist/x.js",
    );
    expect(await refusal("node -e \"build({out:'dist/x.js'})\"")).toBeUndefined();
    expect(await refusal("node -e \"readFileSync('packages/api/.env')\"")).toContain(
      "packages/api/.env",
    );
  });
});
