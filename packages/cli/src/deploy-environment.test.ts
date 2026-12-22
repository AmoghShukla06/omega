import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { readControlPlaneToken, remoteStatusCommand } from "./deploy-connection-output.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function root() {
  const value = await mkdtemp(path.join(tmpdir(), "ref2203-ed-"));
  roots.push(value);
  return value;
}

describe("omega deploy: control-plane token from the environment", () => {
  it("ED01", async () => {
    const directory = await root();
    const project = path.join(directory, "project");
    await cp(
      fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)),
      project,
      { recursive: true },
    );
    const token = randomUUID();
    const issued = randomUUID();
    const lines: string[] = [];
    let authorized = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      authorized = new Headers(init?.headers).get("authorization") === `Bearer ${token}`;
      return new Response(
        JSON.stringify({
          id: "fixture",
          name: "serve-fixture",
          revision: 1,
          status: "live",
          url: "https://serve.example",
          studioUrl: null,
          message: null,
          accessToken: issued,
        }),
        { status: 201 },
      );
    });
    const code = await deployCommand(
      ["--project", project, "--control-plane", "https://deploy.example", "--json"],
      {
        env: { OMEGA_CONTROL_PLANE_TOKEN: token },
        print: (line) => lines.push(line),
        printError: (line) => lines.push(line),
      },
    );
    expect(code === 0 && authorized, "ED01 env deploy authenticates").toBe(true);
    const result = lines.length === 1 && lines[0]!.startsWith("{") ? JSON.parse(lines[0]!) : {};
    expect(typeof result.tokenFile === "string", "ED01 one-time issued credential retained").toBe(
      true,
    );
    const stored =
      typeof result.tokenFile === "string" ? await readFile(result.tokenFile, "utf8") : "";
    expect(stored.trim() === issued, "ED01 issued token stays recoverable").toBe(true);
    expect(
      !lines.join("").includes(token) && !lines.join("").includes(issued),
      "ED01 no credential output",
    ).toBe(true);
  });
  it("ED02", async () => {
    const file = path.join(await root(), "fixture");
    const token = randomUUID();
    await writeFile(file, token, { mode: 0o600 });
    vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", randomUUID());
    expect(readControlPlaneToken(file) === token, "ED02 explicit file still wins").toBe(true);
  });
  it("ED03", () => {
    const token = randomUUID();
    vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", token);
    expect(readControlPlaneToken(undefined) === token, "ED03 env input usable").toBe(true);
    const command = remoteStatusCommand("https://deploy.example", undefined, "fixture");
    expect(
      !command.includes("--token-file") && !command.includes(token),
      "ED03 recovery command uses inherited env",
    ).toBe(true);
  });
  it("ED04", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const lines: string[] = [];
    const code = await deployCommand(
      ["status", "--control-plane", "https://deploy.example", "--name", "fixture"],
      {
        env: { OMEGA_CONTROL_PLANE_TOKEN: "" },
        print: (line) => lines.push(line),
        printError: (line) => lines.push(line),
      },
    );
    expect(
      code === 1 && fetch.mock.calls.length === 0,
      "ED04 invalid env refuses before request",
    ).toBe(true);
  });
});
