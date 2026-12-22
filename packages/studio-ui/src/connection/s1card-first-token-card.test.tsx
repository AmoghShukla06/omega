// @vitest-environment jsdom
// step 1 (token): behind omega serve, the first token card, before anything is pasted, names where the server token
// is, as docs/studio/serve.md says and as the rejected card does (KeyFacts.tsx ServeTokenWhere): the file given to
// --token-file, relative to the project, with a command that prints it and a copy button; or the OMEGA_SERVE_TOKEN
// variable, with no command. A page that names no source keeps the card's own words. Deterministic component
// interactions with a stubbed fetch; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import { SERVE_BODY } from "./reconnect-copy.js";
import { SERVE_TOKEN_IN_ENV } from "./key-facts-copy.js";

const NO_TOKEN = "This request carries no valid bearer token for this agent server.";
const refused = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: NO_TOKEN } }), { status: 401 }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
let meta: HTMLMetaElement | undefined;
afterEach(() => {
  act(() => root?.unmount()); host?.remove(); meta?.remove();
  root = undefined; host = undefined; meta = undefined;
  vi.unstubAllGlobals();
});

/** The page omega serve filled: its `studio-serve-token` meta names where the server reads its token. */
function servedWith(content: string): void {
  meta = document.createElement("meta");
  meta.name = "studio-serve-token";
  meta.content = content;
  document.head.append(meta);
}

/** The first card a tab with no token shows under omega serve, as the page shows it once the first answer is in. */
async function firstCard(): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(refused));
  const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return host;
}

const gateKind = (page: HTMLElement) => page.querySelector('[data-testid="gate"]')?.getAttribute("data-gate") ?? null;
const where = (page: HTMLElement) => page.querySelector('[data-testid="gate-key-where"]')?.textContent ?? null;
const command = (page: HTMLElement) => page.querySelector('[data-testid="gate-key-where"] [data-testid="token-command"]')?.textContent ?? null;
const copy = (page: HTMLElement) => page.querySelector('[data-testid="gate-key-where"] [data-testid="copy-token-command"]');

describe("step 1: the first omega serve token card names where the token is", () => {
  it("served with --token-file .omega/serve/token: names the file, the cat command and its copy button, before anything is pasted", async () => {
    servedWith("file:.omega/serve/token");
    const page = await firstCard();
    expect(gateKind(page)).toBe("no-token");
    expect(page.textContent).toContain(SERVE_BODY);
    expect(where(page)).toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
    expect(command(page)).toBe("cat .omega/serve/token");
    expect(copy(page), "the command has its copy button").not.toBeNull();
    expect(page.querySelector('[data-testid="gate-problem"]'), "nothing pasted, nothing refused").toBeNull();
  });

  it("served with OMEGA_SERVE_TOKEN: names the variable and shows no command", async () => {
    servedWith("env");
    const page = await firstCard();
    expect(gateKind(page)).toBe("no-token");
    expect(where(page)).toBe(SERVE_TOKEN_IN_ENV);
    expect(command(page)).toBeNull();
  });

  it("a page that names no source keeps the card's own words and adds no path", async () => {
    const page = await firstCard();
    expect(gateKind(page)).toBe("no-token");
    expect(page.textContent).toContain(SERVE_BODY);
    expect(where(page)).toBeNull();
  });
});
