import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const CLI = path.resolve(import.meta.dirname, "..", "dist", "index.js");

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-bom-"));
  home = path.join(root, "home");
  mkdirSync(home);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const lab = { baseUrl: "http://127.0.0.1:9/v1", auth: "none" };
const files: [string, string][] = [
  [
    "models.yaml",
    `# Team models\r\nversion: 1\r\nproviders:\r\n  lab:\r\n    baseUrl: ${lab.baseUrl}\r\n    auth: none\r\n`,
  ],
  ["models.json", `${JSON.stringify({ version: 1, providers: { lab } }, null, 2)}\r\n`],
];

// Notepad and other Windows editors can save a file with a UTF-8 byte order mark in front.
it.each(files)(
  "the built CLI reads a %s that starts with a byte order mark",
  (name, text) => {
    writeFileSync(path.join(home, name), `\uFEFF${text}`);
    const omega = (...args: string[]) =>
      execFileSync(process.execPath, [CLI, ...args], {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" },
      });
    expect(omega("providers", "list")).toContain(`lab  ${lab.baseUrl}  keyless`);
    expect(omega("models", "validate")).not.toContain("not valid");
  },
  60_000,
);
