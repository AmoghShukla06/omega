import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pathLookup, cannotBeResolved } from "./path-lookups.js";
import { LocalSandbox } from "./sandbox.js";

const far = (count: number) => Array.from({ length: count }, () => "n".repeat(250)).join("/");

describe.skipIf(process.platform === "win32")("a path that cannot be resolved", () => {
  let root = "";
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-unresolved-")));
    mkdirSync(path.join(root, "keys"));
    writeFileSync(path.join(root, "keys", "value.txt"), "kept value\n");
    const step = `mkdir ${far(1)} && cd ${far(1)}`;
    const steps = Array.from({ length: 20 }, () => step).join(" && ");
    execFileSync("bash", ["-c", `${steps} && ln -s ${root}/keys link && echo open > own.txt`], {
      cwd: root,
    });
  });
  afterAll(() => execFileSync("rm", ["-rf", root]));

  const into = `cd ${far(8)} && cd ${far(8)}`;
  const run = (line: string) =>
    new LocalSandbox({
      mode: "local",
      root,
      confineShell: "off",
      antiLeak: { forbiddenPaths: ["keys"] },
    }).run({ command: "bash", args: ["-c", line] });

  it.each([
    `${into} && cat ${far(4)}/link/value.txt`,
    `${into} && cat ${far(4)}/own.txt`,
    `${into} && cat ${far(4)}/l*/value.txt`,
    `${into} && cd ${far(4)} && cat *`,
  ])("is refused (%#)", async (line) => {
    await expect(run(line)).rejects.toThrow(/protected path: unknown, because/u);
  });

  it("does not refuse one that can be, or a long word that names nothing", async () => {
    writeFileSync(path.join(root, far(8), "note.txt"), "a note\n");
    expect((await run(`cd ${far(8)} && cat note.txt`)).stdout).toBe("a note\n");
    expect((await run(`echo ${far(20).replaceAll("n", "m")}x | wc -c`)).stdout.trim()).toBe("5021");
    expect((await run(`echo ${"a/".repeat(5_000)}b | wc -c`)).stdout.trim()).toBe("10002");
  });

  it("is one below a directory that exists", async () => {
    const existing = pathLookup(async (absolute) => absolute);
    const missing = pathLookup<string>(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const long = `/${far(140)}`;
    expect(await cannotBeResolved(long, existing)).toBe(true);
    expect(await cannotBeResolved(long, missing)).toBe(false);
    expect(await cannotBeResolved(`/${"n".repeat(40_000)}`, existing)).toBe(false);
    expect(await cannotBeResolved("/short", existing)).toBe(false);
  });
});
