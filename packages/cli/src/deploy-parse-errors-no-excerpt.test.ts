// the files `omega deployment check` and `omega deploy --env-file` parse report what is wrong by the parser's
// kind of error and its line (and column): never a marker the file holds, never the one character V8's
// "Unexpected token 'x'" names, and never the text of a message without V8's ", <excerpt>" clause.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnvFile } from "./deploy-command.js";
import { deploymentCommand, type DeploymentCommandIo } from "./deployment-command.js";

/** [label, file content, strings the message must never hold, what the reason must say]. */
const BAD_JSON: ReadonlyArray<readonly [string, string, readonly string[], string]> = [
  ["short whole-source file", '{"a":Z1286M}', ["Z1286M", "'Z'"], "JSON Unexpected character"],
  ["marker as the bad value", '{"pad":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa","k":OMEGA_1286_JSON_MARK}', ["OMEGA_1286_JSON_MARK", "'O'"], "JSON Unexpected character"],
  ["one-byte token", '{"a":q}', ["'q'", '"{"a":q}"'], "JSON Unexpected character"],
  ["message without the excerpt clause", "undefined", ["undefined"], "JSON syntax error"],
  ["missing comma on line 3", '{\n  "a": 1\n  "b": 2\n}', [], "JSON Expected ',' or '}' after property value at line 3 column 3"]
];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("omega deployment check --target parse errors quote nothing from the file", () => {
  it.each(BAD_JSON)("%s", async (_label, content, forbidden, reason) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-deploy-parse-"));
    roots.push(root);
    const target = path.join(root, "deployment-target.json");
    writeFileSync(target, content);
    const io: DeploymentCommandIo = { stdout: { write: () => true } };
    let message = "";
    try { await deploymentCommand(["check", "--target", target], io); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toContain(`deployment-target.json is not valid JSON: ${reason}`);
    for (const marker of forbidden) expect(message).not.toContain(marker);
  });
});

describe("omega deploy --env-file dotenv errors quote nothing from the file", () => {
  it.each([
    ["a marker", "OMEGA_1286_ENV_MARK"],
    ["a one-byte line", "Q"]
  ])("names the line of %s and never its text", (_label, line) => {
    let message = "";
    try { parseEnvFile(`OK=1\n${line}\n`, "prod.env"); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toContain("prod.env: line 2 is not NAME=value");
    expect(message).not.toContain(line === "Q" ? " Q" : line);
  });
});
