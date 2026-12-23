import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  pluginSecretsPath,
  readPluginSecretValuesSync,
  removePluginSecrets,
  setPluginSecrets,
} from "./plugin-secrets.js";

let box: string;
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-plugin-secrets-"));
});
afterEach(() => rmSync(box, { recursive: true, force: true }));

it("names a broken secrets file without quoting what it holds, and leaves it as it was", () => {
  const env = { OMEGA_HOME: path.join(box, "home") };
  const file = pluginSecretsPath(env);
  mkdirSync(path.dirname(file), { mode: 0o700 });
  const broken = '{"other@/x":{"KEY":OTHER-VALUE"}}';
  writeFileSync(file, broken, { mode: 0o600 });
  for (const run of [
    () => setPluginSecrets("mine@/y", { TOK: "new" }, env),
    () => removePluginSecrets("mine", env),
  ]) {
    expect(run).toThrow(`${file} is not valid JSON.`);
    expect(run).not.toThrow(/OTHER/u);
  }
  expect(readPluginSecretValuesSync(env)).toEqual({});
  expect(readFileSync(file, "utf8")).toBe(broken);
});
