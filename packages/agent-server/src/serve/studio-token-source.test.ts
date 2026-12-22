// `omega serve` tells its Studio page where it read the token, for the key card: the built page's
// `studio-serve-token` meta holds the --token-file path relative to the project when the file is in it, else ~/<path>
// under the home folder or outside:<file name>, or `env` for OMEGA_SERVE_TOKEN, and is empty when no source is given.
// The page holds no token and no digest. Deterministic: the serve fixture, a loopback port, the built Studio page.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => path.resolve("/home/alice");
  return { ...actual, default: { ...actual, homedir }, homedir };
});

import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken, serveTokenDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-studio-token-source-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function servedPage(tokenSource: AgentServerOptions["tokenSource"]): Promise<{ html: string; token: string }> {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${handles.length}-${Math.random().toString(36).slice(2)}.sqlite`),
    ...(tokenSource === undefined ? {} : { tokenSource })
  });
  handles.push(handle);
  const response = await fetch(`http://127.0.0.1:${handle.port}/`);
  expect(response.status).toBe(200);
  return { html: await response.text(), token };
}
const serveTokenMeta = (html: string) => /<meta name="studio-serve-token" content="([^"]*)">/.exec(html)?.[1];

describe("omega serve names its token source on the Studio page", () => {
  it.each([
    { name: "--token-file .omega/studio.token in the project", source: { kind: "file", file: path.join(FIXTURE, ".omega", "studio.token") }, meta: `file:${path.join(".omega", "studio.token")}` },
    { name: "the default token file", source: { kind: "file", file: path.join(FIXTURE, ".omega", "serve", "token") }, meta: `file:${path.join(".omega", "serve", "token")}` },
    { name: "a token file outside the project", source: { kind: "file", file: path.resolve("/etc/omega/token") }, meta: "outside:token" },
    { name: "OMEGA_SERVE_TOKEN", source: { kind: "env" }, meta: "env" },
    { name: "no source given", source: undefined, meta: "" }
  ] as const)("$name: the meta reads '$meta'", async ({ source, meta }) => {
    const { html, token } = await servedPage(source);
    expect(serveTokenMeta(html)).toBe(meta);
    expect(html).not.toContain(token);
    expect(html).not.toContain(serveTokenDigest(token));
    expect(html).not.toContain("__OMEGA_STUDIO_");
  });
});
