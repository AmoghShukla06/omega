// around the card: the `studio-serve-token` meta value omega serve fills (a path relative to the project
// when the file is in it, else ~/<path> under the home folder or outside:<file name>), the command that prints a file
// whose path needs shell quoting, the card for a file outside the project, and the general words when the page names no
// source (omega dev, or an unfilled meta).
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const homedir = () => path.resolve("/home/alice");
  return { ...actual, default: { ...actual, homedir }, homedir };
});

import { indexHtml, SERVE_TOKEN_PLACEHOLDER } from "../../build/app-bundle.mjs";
import { STUDIO_UI_SERVE_TOKEN_PLACEHOLDER, studioUiPageHtml, studioUiServeTokenMeta } from "../node/app-files.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { serveTokenCommand } from "./key-facts-copy.js";
import { loadKeyFacts } from "./key-facts-load.js";
import { ReconnectView } from "./ReconnectView.js";

const ORIGIN = "http://127.0.0.1:8123";
const PROJECT = path.resolve("/srv/agent");
const SERVE_HEALTH = { status: "ok", worker: "ready", deployment: null, stopped: null };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

/** The key card a tab with no token shows under omega serve, with the page's `studio-serve-token` meta holding `meta`. */
async function cardWith(meta: string | null): Promise<string> {
  const document = { querySelector: (selector: string) => meta === null || !selector.includes("studio-serve-token") ? null : { getAttribute: () => meta } };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { location: { origin: ORIGIN }, document });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.endsWith("/health") ? json(200, SERVE_HEALTH) : json(401, { error: { code: "unauthorized", message: "no" } });
  }));
  await loadKeyFacts();
  const connection = new StudioConnection(ORIGIN, undefined);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}

const GENERAL_WORDS =
  "Studio Studio needs the server token. This page needs the access token for this omega serve server. " +
  "The token is in the file omega serve reads with --token-file: .omega/serve/token when omega serve token created it. " +
  "OMEGA_SERVE_TOKEN can hold it too, when it holds the token and not its sha256: digest. " +
  "To print the token, run this where you ran omega serve token: cat .omega/serve/token " +
  "Paste the token here, not the sha256: digest that omega serve token prints. The access token Open";

afterEach(() => { vi.unstubAllGlobals(); });

describe("the studio-serve-token meta", () => {
  it("is the path relative to the project for a file in it, outside:<name> for one outside project and home, env for the variable, empty for none", () => {
    const file = (name: string) => ({ kind: "file", file: name, project: PROJECT }) as const;
    expect(studioUiServeTokenMeta(file(path.join(PROJECT, ".omega", "studio.token")))).toBe(`file:${path.join(".omega", "studio.token")}`);
    expect(studioUiServeTokenMeta(file(path.join(PROJECT, "..token", "t")))).toBe(`file:${path.join("..token", "t")}`);
    expect(studioUiServeTokenMeta(file(path.resolve("/etc/omega/token")))).toBe("outside:token");
    expect(studioUiServeTokenMeta(file(path.resolve("/srv/agent-b/token")))).toBe("outside:token");
    expect(studioUiServeTokenMeta(file(PROJECT))).toBe("outside:agent");
    expect(studioUiServeTokenMeta({ kind: "env" })).toBe("env");
    expect(studioUiServeTokenMeta(undefined)).toBe("");
  });

  it("is in the built index.html with its placeholder, which a page filled for omega dev leaves empty", () => {
    expect(SERVE_TOKEN_PLACEHOLDER).toBe(STUDIO_UI_SERVE_TOKEN_PLACEHOLDER);
    const html = indexHtml("main-TEST.js", "main-TEST.css");
    expect(html).toContain(`<meta name="studio-serve-token" content="${STUDIO_UI_SERVE_TOKEN_PLACEHOLDER}">`);
    const dev = studioUiPageHtml(html, { nonce: "n", embedders: [] });
    expect(dev).toContain('<meta name="studio-serve-token" content="">');
    expect(dev).not.toMatch(/__OMEGA_STUDIO_[A-Z_]+__/);
  });
});

describe("the card for a named token file", () => {
  it("quotes a path for the shell when it needs quoting", () => {
    expect(serveTokenCommand(".omega/studio.token")).toBe("cat .omega/studio.token");
    expect(serveTokenCommand("tokens/my token")).toBe("cat 'tokens/my token'");
    expect(serveTokenCommand("it's")).toBe("cat 'it'\\''s'");
    expect(serveTokenCommand("$(id)")).toBe("cat '$(id)'");
    expect(serveTokenCommand("-token")).toBe("cat ./-token");
    expect(serveTokenCommand("=token")).toBe("cat ./=token");
  });

  it("a file outside the project: the card names the absolute path and says where to run its command", async () => {
    const html = await cardWith("file:/etc/omega/token");
    expect(text(html)).toContain("The token is in the file this server reads with --token-file: /etc/omega/token");
    expect(text(html)).toContain("To print the token, run this on the machine omega serve runs on: cat /etc/omega/token");
    expect(html).toContain('<code data-testid="token-command">cat /etc/omega/token</code>');
  });

  it("a file in the project: the card says to run its command in the project", async () => {
    const html = await cardWith("file:.omega/studio.token");
    expect(text(html)).toBe(
      "Studio Studio needs the server token. This page needs the access token for this omega serve server. " +
      "The token is in the file this server reads with --token-file: .omega/studio.token " +
      "To print the token, run this in your project: cat .omega/studio.token " +
      "Paste the token here, not the sha256: digest that omega serve token prints. The access token Open"
    );
  });

  it.each([
    { name: "no meta", meta: null },
    { name: "an empty meta (omega dev fills it so)", meta: "" },
    { name: "an unfilled placeholder", meta: STUDIO_UI_SERVE_TOKEN_PLACEHOLDER },
    { name: "a bare file: prefix", meta: "file:" }
  ])("$name: the card keeps its general words", async ({ meta }) => {
    expect(text(await cardWith(meta))).toBe(GENERAL_WORDS);
  });
});
