import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let root = "";
let sandbox: LocalSandbox;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-name-patterns-"));
  for (const file of [".env", "pkg/.env", ".ssh/id", ".git/config", "app.js"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".git", ".env", ".ssh"],
      forbiddenNames: [".git", ".env", ".env.*", ".ssh"],
    },
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const refusal = async (text: string) =>
  (await sandbox.inspectCommand({ command: "bash", args: ["-c", text] })).refusal;

describe("a protected name before the first wildcard of a quoted pattern", () => {
  it.each([
    ["find . -name '.env*'", ".env"],
    ["find . -name '.env.*' -exec cat {} +", ".env"],
    ["find . -name '.env.local*'", ".env.local"],
    ['find . -type f -iname ".env?*" -print0', ".env"],
    ["find . -path './pkg/.env*'", "pkg/.env"],
    ["cd pkg && find . -name '.env*'", ".env"],
    ["find . -name '.ssh*'", ".ssh"],
    ["rg KEY -g '.env*'", ".env"],
    ["rg KEY --glob='.env.*'", ".env"],
  ])("is refused: %s", async (text, matched) => {
    expect(await refusal(text)).toContain(`protected path: ${matched}`);
  });

  it.each([
    "find . -not -name '.env*'",
    "find . -name '.env*' -prune -o -name '*.js' -print",
    "grep -rn KEY . --exclude='.env*'",
    "grep -rn KEY . --exclude='.env.*' --include='*.js'",
    "rg KEY -g '!.env*'",
    "find . -name '.git*'",
    "find . -name '.gitignore*'",
    "find . -name '.envrc*'",
    "find . -name '.environment*'",
    "find . -name '*.env.js'",
    "find . -name '*.js'",
    "find . -name '.env.example*'",
    "grep -rn 'process.env.*' .",
  ])("is not refused: %s", async (text) => {
    expect(await refusal(text)).toBeUndefined();
  });
});
