// the Studio page as served names where omega serve read its bearer token, for the key card: its
// `studio-serve-token` meta holds `file:` and the --token-file path (relative to the project when the file is in it,
// else ~/<path> under the home folder), `outside:<file name>` elsewhere, or `env` (OMEGA_SERVE_TOKEN); under omega dev
// it is empty. The page carries no token and no digest.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => path.resolve("/home/alice");
  return { ...actual, default: { ...actual, homedir }, homedir };
});

import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import {
  findStudioUiApp, STUDIO_UI_EMBEDDERS_PLACEHOLDER, STUDIO_UI_NONCE_PLACEHOLDER, STUDIO_UI_SERVE_TOKEN_PLACEHOLDER, type StudioUiServeTokenSource
} from "@omega/studio-ui";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { setStudioUiLocatorForTests } from "./ui-assets.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
const SCRIPT = "main-ABC123.js";
const PROJECT = path.resolve("/srv/agent");

let dir = "";
let restore: () => void = () => undefined;
const servers: StudioServerHandle[] = [];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-studio-ui-serve-token-"));
  await mkdir(path.join(dir, "assets"));
  await writeFile(path.join(dir, "assets", SCRIPT), "console.log('page');");
  await writeFile(path.join(dir, "index.html"),
    `<!doctype html><html><head><meta name="studio-embedders" content="${STUDIO_UI_EMBEDDERS_PLACEHOLDER}">` +
    `<meta name="studio-serve-token" content="${STUDIO_UI_SERVE_TOKEN_PLACEHOLDER}">` +
    `<script type="module" src="/assets/${SCRIPT}" nonce="${STUDIO_UI_NONCE_PLACEHOLDER}"></script></head><body><div id="root"></div></body></html>`);
  await writeFile(path.join(dir, "asset-manifest.json"), JSON.stringify({
    protocol: "studio-ui-assets/1",
    files: [{ name: SCRIPT, contentType: "text/javascript; charset=utf-8", bytes: 10, gzipBytes: 10, initial: true }],
    budgets: { initialGzipBytes: 20, totalGzipBytes: 20, initialLimitGzipBytes: 460800, totalLimitGzipBytes: 921600 }
  }));
});
afterEach(async () => { restore(); await Promise.all(servers.splice(0).map((server) => server.close())); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

async function served(serveTokenSource?: StudioUiServeTokenSource): Promise<{ html: string; token: string }> {
  restore = setStudioUiLocatorForTests(() => findStudioUiApp([dir]));
  const server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore(), ...(serveTokenSource === undefined ? {} : { serveTokenSource }) });
  servers.push(server);
  const page = await fetch(`${server.url}/`);
  expect(page.status).toBe(200);
  return { html: await page.text(), token: server.token };
}
const serveTokenMeta = (html: string) => /<meta name="studio-serve-token" content="([^"]*)">/.exec(html)?.[1];

describe("the served page names where omega serve read its token", () => {
  it.each([
    { name: "a token file in the project", source: { kind: "file", file: path.join(PROJECT, ".omega", "studio.token"), project: PROJECT }, meta: `file:${path.join(".omega", "studio.token")}` },
    { name: "the default token file", source: { kind: "file", file: path.join(PROJECT, ".omega", "serve", "token"), project: PROJECT }, meta: `file:${path.join(".omega", "serve", "token")}` },
    { name: "a token file outside the project", source: { kind: "file", file: path.resolve("/etc/omega/token"), project: PROJECT }, meta: "outside:token" },
    { name: "a sibling folder's file", source: { kind: "file", file: path.resolve("/srv/agent-b/token"), project: PROJECT }, meta: "outside:token" },
    { name: "OMEGA_SERVE_TOKEN", source: { kind: "env" }, meta: "env" }
  ] as const)("$name: the meta reads $meta", async ({ source, meta }) => {
    const { html, token } = await served(source);
    expect(html).not.toContain(STUDIO_UI_SERVE_TOKEN_PLACEHOLDER);
    expect(serveTokenMeta(html)).toBe(meta);
    expect(html).not.toContain(token);
    expect(html).not.toContain("sha256:");
  });

  it("under omega dev (no source given) the meta is empty, and the key card keeps its general words", async () => {
    const { html } = await served();
    expect(html).not.toContain(STUDIO_UI_SERVE_TOKEN_PLACEHOLDER);
    expect(serveTokenMeta(html)).toBe("");
  });

  it("a path with quotes or markup is escaped in the attribute, and a filled value is not filled again", async () => {
    const file = path.join(PROJECT, `a"b<c>&'${STUDIO_UI_NONCE_PLACEHOLDER}`);
    const { html } = await served({ kind: "file", file, project: PROJECT });
    expect(serveTokenMeta(html)).toBe(`file:a&#34;b&#60;c&#62;&#38;&#39;${STUDIO_UI_NONCE_PLACEHOLDER}`);
    expect(html.match(/<meta /g)).toHaveLength(2);
  });
});
