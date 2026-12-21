// @vitest-environment jsdom
// step 1 (token): a key omega serve refuses reaches the rejected card, and that card names where the server token is,
// read from the page's `studio-serve-token` meta (the file given to --token-file and a command that prints it, or the
// OMEGA_SERVE_TOKEN variable): a wrong token pasted on the first card, and a token this tab signed in with that the server
// refuses later in the same page load (rotated or expired). The first card, before anything is pasted, names no path
// (tt6-serve-digest.spec.ts). Deterministic component interactions with a stubbed fetch; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import * as copy from "./reconnect-copy.js";
import { SERVE_TOKEN_IN_ENV } from "./key-facts-copy.js";

const NO_TOKEN = "This request carries no valid bearer token for this agent server.";
const NOT_ACCEPTED = "This request's bearer token is not accepted by this agent server. Check the token and send it again.";
const DEV_REFUSAL = "This request carries no valid Studio token. Open Studio from the link omega dev printed.";
const DEV_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const info = (name: string) => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024 }, caller: null
});
const ok = (name: string) => () => Promise.resolve(new Response(JSON.stringify(info(name)), { status: 200 }));
const refusedBy = (message: string) => () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
let meta: HTMLMetaElement | undefined;
afterEach(() => {
  act(() => root?.unmount()); host?.remove(); meta?.remove();
  root = undefined; host = undefined; meta = undefined;
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

/** The page omega serve filled: its `studio-serve-token` meta names where the server reads its token. */
function servedWith(content: string): void {
  meta = document.createElement("meta");
  meta.name = "studio-serve-token";
  meta.content = content;
  document.head.append(meta);
}

async function show(connection: StudioConnection): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await settle();
  return host;
}

async function paste(page: HTMLElement, text: string): Promise<void> {
  const field = page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await vi.waitFor(() => { if (page.querySelector('[data-testid="gate"]')?.getAttribute("data-gate") !== "rejected") throw new Error("not refused"); });
  await settle();
}

const gateKind = (page: HTMLElement) => page.querySelector('[data-testid="gate"]')?.getAttribute("data-gate") ?? null;
const title = (page: HTMLElement) => page.querySelector("#gate-title")?.textContent ?? null;
const problem = (page: HTMLElement) => page.querySelector('[data-testid="gate-problem"]')?.textContent ?? null;
const where = (page: HTMLElement) => page.querySelector('[data-testid="gate-key-where"]')?.textContent ?? null;
const command = (page: HTMLElement) => page.querySelector('[data-testid="gate-key-where"] [data-testid="token-command"]')?.textContent ?? null;

describe("a wrong server token pasted on the first card", () => {
  it("reaches the rejected card at once, with the refusal and the token file omega serve reads and a command that prints it", async () => {
    servedWith("file:.omega/serve/token");
    let answer = refusedBy(NO_TOKEN);
    vi.stubGlobal("fetch", vi.fn(() => answer()));
    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    await connection.probe();
    const page = await show(connection);
    expect(gateKind(page)).toBe("no-token");
    expect(where(page), "the first card names the token file").toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
    answer = refusedBy(NOT_ACCEPTED);
    await paste(page, "sk-not-the-token-0000");
    expect(gateKind(page)).toBe("rejected");
    expect(problem(page)).toBe(`${copy.SERVE_REJECTED} ${copy.NEXT_STEP_SERVER_TOKEN}`);
    expect(where(page)).toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
    expect(command(page)).toBe("cat .omega/serve/token");
    expect(page.textContent).not.toContain("sk-not-the-token-0000");
  });

  it("names the OMEGA_SERVE_TOKEN variable, with no command, when the server read its token from it", async () => {
    servedWith("env");
    let answer = refusedBy(NO_TOKEN);
    vi.stubGlobal("fetch", vi.fn(() => answer()));
    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    await connection.probe();
    const page = await show(connection);
    answer = refusedBy(NOT_ACCEPTED);
    await paste(page, "sk-not-the-token-0000");
    expect(gateKind(page)).toBe("rejected");
    expect(where(page)).toBe(SERVE_TOKEN_IN_ENV);
    expect(command(page)).toBeNull();
  });
});

describe("a token this tab signed in with, refused later in the same page load (rotated or expired)", () => {
  it("behind omega serve: the rejected card says the server token changed and names the token file and its command", async () => {
    servedWith("file:.omega/serve/token");
    let answer = ok("omega serve");
    vi.stubGlobal("fetch", vi.fn(() => answer()));
    const connection = new StudioConnection("http://127.0.0.1:8080", "sk-serve-token-0001");
    await connection.probe();
    expect(connection.gate.kind).toBe("ready");
    answer = refusedBy(NOT_ACCEPTED);
    await connection.probe();
    const page = await show(connection);
    expect(gateKind(page)).toBe("rejected");
    expect(title(page)).toBe(copy.SERVE_CHANGED_TITLE);
    expect(problem(page)).toBe(`${copy.SERVE_TOKEN_CHANGED} ${copy.NEXT_STEP_SERVER_TOKEN}`);
    expect(where(page)).toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
    expect(command(page)).toBe("cat .omega/serve/token");
  });

  it("behind omega dev: the rejected card names the Studio key file and the command that prints it", async () => {
    let answer = ok("omega dev");
    vi.stubGlobal("fetch", vi.fn(() => answer()));
    const connection = new StudioConnection("http://127.0.0.1:4190", DEV_KEY);
    await connection.probe();
    answer = refusedBy(DEV_REFUSAL);
    await connection.probe();
    const page = await show(connection);
    expect(gateKind(page)).toBe("rejected");
    expect(title(page)).toBe(copy.RECONNECT_TITLE);
    expect(problem(page)).toBe(copy.DEV_KEY_CHANGED);
    expect(page.textContent).toContain(copy.DEV_KEY_FILE_LINE);
    expect(page.textContent).toContain(copy.KEY_COMMAND);
  });
});
