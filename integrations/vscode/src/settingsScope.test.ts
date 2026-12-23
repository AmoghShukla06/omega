import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

interface Setting {
  readonly type?: string;
  readonly enum?: readonly string[];
  readonly scope?: string;
}

const manifest = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as {
  contributes: { configuration: { properties: Record<string, Setting> } };
};
const settings = Object.entries(manifest.contributes.configuration.properties);

/** An on/off setting or a fixed list of choices cannot name a program, a path, an address or a variable. Any other value can. */
const takesFreeValue = (setting: Setting): boolean =>
  setting.type !== "boolean" && setting.enum === undefined;

describe("extension settings", () => {
  it("reads every setting that takes a free value from user or remote settings only", () => {
    // VS Code ignores a project's value for these two scopes. Without a scope a project can set the value.
    const unsafe = settings
      .filter(
        ([, setting]) =>
          takesFreeValue(setting) && setting.scope !== "machine" && setting.scope !== "application",
      )
      .map(([name]) => name);
    expect(unsafe).toEqual([]);
  });

  it("covers the program the extension starts, its arguments and the addresses of the bridge", () => {
    const checked = settings.filter(([, setting]) => takesFreeValue(setting)).map(([name]) => name);
    expect(checked).toEqual([
      "omega.acp.command",
      "omega.acp.args",
      "omega.ideBridge.host",
      "omega.ideBridge.publicHost",
    ]);
  });
});
