import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  exportSettingsBundle,
  importSettingsBundle,
  settingsCommand,
  SETTINGS_PROTOCOL,
} from "./settings-command.js";

const envFor = (home: string): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, HOME: home });

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-settings-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("settings bundle", () => {
  it("exports portable settings without secret values or machine token paths", async () => {
    const env = envFor(root);
    mkdirSync(path.join(root, "profiles", "work"), { recursive: true });
    writeFileSync(
      path.join(root, "profiles.json"),
      JSON.stringify({
        protocol: "omega-profiles/v1",
        activeName: "work",
        profiles: [
          {
            name: "work",
            role: "tenant",
            createdAt: "2026-01-01T00:00:00.000Z",
            connection: {
              studioServer: "https://studio.example",
              tokenFile: "/old/laptop/studio.token",
            },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify({
        chat: {
          backend: "openai",
          mcpServers: [
            {
              name: "linear",
              url: "https://mcp.example",
              env: { API_TOKEN: "secret-value" },
              headers: { Authorization: "Bearer secret-value" },
            },
          ],
        },
        apiKey: "another-secret",
      }),
    );
    writeFileSync(
      path.join(root, "profiles", "work", "config.json"),
      JSON.stringify({ chat: { model: "gpt" } }),
    );
    writeFileSync(
      path.join(root, "plugins.json"),
      JSON.stringify({ plugins: [{ id: "example-plugin", path: "/old/laptop/plugin" }] }),
    );

    const output = path.join(root, "bundle.json");
    await exportSettingsBundle(output, env, () => new Date("2026-12-21T00:00:00.000Z"));
    const text = readFileSync(output, "utf8");
    const bundle = JSON.parse(text) as Record<string, unknown>;

    expect(bundle.protocol).toBe(SETTINGS_PROTOCOL);
    expect(text).not.toContain("secret-value");
    expect(text).not.toContain("/old/laptop/studio.token");
    expect(text).toContain("example-plugin");
    expect((bundle.scopes as Record<string, Record<string, unknown>>)["default"]!.config).toEqual({
      chat: { backend: "openai", mcpServers: [{ name: "linear", url: "https://mcp.example" }] },
    });
  });

  it("previews and then applies an import atomically while retaining local secrets", async () => {
    const env = envFor(root);
    writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify(
        {
          chat: {
            backend: "echo",
            mcpServers: [
              { name: "linear", url: "https://old.example", env: { API_TOKEN: "keep-me" } },
            ],
          },
        },
        null,
        2,
      ) + "\n",
    );
    const bundle = path.join(root, "incoming.json");
    writeFileSync(
      bundle,
      JSON.stringify({
        protocol: SETTINGS_PROTOCOL,
        version: 1,
        exportedAt: "2026-12-21T00:00:00.000Z",
        secrets: "excluded",
        profiles: { protocol: "omega-profiles/v1", activeName: "default", profiles: [] },
        scopes: {
          default: {
            config: {
              chat: {
                backend: "openai",
                mcpServers: [{ name: "linear", url: "https://new.example" }],
              },
            },
          },
        },
      }),
    );

    const preview = await importSettingsBundle(
      bundle,
      env,
      () => new Date("2026-12-21T01:00:00.000Z"),
      false,
    );
    expect(preview.changed).toBe(2);
    expect(JSON.parse(readFileSync(path.join(root, "config.json"), "utf8"))).toMatchObject({
      chat: { backend: "echo" },
    });

    const applied = await importSettingsBundle(
      bundle,
      env,
      () => new Date("2026-12-21T01:00:00.000Z"),
      true,
    );
    expect(applied.backup).toBe(path.join(root, "settings-backups", "2026-12-21T01-00-00-000Z"));
    const restored = JSON.parse(readFileSync(path.join(root, "config.json"), "utf8")) as {
      chat: { backend: string; mcpServers: [{ url: string; env: { API_TOKEN: string } }] };
    };
    expect(restored.chat.backend).toBe("openai");
    expect(restored.chat.mcpServers[0].url).toBe("https://new.example");
    expect(restored.chat.mcpServers[0].env.API_TOKEN).toBe("keep-me");
    expect(
      existsSync(path.join(root, "settings-backups", "2026-12-21T01-00-00-000Z", "config.json")),
    ).toBe(true);
  });

  it("requires explicit confirmation for a changing import", async () => {
    const env = envFor(root);
    const bundle = path.join(root, "incoming.json");
    writeFileSync(
      bundle,
      JSON.stringify({
        protocol: SETTINGS_PROTOCOL,
        version: 1,
        exportedAt: "2026-12-21T00:00:00.000Z",
        secrets: "excluded",
        profiles: { protocol: "omega-profiles/v1", activeName: "default", profiles: [] },
        scopes: { default: { config: { chat: { model: "new-model" } } } },
      }),
    );
    const output: string[] = [];
    const code = await settingsCommand(["import", bundle], {
      env,
      stdout: {
        write: (text) => {
          output.push(text);
        },
      },
    });
    expect(code).toBe(2);
    expect(output.join(" ")).toContain("Nothing changed");
    expect(existsSync(path.join(root, "config.json"))).toBe(false);
  });
});
