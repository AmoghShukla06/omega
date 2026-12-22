// the served page carries no absolute path of a token file outside the project. omega serve fills the
// `studio-serve-token` meta with `file:~/<path>` for a file under the home folder and `outside:<file name>` for one
// elsewhere; a file in the project keeps its relative path (or `file:./<relative>` when its first segment is `~`).
// The key card names `~/…` and prints it with a command that runs on the machine omega serve runs on; for
// `outside:<name>` it names the file and shows no command.
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DEFAULT_HOME = path.resolve("/home/alice");
const osMock = vi.hoisted(() => ({ homedir: vi.fn<() => string>() }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: osMock.homedir }, homedir: osMock.homedir };
});

import { studioUiPageHtml, studioUiServeTokenMeta } from "../node/app-files.js";
import { indexHtml } from "../../build/app-bundle.mjs";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { CopyButton } from "./CopyButton.js";
import { ServeTokenWhere } from "./KeyFacts.js";
import { serveTokenCommand } from "./key-facts-copy.js";
import { loadKeyFacts } from "./key-facts-load.js";
import { ReconnectView } from "./ReconnectView.js";

const ORIGIN = "http://127.0.0.1:8123";
const PROJECT = path.resolve("/srv/agent");
const HOME = DEFAULT_HOME;
const SERVE_HEALTH = { status: "ok", worker: "ready", deployment: null, stopped: null };
const OUTSIDE_WORDS = (name: string) => `omega serve reads it from the file you gave --token-file (${name}), outside this project.`;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const file = (name: string, project: string = PROJECT) => ({ kind: "file", file: name, project }) as const;
const ELSEWHERE = path.resolve("/var/tmp/x/serve-token");

function stubPage(meta: string): void {
  const document = { querySelector: (selector: string) => !selector.includes("studio-serve-token") ? null : { getAttribute: () => meta } };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { location: { origin: ORIGIN }, document });
}

/** The first key card a tab with no token shows under omega serve, with the page's `studio-serve-token` meta holding `meta`. */
async function cardWith(meta: string): Promise<string> {
  stubPage(meta);
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.endsWith("/health") ? json(200, SERVE_HEALTH) : json(401, { error: { code: "unauthorized", message: "no" } });
  }));
  await loadKeyFacts();
  const connection = new StudioConnection(ORIGIN, undefined);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}

/** The rejected card's where-the-token-is block, with the page's meta holding `meta`. */
function whereWith(meta: string): string {
  stubPage(meta);
  return renderToStaticMarkup(<ServeTokenWhere CopyButton={CopyButton} />);
}

beforeEach(() => { osMock.homedir.mockReset(); osMock.homedir.mockReturnValue(HOME); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the studio-serve-token meta for a token file outside the project", () => {
  it("a file in the project keeps its path relative to the project", () => {
    expect(studioUiServeTokenMeta(file(path.join(PROJECT, ".omega", "serve", "token")))).toBe(`file:${path.join(".omega", "serve", "token")}`);
    const homeProject = path.join(HOME, "agent");
    expect(studioUiServeTokenMeta(file(path.join(homeProject, ".omega", "studio.token"), homeProject))).toBe(`file:${path.join(".omega", "studio.token")}`);
  });

  it("a project file under a directory named ~ uses file:./ so the card treats it as a project path", async () => {
    const meta = studioUiServeTokenMeta(file(path.join(PROJECT, "~", "token")));
    expect(meta).toBe(`file:./${path.join("~", "token")}`);
    const html = await cardWith(meta);
    expect(html).toContain('<code data-testid="token-file">./~/token</code>');
    expect(text(html)).toContain("To print the token, run this in your project: cat './~/token'");
    expect(html).toContain('<code data-testid="token-command">cat &#x27;./~/token&#x27;</code>');
    const where = whereWith(meta);
    expect(text(where)).toContain("To print the token, run this in your project: cat './~/token'");
  });

  it("a file under the home folder is ~/ and its path relative to home, with / separators", () => {
    expect(studioUiServeTokenMeta(file(path.join(HOME, "keys", "serve-token")))).toBe("file:~/keys/serve-token");
    expect(studioUiServeTokenMeta(file(path.join(HOME, "my keys", "serve token")))).toBe("file:~/my keys/serve token");
    const homeProject = path.join(HOME, "agent");
    expect(studioUiServeTokenMeta(file(path.join(HOME, "keys", "serve-token"), homeProject))).toBe("file:~/keys/serve-token");
  });

  it("a file outside both the project and the home folder is outside: and its name only", () => {
    expect(studioUiServeTokenMeta(file(ELSEWHERE))).toBe("outside:serve-token");
    expect(studioUiServeTokenMeta(file(path.resolve("/srv/agent-b/token")))).toBe("outside:token");
  });

  it("a root home folder (/) does not treat outside files as under home", () => {
    osMock.homedir.mockReturnValue(path.parse(PROJECT).root);
    expect(studioUiServeTokenMeta(file(path.resolve("/etc/omega/token")))).toBe("outside:token");
    expect(studioUiServeTokenMeta(file(path.resolve("/home/alice/keys/t")))).toBe("outside:t");
  });

  it("an empty or throwing homedir() falls back to outside:<name> without throwing", () => {
    osMock.homedir.mockReturnValue("");
    expect(studioUiServeTokenMeta(file(path.resolve("/etc/omega/token")))).toBe("outside:token");
    expect(studioUiServeTokenMeta(file(ELSEWHERE))).toBe("outside:serve-token");
    osMock.homedir.mockImplementation(() => { throw new Error("no home"); });
    expect(() => studioUiServeTokenMeta(file(ELSEWHERE))).not.toThrow();
    expect(studioUiServeTokenMeta(file(ELSEWHERE))).toBe("outside:serve-token");
    expect(studioUiServeTokenMeta(file(path.resolve("/home/alice/keys/t")))).toBe("outside:t");
  });

  it("no value for a file outside the project holds the home folder's path", () => {
    const values = [
      path.join(HOME, "keys", "serve-token"), path.join(HOME, "a", "b", "c"), ELSEWHERE, path.resolve("/etc/omega/token")
    ].map((name) => studioUiServeTokenMeta(file(name)));
    for (const value of values) expect(value).not.toContain(HOME);
    const page = studioUiPageHtml(indexHtml("main-TEST.js", "main-TEST.css"), { nonce: "n", embedders: [], serveToken: file(path.join(HOME, "keys", "serve-token")) });
    expect(page).toContain('<meta name="studio-serve-token" content="file:~/keys/serve-token">');
    expect(page).not.toContain(HOME);
  });
});

describe("the key card for a token file outside the project", () => {
  it("file:~/keys/serve-token: the card names ~/keys/serve-token and prints it on the machine omega serve runs on", async () => {
    const html = await cardWith("file:~/keys/serve-token");
    expect(html).toContain('<code data-testid="token-file">~/keys/serve-token</code>');
    expect(text(html)).toContain("To print the token, run this on the machine omega serve runs on: cat ~/keys/serve-token");
    expect(html).toContain('<code data-testid="token-command">cat ~/keys/serve-token</code>');
    const where = whereWith("file:~/keys/serve-token");
    expect(where).toContain('<code data-testid="token-file">~/keys/serve-token</code>');
    expect(text(where)).toContain("To print the token, run this on the machine omega serve runs on: cat ~/keys/serve-token");
  });

  it("outside:serve-token: the card names the file outside the project, with no command and no copy button", async () => {
    const html = await cardWith("outside:serve-token");
    expect(plain(html)).toContain(OUTSIDE_WORDS("serve-token"));
    expect(html).toContain('<code data-testid="token-file">serve-token</code>');
    expect(html).not.toContain('data-testid="token-command"');
    expect(html).not.toContain('data-testid="copy-token-command"');
    expect(text(html)).toContain("Paste the token here, not the sha256: digest that omega serve token prints.");
    const where = whereWith("outside:serve-token");
    expect(where).toContain('data-testid="gate-key-where"');
    expect(plain(where)).toBe(OUTSIDE_WORDS("serve-token"));
    expect(where).toContain('<code data-testid="token-file">serve-token</code>');
    expect(where).not.toContain('data-testid="token-command"');
    expect(where).not.toContain('data-testid="copy-token-command"');
  });

  it("a bare outside: prefix names no source", () => {
    expect(whereWith("outside:")).toBe("");
  });
});

describe("the command for a ~/ path", () => {
  it("keeps ~/ unquoted for the shell and quotes only the rest when it needs quoting", () => {
    expect(serveTokenCommand("~/k/t")).toBe("cat ~/k/t");
    expect(serveTokenCommand("~/keys/serve-token")).toBe("cat ~/keys/serve-token");
    expect(serveTokenCommand("~/my keys/t")).toBe("cat ~/'my keys/t'");
    expect(serveTokenCommand("~/my keys/serve token")).toBe("cat ~/'my keys/serve token'");
    expect(serveTokenCommand("~/it's")).toBe("cat ~/'it'\\''s'");
  });
});
