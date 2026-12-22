// under omega serve the key card names the token file the server reads. The page as served (the built
// index.html, filled at serve time) carries where the token comes from: the --token-file path, relative to the project
// when it is inside it, or the OMEGA_SERVE_TOKEN variable. The card's recovery command prints that file; with the
// variable it names the variable and shows no command. No token value or digest is in the page.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { indexHtml } from "../../build/app-bundle.mjs";
import * as appFiles from "../node/app-files.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { loadKeyFacts } from "./key-facts-load.js";
import { ReconnectView } from "./ReconnectView.js";

const ORIGIN = "http://127.0.0.1:8123";
const PROJECT = "/srv/agent";
const SERVE_HEALTH = { status: "ok", worker: "ready", deployment: null, stopped: null };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const decode = (value: string) => value.replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));

/** The page as omega serve sends it, for a token read as `source` says. */
function servedPage(source: unknown): string {
  const fill = (appFiles as unknown as Record<string, unknown>).studioUiPageHtml as (html: string, values: object) => string;
  return fill(indexHtml("main-TEST.js", "main-TEST.css"), { nonce: "nonce-TEST", embedders: [], serveToken: source });
}

/** A document whose `meta[name="…"]` lookups read the served page's head. */
function documentOf(page: string) {
  return {
    querySelector: (selector: string) => {
      const name = /^meta\[name="([^"]+)"\]$/.exec(selector)?.[1];
      const content = name === undefined ? undefined : new RegExp(`<meta name="${name}" content="([^"]*)">`).exec(page)?.[1];
      return content === undefined ? null : { getAttribute: (attribute: string) => attribute === "content" ? decode(content) : null };
    }
  };
}

/** The key card a tab with no token shows under omega serve, on the served page. */
async function cardOn(page: string): Promise<string> {
  const document = documentOf(page);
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

afterEach(() => { vi.unstubAllGlobals(); });

describe("the serve key card names the token file serve reads", () => {
  it("served with --token-file .omega/studio.token: the card names .omega/studio.token and its command is cat .omega/studio.token", async () => {
    const page = servedPage({ kind: "file", file: `${PROJECT}/.omega/studio.token`, project: PROJECT });
    expect(page).toContain('<meta name="studio-serve-token" content="file:.omega/studio.token">');
    const html = await cardOn(page);
    expect(html).toContain('data-server="serve"');
    expect(text(html)).toContain(".omega/studio.token");
    expect(html).toContain('<code data-testid="token-command">cat .omega/studio.token</code>');
    expect(html).toContain('aria-label="Copy cat .omega/studio.token"');
    expect(html).not.toContain(".omega/serve/token");
  });

  it("served with the default token file: the card names .omega/serve/token and its command is cat .omega/serve/token", async () => {
    const page = servedPage({ kind: "file", file: `${PROJECT}/.omega/serve/token`, project: PROJECT });
    expect(page).toContain('<meta name="studio-serve-token" content="file:.omega/serve/token">');
    const html = await cardOn(page);
    expect(html).toContain('data-server="serve"');
    expect(text(html)).toContain(".omega/serve/token");
    expect(html).toContain('<code data-testid="token-command">cat .omega/serve/token</code>');
    expect(html).not.toContain("studio.token");
  });

  it("served with OMEGA_SERVE_TOKEN and no file: the card says the token is in that variable and shows no cat command", async () => {
    const page = servedPage({ kind: "env" });
    expect(page).toContain('<meta name="studio-serve-token" content="env">');
    const html = await cardOn(page);
    expect(html).toContain('data-server="serve"');
    expect(text(html)).toMatch(/The token is in the OMEGA_SERVE_TOKEN variable/);
    expect(html).not.toContain('data-testid="token-command"');
    expect(html).not.toMatch(/\bcat\s/);
    expect(html).not.toContain(".omega/serve/token");
    expect(html).not.toContain("--token-file");
  });
});
