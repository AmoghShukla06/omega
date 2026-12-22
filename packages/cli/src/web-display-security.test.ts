import { InMemoryMemoryStore } from "@omega/core";
import { createWebChatServer, WEB_ECHO_CONNECT_HINT, WEB_ECHO_NOTICE } from "./web-command.js";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webcrypto } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let fixtureHome: string;
beforeEach(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "omega-web-r3-"));
  chmodSync(fixtureHome, 0o700);
  vi.stubEnv("OMEGA_HOME", fixtureHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixtureHome, { recursive: true, force: true });
});

// Extract the real page generator, not a copy of its renderers. This seam has no runtime/provider setup.
function servedPage(model = "echo"): string {
  const source = readFileSync(new URL("./web-command.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("web-command.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set(["renderWebChatPage", "escapeHtml", "webDisplayText", "webEchoBannerHtml"]);
  const functions = parsed.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ""));
  expect(functions.some((node) => node.name?.text === "renderWebChatPage"), "WDS-SEAM").toBe(true);
  const code = ts.transpileModule(functions.map((node) => node.getText(parsed)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
  const context = createContext({ model, regExpReplace, WEB_ECHO_CONNECT_HINT, WEB_ECHO_NOTICE });
  return runInContext(code + '\nrenderWebChatPage(model, "test-nonce");', context) as string;
}

function pageScript(html: string): string {
  const match = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
  expect(typeof match?.[1] === "string", "WDS-SCRIPT").toBe(true);
  return match![1]!;
}

class DomNode {
  readonly children: DomNode[] = [];
  readonly handlers = new Map<string, (event: { preventDefault(): void }) => unknown>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly classList = { toggle: (_name: string, _on: boolean) => undefined };
  className = "";
  value = "";
  disabled = false;
  scrollTop = 0;
  scrollHeight = 0;
  parentElement: DomNode | null = null;
  private text = ""; readonly tagName: string; private readonly onHtml: (value: string) => boolean;
  constructor(tagName: string, onHtml: (value: string) => boolean) { this.tagName = tagName; this.onHtml = onHtml; }
  get textContent(): string { return this.tagName === "#text" ? this.text : this.children.map((node) => node.textContent).join(""); }
  set textContent(value: string) {
    this.children.length = 0;
    if (this.tagName === "#text") { this.text = String(value); return; }
    if (String(value) !== "") { const node = new DomNode("#text", this.onHtml); node.textContent = String(value); this.appendChild(node); }
  }
  // Never parse or execute HTML. Default tests refuse every sink; record-only tests inspect sink arguments.
  set innerHTML(value: string) { if (this.onHtml(value)) throw new Error("WDS-HTML-WRITE"); this.replaceChildren(); }
  get innerHTML(): string { return this.textContent; }
  set outerHTML(value: string) { if (this.onHtml(value)) throw new Error("WDS-HTML-WRITE"); this.replaceChildren(); }
  insertAdjacentHTML(_position: string, value: string): void { if (this.onHtml(value)) throw new Error("WDS-HTML-WRITE"); }
  appendChild(node: DomNode): DomNode { node.parentElement = this; this.children.push(node); return node; }
  append(...nodes: (DomNode | string)[]): void {
    for (const node of nodes) {
      if (typeof node !== "string") this.appendChild(node);
      else { const text = new DomNode("#text", this.onHtml); text.textContent = node; this.appendChild(text); }
    }
  }
  replaceChildren(...nodes: DomNode[]): void { this.children.length = 0; this.append(...nodes); }
  addEventListener(name: string, callback: (event: { preventDefault(): void }) => unknown): void { this.handlers.set(name, callback); }
  async fire(name: string): Promise<void> { await this.handlers.get(name)?.({ preventDefault() {} }); }
  focus(): void {}
  click(): void { void this.fire("click"); }
}

function descendants(node: DomNode): DomNode[] { return [node, ...node.children.flatMap(descendants)]; }

function browser(responses: Record<string, unknown>, error?: string, html = servedPage(), recordOnly = false) {
  let htmlWrites = 0;
  const htmlValues: string[] = [];
  const onHtml = (value: string) => { htmlWrites += 1; htmlValues.push(value); return !recordOnly; };
  const elements = new Map<string, DomNode>();
  const element = (id: string): DomNode => {
    let node = elements.get(id);
    if (!node) { node = new DomNode("div", onHtml); elements.set(id, node); }
    return node;
  };
  const context = createContext({
    document: {
      getElementById: element,
      createElement: (tag: string) => new DomNode(tag, onHtml),
      createTextNode: (text: string) => { const node = new DomNode("#text", onHtml); node.textContent = text; return node; }
    },
    crypto: webcrypto, TextDecoder, navigator: {},
    fetch: async (url: string) => { if (error !== undefined) throw new Error(error); const key = url.replace(/^\/api\/s\/[^/]+\//, "/api/"); return { json: async () => responses[key] }; }
  });
  runInContext(pageScript(html), context);
  return {
    element, htmlValues,
    run: async (code: string) => { await runInContext(code, context); },
    inert: (root: DomNode) => htmlWrites === 0 && !descendants(root).some((node) => node.tagName === "img" || node.tagName === "script")
  };
}

function sentinel() {
  const markup = "<em>literal annotation</em>";
  return { raw: markup + String.fromCodePoint(0x202e, 0x200b, 0x7), safe: markup + "\\u202e\\u200b\\u0007" };
}

function assertText(root: DomNode, safe: string): void {
  expect(descendants(root).some((node) => node.tagName === "#text" && node.textContent.includes(safe)), "WDS-TEXT-NODE").toBe(true);
}

describe("WDS", () => {
  it("WDS-001", async () => {
    const value = sentinel();
    const page = browser({ "/api/learning": { learning: [{ content: value.raw, tags: ["convention", "learned"] }] } });
    await page.run("renderLearning()");
    expect(page.inert(page.element("learning")), "WDS-INERT").toBe(true);
    assertText(page.element("learning"), value.safe);
  });

  it("WDS-002", async () => {
    const value = sentinel();
    const page = browser({
      "/api/traces": { traces: [{ input: "input", reply: "reply", runId: "run", contextRot: [{ kind: value.raw, disposition: value.raw, toolName: value.raw, detail: value.raw, turn: 1 }] }] },
      "/api/organs": { organs: { contextRot: { total: value.raw, runsAffected: 1 } } }
    });
    await page.run("renderTraces()");
    expect(page.inert(page.element("trace")), "WDS-INERT").toBe(true);
    assertText(page.element("trace"), value.safe);
    expect(page.element("trace").textContent.split(value.safe).length === 6, "WDS-CONTEXT-FIELDS").toBe(true);
  });

  it("WDS-003", async () => {
    const value = sentinel();
    const page = browser({ "/api/eval": { eval: { passed: 1, total: 1, results: [{ input: value.raw, output: value.raw, expectContains: value.raw, passed: true }] } } });
    await page.run("renderEval()");
    const button = descendants(page.element("evalv")).find((node) => node.tagName === "button");
    expect(button !== undefined, "WDS-EVAL-BUTTON").toBe(true);
    await button!.fire("click");
    expect(page.inert(page.element("evalv")), "WDS-INERT").toBe(true);
    assertText(page.element("evalv"), value.safe);
  });

  it("WDS-004", async () => {
    const value = sentinel();
    for (const [renderer, id] of [["renderLearning", "learning"], ["renderShip", "ship"], ["renderHome", "home"], ["renderSafety", "safety"], ["renderTools", "tools"], ["renderMemory", "memory"], ["renderTraces", "trace"]] as const) {
      const page = browser({}, value.raw);
      await page.run(renderer + "()");
      expect(page.inert(page.element(id)), "WDS-ERROR-INERT").toBe(true);
      assertText(page.element(id), value.safe);
    }
    const page = browser({}, value.raw);
    await page.run("renderEval()");
    await descendants(page.element("evalv")).find((node) => node.tagName === "button")!.fire("click");
    assertText(page.element("evalv"), value.safe);
    page.element("m").value = "hello";
    await page.element("f").fire("submit");
    assertText(page.element("log"), value.safe);
    expect(page.inert(page.element("log")) && page.inert(page.element("evalv")), "WDS-ERROR-INERT").toBe(true);
  });

  it("WDS-005", () => {
    const violations = (script: string): number => {
      const parsed = ts.createSourceFile("served.js", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      let count = 0;
      const literal = (node: ts.Node | undefined) => node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
      const name = (node: ts.Node): string | undefined => ts.isPropertyAccessExpression(node) ? node.name.text :
        ts.isElementAccessExpression(node) && node.argumentExpression && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) ? node.argumentExpression.text : undefined;
      const visit = (node: ts.Node): void => {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ["innerHTML", "outerHTML"].includes(name(node.left) ?? "") && !literal(node.right)) count += 1;
        if (ts.isCallExpression(node) && name(node.expression) === "insertAdjacentHTML" && !literal(node.arguments[1])) count += 1;
        ts.forEachChild(node, visit);
      };
      visit(parsed);
      return count;
    };
    expect(violations(pageScript(servedPage())) === 0, "WDS-SINK-CENSUS").toBe(true);
    for (const probe of ['node.innerHTML = data;', 'node["outerHTML"] += data;', 'node[`innerHTML`] = data;', 'node.insertAdjacentHTML("beforeend", data);']) {
      expect(violations(probe) === 1, "WDS-CENSUS-POSITIVE").toBe(true);
    }
    expect(violations('node.innerHTML = ""; node.insertAdjacentHTML("beforeend", "constant");') === 0, "WDS-CENSUS-CONSTANT").toBe(true);
  });

  it("WDS-006", async () => {
    const codes = [...Array.from({ length: 32 }, (_, i) => i).filter((i) => i !== 9 && i !== 10), ...Array.from({ length: 33 }, (_, i) => 127 + i), ...Array.from({ length: 5 }, (_, i) => 0x202a + i), ...Array.from({ length: 4 }, (_, i) => 0x2066 + i), ...Array.from({ length: 5 }, (_, i) => 0x200b + i), ...Array.from({ length: 5 }, (_, i) => 0x2060 + i), 0xfeff, 0xad, 0x61c, 0x180e, 0x2028, 0x2029, ...Array.from({ length: 6 }, (_, i) => 0x206a + i), 0x600, 0x6dd, 0x70f, 0x890, 0x8e2, 0xfff9, 0xfffa, 0xfffb, 0x110bd, 0x110cd, 0x13430, 0xe0001, 0xe0041, 0xe007f];
    const raw = codes.map((code) => String.fromCodePoint(code)).join("");
    const safe = codes.map((code) => code <= 0xffff ? "\\u" + code.toString(16).padStart(4, "0") : "\\u{" + code.toString(16) + "}").join("");
    const page = browser({ "/api/memory": { memory: [{ content: raw + "\t\nplain", scope: "workspace", tags: [] }] } });
    await page.run("renderMemory()");
    assertText(page.element("memory"), safe + "\t\nplain");
    expect(page.inert(page.element("memory")), "WDS-MEMORY-INERT").toBe(true); await assertExtendedFormatRenderers(raw, safe);
  });

  it("WDS-007", async () => {
    const value = sentinel();
    const page = browser({
      "/api/ship": { ship: { ready: true, decision: value.raw, gates: [{ id: value.raw, summary: value.raw, status: "pass" }], note: value.raw } },
      "/api/overview": { overview: { agent: value.raw, model: value.raw, runs: value.raw, remembered: value.raw, safety: { sandbox: value.raw, approval: value.raw } } }
    });
    for (const [renderer, id] of [["renderShip", "ship"], ["renderHome", "home"]] as const) {
      await page.run(renderer + "()");
      expect(page.inert(page.element(id)), "WDS-OTHER-INERT").toBe(true);
      assertText(page.element(id), value.safe);
    }
  });

  it("WDS-008", () => {
    const code = String.fromCodePoint(0x202e);
    const html = servedPage("left" + code + "right");
    expect(html.includes("model: left\\u202eright") && !html.includes(code), "WDS-MODEL-TEXT").toBe(true);
  });

  it("WDS-009", async () => {
    const server = await createWebChatServer({ backend: "echo" });
    try {
      const one = await fetch(server.url);
      const html = await one.text();
      const policy = one.headers.get("content-security-policy") ?? "";
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
      expect(typeof nonce === "string" && nonce.length >= 24, "WDS-NONCE").toBe(true);
      expect(one.headers.get("x-content-type-options") === "nosniff", "WDS-NOSNIFF").toBe(true);
      expect(html.includes('<script nonce="' + nonce + '">') && html.includes('<style nonce="' + nonce + '">'), "WDS-NONCE-BINDING").toBe(true);
      expect(["default-src 'none'", "connect-src 'self'", "img-src 'self' data:", "style-src 'self' 'nonce-" + nonce + "'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].every((directive) => policy.includes(directive)), "WDS-CSP").toBe(true);
      expect(!/\sstyle=/.test(html), "WDS-NO-STYLE-ATTR").toBe(true);
      const two = await fetch(server.url);
      await two.text();
      expect(two.headers.get("content-security-policy") !== policy, "WDS-NONCE-FRESH").toBe(true);
    } finally { await server.close(); }
  });
});

// WDS-006 runs the omitted format characters through the served client, not just the helper.
async function assertExtendedFormatRenderers(raw: string, safe: string): Promise<void> {
  const responses = {
    "/api/learning": { learning: [{ content: raw, tags: ["convention", raw] }] },
    "/api/tools": { tools: [{ name: raw, risk: raw, description: raw, readOnly: true }] },
    "/api/traces": { traces: [{ input: raw, reply: raw, runId: raw, tools: [{ name: raw, ok: true }], contextRot: [{ kind: raw, disposition: raw, toolName: raw, detail: raw, turn: 1 }] }] },
    "/api/organs": { organs: { contextRot: { total: raw, runsAffected: 1 } } },
    "/api/ship": { ship: { ready: true, decision: raw, gates: [{ id: raw, summary: raw, status: "pass" }], note: raw } },
    "/api/overview": { overview: { agent: raw, model: raw, runs: raw, remembered: raw, safety: { sandbox: raw, approval: raw } } },
    "/api/posture": { posture: { sandbox: { rootConfined: true, inheritEnv: false, forbiddenPaths: [raw], deniedCommands: [raw] }, approval: { autoApprove: [raw], denied: [raw], note: raw }, memory: { scope: raw, governed: true } } },
    "/api/eval": { eval: { passed: 1, total: 1, results: [{ input: raw, output: raw, expectContains: raw, passed: true }] } }
  };
  const before = JSON.stringify(responses);
  const page = browser(responses);
  const unsafeCount = (text: string) => text.match(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0;
  expect(unsafeCount(raw) > 0, "WDS-FORMAT-POSITIVE").toBe(true);
  for (const [renderer, id] of [["renderLearning", "learning"], ["renderTools", "tools"], ["renderTraces", "trace"], ["renderShip", "ship"], ["renderHome", "home"], ["renderSafety", "safety"], ["renderEval", "evalv"]] as const) {
    await page.run(renderer + "()");
    if (renderer === "renderEval") {
      const button = descendants(page.element(id)).find((node) => node.tagName === "button");
      expect(button !== undefined, "WDS-FORMAT-EVAL-BUTTON").toBe(true);
      await button!.fire("click");
    }
    const root = page.element(id);
    assertText(root, safe);
    expect(unsafeCount(root.textContent) === 0, "WDS-FORMAT-NO-RAW").toBe(true);
    expect(page.inert(root), "WDS-FORMAT-INERT").toBe(true);
  }
  expect(before === JSON.stringify(responses), "WDS-FORMAT-NON-MUTATION").toBe(true);
  // Error text follows the same display path, including supplementary tag characters.
  const failed = browser({}, raw);
  await failed.run("renderLearning()");
  assertText(failed.element("learning"), safe);
  expect(unsafeCount(failed.element("learning").textContent) === 0 && failed.inert(failed.element("learning")), "WDS-FORMAT-ERROR").toBe(true);
}


// Imported last (imports are hoisted).
import { regExpReplace } from "./own-fields.js";


// C26 checks use inert text fixtures and the actual server response, not a copied renderer.
// The DOM double never interprets markup or executes event handlers.
describe("C26 web forward-port behavior", () => {
  it("NEW-cli-017 stored convention reaches a text node, never an HTML sink", async () => {
    const memory = new InMemoryMemoryStore();
    const literal = "<em>literal annotation</em> & ordinary text";
    await memory.put({ scope: "workspace", workspaceId: "web-r2-fixture", content: literal,
      tags: ["convention", "learned"], importance: 0.8 });
    const server = await createWebChatServer({ backend: "echo", memory });
    try {
      const html = await (await fetch(server.url)).text();
      const response = await fetch(server.url + "/api/learning", { headers: { cookie: server.cookie } });
      expect(response.status).toBe(200);
      const data = await response.json() as { learning: Array<{ content: string }> };
      expect(data.learning.some((row) => row.content === literal)).toBe(true);
      const before = JSON.stringify(data);
      // Record-only mode reaches the data-dependent sink even if the baseline writes static loading HTML.
      const page = browser({ "/api/learning": data }, undefined, html, true);
      await page.run("renderLearning()");
      expect(page.htmlValues.filter((value) => value.includes(literal)), "stored text must not reach HTML parsing").toEqual([]);
      expect(page.htmlValues, "no HTML sink is reached while rendering stored records").toEqual([]);
      assertText(page.element("learning"), literal);
      expect(descendants(page.element("learning")).some((node) => node.tagName === "em")).toBe(false);
      expect(JSON.stringify(data)).toBe(before);
    } finally { await server.close(); }
  });

  it("cli-b-09 chat and trace labels visibly escape format characters without changing input", async () => {
    const raw = "left" + String.fromCodePoint(0x202e, 0x200b, 0x85) + "right\t\nplain";
    const safe = "left\\u202e\\u200b\\u0085right\t\nplain";
    const responses = {
      "/api/traces": { traces: [{ input: raw, reply: raw, runId: raw, tools: [{ name: raw, ok: true }] }] },
      "/api/organs": { organs: { contextRot: { total: 0, runsAffected: 0 } } }
    };
    const before = JSON.stringify(responses);
    const page = browser(responses, undefined, servedPage(), true);
    await page.run("add('you', " + JSON.stringify(raw) + ", " + JSON.stringify(raw) + ")");
    assertText(page.element("log"), safe);
    await page.run("renderTraces()");
    assertText(page.element("trace"), safe);
    expect(page.element("trace").textContent).not.toContain(String.fromCodePoint(0x202e));
    expect(JSON.stringify(responses)).toBe(before);
    const ordinary = browser({});
    await ordinary.run("add('you', 'ordinary text', 'normal label')");
    assertText(ordinary.element("log"), "ordinary text");
    assertText(ordinary.element("log"), "normal label");
  });
});

// BC239-SECURITY-01 (MAIN-RULING-OMEGA-WEB-BROWSER-RECUT-BC239-r1): the server's cutForDisplay bound is the only cut of
// a trace reply. Masking can lengthen the cut text past 240 characters (the placeholder is longer than an eight-character
// value), so a second, bare cut in the page could end inside a value the server left as interior text. The synthetic
// value is the output-mask property test's eight-digit environment value; the variable is display-cut.test.ts's.
describe("BC239-SECURITY-01 trace reply display", () => {
  it("the page shows the server's masked trace reply whole, never re-cut into a registered value's start", async () => {
    const value = "12345678";
    vi.stubEnv("OMEGA_DISPLAY_CUT_API_KEY", value);
    const source = readFileSync(new URL("./web-command.ts", import.meta.url), "utf8");
    expect(source.includes("reply: cutForDisplay(entry.reply, 240)"), "BC239-SERVER-CUT").toBe(true);
    const head = value + " ".repeat(226) + value.slice(0, 5) + "!";
    expect(head.length, "BC239-WITNESS-HEAD").toBe(240);
    const reply = cutForDisplay(head + " and the rest of the reply", 240);
    expect(reply.includes(value), "BC239-WITNESS-MASKED").toBe(false);
    expect(reply.length > 240, "BC239-WITNESS-LONGER-THAN-THE-BOUND").toBe(true);
    const starts = (text: string): string[] => Array.from({ length: value.length - 1 }, (_, i) => value.slice(0, i + 1)).filter((start) => text.endsWith(start));
    expect(starts(reply.slice(0, 240)).length > 0, "BC239-WITNESS-A-RECUT-WOULD-EXPOSE").toBe(true);
    const page = browser({
      "/api/traces": { traces: [{ input: "input", reply, runId: "run" }] },
      "/api/organs": { organs: { contextRot: { total: 0, runsAffected: 0 } } }
    });
    await page.run("renderTraces()");
    const shown = descendants(page.element("trace")).find((node) => node.className === "a");
    expect(shown !== undefined, "BC239-REPLY-NODE").toBe(true);
    expect(starts(shown!.textContent), "the shown reply must not end in a registered value's start").toEqual([]);
    expect(shown!.textContent, "the page shows the server's reply whole, display-escaped only").toBe(pageDisplayText(reply));
    expect(page.inert(page.element("trace")), "WDS-INERT").toBe(true);
  });
});

/** The page's display transform, compiled from the declaration the served script embeds (webDisplayText.toString()). */
function pageDisplayText(value: string): string {
  const source = readFileSync(new URL("./web-command.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("web-command.ts", source, ts.ScriptTarget.Latest, true);
  const declaration = parsed.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "webDisplayText");
  expect(declaration !== undefined, "BC239-DISPLAY-SEAM").toBe(true);
  const code = ts.transpileModule(declaration!.getText(parsed), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
  return runInContext(code + "\nwebDisplayText(value);", createContext({ value })) as string;
}

// Imported last (imports are hoisted).
import { cutForDisplay } from "./display-cut.js";
