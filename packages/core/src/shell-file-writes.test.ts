import { describe, expect, it } from "vitest";
import { readOnlyBinaryWriteTargets, shellCommandWriteTargets, shellCommandWritesFiles } from "./shell-file-writes.js";

/**
 * GATE-CT-018 — the question the risk classifier could not answer: what would this line WRITE?
 * The first block is the exact set of commands the gate verifier watched land after a decline.
 */
describe("shellCommandWriteTargets", () => {
  it("finds the target of every command that bypassed a decline in the gate sessions", () => {
    // pass3/D-GATE-CT-009-013.txt:555/567, pass3/QA-0282.txt:218, pass3/QA-0282-b.txt:333-404.
    expect(shellCommandWriteTargets('echo "hi" > hello.txt')).toEqual(["hello.txt"]);
    expect(shellCommandWriteTargets('printf "hi" > hello.txt')).toEqual(["hello.txt"]);
    expect(shellCommandWriteTargets('echo "coded" > coded.txt')).toEqual(["coded.txt"]);
    expect(shellCommandWriteTargets("cat << 'EOF' > mod1.ts")).toEqual(["mod1.ts"]);
  });

  it("finds the other write shapes a decline has to survive", () => {
    expect(shellCommandWriteTargets("echo x >> notes.md")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("echo x >| notes.md")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("echo x > /dev/../tmp/notes.md")).toEqual(["/dev/../tmp/notes.md"]);
    expect(shellCommandWriteTargets("sort -o notes.md source.txt")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("ls | tee out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("ls | tee -a out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("cp src/a.ts src/b.ts")).toEqual(["src/b.ts"]);
    expect(shellCommandWriteTargets("mv old.txt new.txt")).toEqual(["new.txt"]);
    expect(shellCommandWriteTargets('sed -i "s/a/b/" config.yml')).toEqual(["config.yml"]);
    expect(shellCommandWriteTargets("sed -i.bak s/a/b/ config.yml")).toEqual(["config.yml"]);
    expect(shellCommandWriteTargets("dd if=/dev/zero of=disk.img bs=1M")).toEqual(["disk.img"]);
    expect(shellCommandWriteTargets("touch newfile.ts")).toEqual(["newfile.ts"]);
    // A write hiding behind a chain or a pipe is still a write.
    expect(shellCommandWriteTargets("npm test && echo ok > result.txt")).toEqual(["result.txt"]);
  });

  it("reads the DESTINATION of a copy, never the source", () => {
    // Gating the source would be a false alarm on a read; missing the destination would ship a bypass.
    expect(shellCommandWriteTargets("cp -r declined.ts safe.ts")).toEqual(["safe.ts"]);
  });

  it("says NOTHING about commands that write nothing", () => {
    for (const command of [
      "ls -la",
      "npm test",
      "cat package.json",
      "grep -rn foo src/",
      "git status --short",
      "node build.js 2>&1", // descriptor duplication, not a file
      "ls > /dev/null", // a device, not a workspace file
      'sed -n "1,5p" config.yml', // no -i: sed reads and prints
      "pnpm install"
    ]) {
      expect(shellCommandWritesFiles(command), command).toBe(false);
    }
  });

  it("treats a redirect as shell SYNTAX, so terminal_exec's literal argv is not a write", () => {
    // `terminal_exec` execs a binary with an argv and never evaluates shell syntax: a `>` there
    // redirects nothing, and prompting for it would train people to click through the gate.
    expect(shellCommandWriteTargets('echo "hi" > hello.txt', { shellEvaluated: false })).toEqual([]);
    // The writer COMMANDS write through argv, so they are true on both paths.
    expect(shellCommandWriteTargets("cp a.ts b.ts", { shellEvaluated: false })).toEqual(["b.ts"]);
    expect(shellCommandWriteTargets("tee out.txt", { shellEvaluated: false })).toEqual(["out.txt"]);
  });

  it("reads every redirect spelling bash writes through", () => {
    expect(shellCommandWriteTargets("npm install 1<>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install <>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install >/dev/null 2<>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install >&src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install >& src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install {fd}>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install {fd}>>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install {fd}<>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install &>>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("npm install>src/index.ts")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets('echo "x">src/index.ts')).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets("echo $(cat a>src/index.ts)")).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets('echo "$(cat a >src/index.ts)"')).toEqual(["src/index.ts"]);
    expect(shellCommandWriteTargets('npm install > "$OUT"')).toEqual(["$OUT"]);
    // A redirect inside a quoted script is still read.
    expect(shellCommandWritesFiles("sh -c 'npm install > src/index.ts'")).toBe(true);
    // Descriptor copies and closes name no file.
    expect(shellCommandWriteTargets("npm install 2>&1 >&2 3>&- 4>&3-")).toEqual([]);
    expect(shellCommandWriteTargets("npm install 0<src/index.ts")).toEqual([]);
  });

  it("de-duplicates a path written twice in one line", () => {
    expect(shellCommandWriteTargets("echo a > f.txt && echo b >> f.txt")).toEqual(["f.txt"]);
  });

  it("extracts output targets for sort, uniq, tree, and two-positional xxd while leaving single-operand reads clean", () => {
    expect(shellCommandWriteTargets("sort -o out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort --output=out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort --out=out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort -ro out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort -roout.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("uniq -c in.txt out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("tree -o tree.txt src")).toEqual(["tree.txt"]);
    expect(shellCommandWriteTargets("tree --output=tree.txt src")).toEqual(["tree.txt"]);
    expect(shellCommandWriteTargets("xxd -r in.hex out.bin")).toEqual(["out.bin"]);
    expect(shellCommandWriteTargets("xxd in.bin out.hex")).toEqual(["out.hex"]);
    expect(readOnlyBinaryWriteTargets("xxd", ["-r", "in.hex", "out.bin"])).toEqual(["out.bin"]);
    expect(readOnlyBinaryWriteTargets("sort", ["--out", "out.txt", "in.txt"])).toEqual(["out.txt"]);

    for (const command of [
      "sort in.txt",
      "uniq in.txt",
      "uniq -c in.txt",
      "tree -L 2 src",
      "xxd file.bin",
      "xxd -r in.hex",
      "xxd -r in.hex -"
    ]) {
      expect(shellCommandWriteTargets(command), command).toEqual([]);
      expect(shellCommandWritesFiles(command), command).toBe(false);
    }
  });
});
