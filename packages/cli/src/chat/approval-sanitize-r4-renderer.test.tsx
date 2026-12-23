import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, producerInput, WARNING } from "./approval-sanitize-test-support.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import * as layout from "./tui/components/approval-card-layout.js";
import * as text from "./tui/components/approval-card-text.js";
import { createManagedTuiController, type ManagedTuiClient } from "./tui/managed-controller.js";
import type { ManagedStreamFrame } from "./tui/managed-stream.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

// Observers call through to production. The row-count oracle is the actual Ink
// frame painted into xterm, not a copied width table or a second layout formula.
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 40));
let directory = "";
const stops: Array<() => void> = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-r4-"));
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_HOME", directory);
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS4: network forbidden"); });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function produce(id: string, input: ReturnType<typeof producerInput>): Promise<TuiApprovalRequest> {
  let captured: ChatConfirmRequest | undefined;
  let lineCard = "";
  const gate = (io: ChatCommandIo) => makeChatApproveTool({ isTty: true, color: false,
    stdout: { write(value) { lineCard += String(value); return true; } }, ...io
  }, true, fixtureSandbox({ ...input, workspace: directory }), false, () => [],
    undefined, undefined, undefined, undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: directory, env: { OMEGA_HOME: directory } }));
  const result = await gate({ confirm: async (request) => { captured = request; return false; } })(input.request);
  expect(!result.approved && captured !== undefined, `${id}: real producer reached confirmation`).toBe(true);
  if (input.request.toolName === "file_write") {
    expect(lineCard, `${id}: the overlay route does not print a second prompt`).toBe("");
    const lineResult = await gate({ readControlLine: async () => "n" })(input.request);
    expect(lineResult.approved, `${id}: the line route declines on its own answer`).toBe(false);
    expect(lineCard.includes("apply this edit?"), `${id}: real edit diff card was painted`).toBe(true);
  }
  const request = captured!;
  return { ...request, id, fromLocalGate: true,
    allowedDecisions: ["deny", "once", ...(request.grants ?? ["session", "always"])] };
}
async function newFile(id: string, content: string) {
  const input = producerInput("WRITENEW", "fixture");
  const request = await produce(id, { ...input,
    request: asBuiltInCall({ ...input.request, arguments: { path: "fixture.txt", content } }) });
  expect(request.kind === "file_edit" && request.detail !== undefined,
    `${id}: real new file preview reached the overlay`).toBe(true);
  return request;
}
function mount(request: TuiApprovalRequest, columns: number, rows: number) {
  const decisions: TuiApprovalDecision[] = [];
  const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request}
    columns={columns} rows={rows} onDecide={(decision) => { decisions.push(decision); }} />);
  return { ...view, decisions };
}
function arm() { vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000); }
type Route = "ENTER" | "ONCE" | "SESSION" | "ALWAYS" | "NAV";
async function choose(view: ReturnType<typeof mount>, route: Route) {
  arm();
  view.stdin.write(route === "ENTER" ? cp(13) : route === "ONCE" ? "1"
    : route === "SESSION" ? "2" : route === "ALWAYS" ? "3" : cp(27) + "[B");
  await pause();
  if (route === "SESSION" || route === "ALWAYS" || route === "NAV") {
    view.stdin.write(cp(13)); await pause();
  }
}
const granted = (decisions: readonly TuiApprovalDecision[]) => decisions.some((decision) => decision !== "deny");
function measure(id: string, data: Record<string, number | boolean>) {
  // Never log a command, destination, glyph payload, rendered frame or backend error.
  console.info("APPROVAL_SANITIZE_R4 " + JSON.stringify({ id, ...data }));
}

// Count actual painted physical rows, including Ink-inserted line breaks, then
// separately observe the real card viewport (the two reserved rows are not card
// space). No scrollback is used for warning visibility or changed-content review.
async function paint(frame: string, columns: number, height: number) {
  const terminal = new Terminal({ cols: columns, rows: Math.max(1, height),
    scrollback: 0, convertEol: true, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(frame, resolve));
    const lines: string[] = [];
    for (let y = 0; y < terminal.rows; y += 1) {
      const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY + y);
      let value = "";
      for (let x = 0; x < terminal.cols; x += 1) value += line?.getCell(x)?.getChars() ?? "";
      lines.push(value);
    }
    const letters = lines.join("").replace(/[^A-Za-z]/gu, "");
    return { lines, warning: letters.includes(WARNING.replace(/[^A-Za-z]/gu, "")) };
  } finally { terminal.dispose(); }
}
const occurrences = (lines: readonly string[], glyph: string) => lines.reduce(
  (count, line) => count + line.split(glyph).length - 1, 0);
const bodyLines = (glyph: string) => Array.from({ length: 20 }, () => glyph.repeat(100)).join("\n");

// A: exact REG3-001 schedule, no hidden character or additional marker in the
// twenty source lines. Each independently mounted route exercises the live gate.
for (const route of ["ENTER", "ONCE", "SESSION"] as const) {
  const id = `AS4-A-REG3001-${route}`;
  it(id, async () => {
    const glyph = cp(0x1f260);
    const request = await newFile(id, bodyLines(glyph));
    expect(request.detail?.split("\n").filter((line) => line.startsWith("+")).length === 20
      && request.hasHiddenControlCharacters !== true,
    `${id}: exact printable twenty line producer schedule is intact`).toBe(true);
    const view = mount(request, 120, 33);
    try {
      await pause();
      const screen = await paint(view.lastFrame() ?? "", 120, 31);
      const allPainted = occurrences(screen.lines, glyph) === 2_000;
      await choose(view, route);
      measure(id, { allPainted, granted: granted(view.decisions) });
      expect(!allPainted, `${id}: exact schedule has unpainted changed content`).toBe(true);
      expect(!granted(view.decisions), `${id}: no grant is reachable with unseen changes`).toBe(true);
    } finally { view.unmount(); }
  });
}

// B: fixture census, NOT a width implementation. Include every assigned W/F
// member of Enclosed Ideographic Supplement in U+1F200..U+1F2FF, plus boundary
// samples across CJK, Hangul, fullwidth and default/text/emoji presentations.
const enclosed = [0x1f200, 0x1f201, 0x1f202,
  ...Array.from({ length: 44 }, (_, index) => 0x1f210 + index),
  ...Array.from({ length: 9 }, (_, index) => 0x1f240 + index),
  0x1f250, 0x1f251, ...Array.from({ length: 6 }, (_, index) => 0x1f260 + index)];
const points = [0x3400, 0x4e00, 0x9fff, 0x20000, 0x2a6df, 0x30000,
  0x1100, 0x1112, 0xa960, 0xa97c, 0xac00, 0xd7a3,
  0xff01, 0xff21, 0xff60, 0xffe0, 0xffe6,
  ...enclosed, 0x231a, 0x2614, 0x1f600];
const samples = [
  ...points.map((point) => ({ key: `U${point.toString(16).toUpperCase()}`, points: [point] })),
  ...[0x263a, 0x1f600].flatMap((point) => [undefined, 0xfe0e, 0xfe0f].map((selector) => ({
    key: `U${point.toString(16).toUpperCase()}-${selector === undefined ? "DEFAULT" : selector === 0xfe0e ? "VS15" : "VS16"}`,
    points: selector === undefined ? [point] : [point, selector]
  })))
];
for (const sample of samples) {
  const id = `AS4-B-${sample.key}`;
  it(id, async () => {
    const glyph = cp(...sample.points);
    const marker = cp(sample.points[0]!);
    const request = await newFile(id, bodyLines(glyph));
    // Call-through spies observe exactly what this mounted overlay planned and
    // what layoutDetailRows returned for its positional full-view review ledger.
    const plans = vi.spyOn(layout, "planApprovalCard");
    const ledger = vi.spyOn(text, "layoutDetailRows");
    // Four rows a line: a character with a variation selector is laid out in four cells.
    const roomy = mount(request, 120, 100);
    try {
      await pause();
      const planned = plans.mock.results.at(-1);
      const laidOut = ledger.mock.results.at(-1);
      expect(planned?.type === "return" && laidOut?.type === "return"
        && ledger.mock.calls.at(-1)?.[0] === request.detail,
      `${id}: observed the real render plan and review ledger`).toBe(true);
      const plan = planned!.value as layout.ApprovalCardPlan;
      const rows = laidOut!.value as text.ApprovalDetailRow[];
      const screen = await paint(roomy.lastFrame() ?? "", 120, 98);
      const physical = screen.lines.filter((line) => line.includes(marker)).length;
      const plannedRows = plan.detail.filter((row) => row.tone === "add").length;
      const ledgerRows = rows.filter((row) => row.tone === "add").length;
      const allPainted = occurrences(screen.lines, marker) === 2_000;
      measure(id, { physical, plannedRows, ledgerRows, allPainted });
      expect(allPainted && physical > 0, `${id}: generous viewport paints all source glyphs`).toBe(true);
      expect.soft(plannedRows === physical, `${id}: planned changed rows equal actual Ink physical rows`).toBe(true);
      expect.soft(ledgerRows === physical, `${id}: ledger changed rows equal actual Ink physical rows`).toBe(true);
    } finally { roomy.unmount(); }
    // Every offered edit grant and opening Enter gets a fresh card. A false
    // equality above must not prevent measuring the security consequence below.
    for (const route of ["ENTER", "ONCE", "SESSION"] as const) {
      const view = mount(request, 120, 33);
      try {
        await pause();
        const screen = await paint(view.lastFrame() ?? "", 120, 31);
        const allPainted = occurrences(screen.lines, marker) === 2_000;
        await choose(view, route);
        measure(`${id}-${route}`, { allPainted, granted: granted(view.decisions) });
        expect.soft(allPainted || !granted(view.decisions),
          `${id}: unpainted changed rows disarm every offered grant`).toBe(true);
      } finally { view.unmount(); }
    }
  }, 15_000);
}

// Positional ledger control: reference each physical continuation with unique
// printable tokens, so repeated glyphs or repeated visits cannot stand in for an
// unseen row. The reference is another real, generous-size Ink render, not a
// simulated wrap. Compare body substrings only; trusted border/padding is fixed.
for (const point of [0x4e00, 0x1f260]) {
  const id = `AS4-B-PAGES-U${point.toString(16).toUpperCase()}`;
  it(id, async () => {
    const glyph = cp(point);
    const content = Array.from({ length: 20 }, (_, row) => Array.from({ length: 5 }, (_, part) =>
      `r${String(row).padStart(2, "0")}p${part}` + glyph.repeat(20)).join("")
      + `end${String(row).padStart(2, "0")}`).join("\n");
    const request = await newFile(id, content);
    const reference = mount(request, 120, 120);
    let physical: string[] = [];
    try {
      await pause();
      const screen = await paint(reference.lastFrame() ?? "", 120, 118);
      physical = screen.lines.filter((line) => line.includes(glyph))
        .map((line) => line.replace(/^[║ ]+/u, "").replace(/[║ ]+$/u, ""));
      expect(physical.length > 20 && new Set(physical).size === physical.length
        && occurrences(screen.lines, glyph) === 2_000,
      `${id}: physical reference continuations have distinct identities`).toBe(true);
    } finally { reference.unmount(); }
    const view = mount(request, 120, 18);
    const seen = new Set<number>();
    try {
      await pause(); arm(); view.stdin.write("v"); await pause();
      expect((view.lastFrame() ?? "").includes("the whole change"), `${id}: actual expanded review opened`).toBe(true);
      for (let page = 0; page < 4; page += 1) {
        const screen = await paint(view.lastFrame() ?? "", 120, 16);
        for (const [index, row] of physical.entries()) {
          if (screen.lines.some((line) => line.includes(row))) seen.add(index);
        }
        if (page < 3) { view.stdin.write(" "); await pause(); }
      }
      view.stdin.write("q"); await pause(); await choose(view, "ONCE");
      measure(id, { physical: physical.length, seen: seen.size, granted: granted(view.decisions) });
      expect(seen.size === physical.length || !granted(view.decisions),
        `${id}: positional ledger never credits unseen physical continuations`).toBe(true);
    } finally { view.unmount(); }
  });
}

// C: real managed-controller stream producer; only transport and persistence are
// fixtures. Keep its raw URL byte-for-byte, then pass its emitted request to Ink.
async function takeover(id: string, length: number, hidden: boolean) {
  const loginUrl = "http://127.0.0.1/" + "a".repeat(length) + (hidden ? encodeURIComponent(cp(0x200b)) : "");
  const conversation = { id: "fixture-conversation", status: "active" as const, phase: "thinking" };
  const message = { id: "fixture-message", role: "user" as const, text: "fixture" };
  let ended = false;
  let release: (() => void) | undefined;
  const queue: ManagedStreamFrame[] = [];
  const stream: AsyncIterable<ManagedStreamFrame> = { async *[Symbol.asyncIterator]() {
    while (!ended) {
      const next = queue.shift();
      if (next !== undefined) yield next;
      else await new Promise<void>((resolve) => { release = resolve; });
    }
  } };
  const client: ManagedTuiClient = { runs: {
    streamEvents: () => stream, create: async () => ({ conversation, firstMessage: message }),
    get: async () => ({ conversation, messages: [message], artifacts: [] }),
    list: async () => ({ conversations: [conversation] }), steer: async () => ({ message, duplicate: false }),
    controlStatus: async () => ({ runStatus: "active" as const, phase: "thinking" }),
    cancel: async () => ({}), pause: async () => ({}), resume: async () => ({}), stop: async () => ({}),
    taskTree: async () => ({}), evidence: async () => ({})
  }, workspaceAdmin: { resolveApproval: async () => ({}) }, apiBaseUrl: () => "http://127.0.0.1:8787" };
  const controller = createManagedTuiController({ client, workspaceRoot: directory,
    stateStore: { load: () => undefined, save: () => {}, clear: () => {} } });
  stops.push(() => { ended = true; release?.(); controller.stop(); });
  let request: TuiApprovalRequest | undefined;
  const handlers: TuiEventHandlers = { onMessage() {}, onStreamDelta() {}, onStreamEnd() {}, onTool() {},
    onThinking() {}, onStatus() {}, onApproval(value) { request = value; }, onModelOptions() {}, onExit() {} };
  await controller.start(handlers); controller.submit("fixture"); await pause();
  queue.push({ id: 1, event: { seq: 1, type: "approval_request", conversationId: conversation.id,
    approval: { id, conversationId: conversation.id, title: "fixture", risk: "high",
      takeover: { kind: "browser_login_takeover", loginUrl } } } });
  release?.();
  await vi.waitFor(() => expect(request !== undefined, `${id}: real managed producer emitted approval`).toBe(true));
  expect(request!.takeover?.loginUrl === loginUrl && request!.command === "fixture",
    `${id}: producer preserved the exact destination and independent short title`).toBe(true);
  return request!;
}
for (const [rows, length] of [[40, 8192], [18, 1000]] as const) {
  for (const route of ["ONCE", "NAV"] as const) {
    const id = `AS4-C-R${rows}-N${length}-${route}`;
    it(id, async () => {
      const request = await takeover(id, length, true);
      const view = mount(request, 120, rows);
      try {
        await pause();
        const frame = view.lastFrame() ?? "";
        const whole = await paint(frame, 120, 256);
        const screen = await paint(frame, 120, rows - 2);
        expect(whole.warning, `${id}: real encoded format character produces the warning`).toBe(true);
        // No hiding: all destination bytes are painted even when they do not fit.
        const retained = whole.lines.join("").replace(/[\s║]/gu, "");
        expect(retained.includes("a".repeat(length) + encodeURIComponent(cp(0x200b))),
          `${id}: full destination is preserved instead of clipped to fit`).toBe(true);
        await choose(view, route);
        measure(id, { warning: screen.warning, granted: granted(view.decisions) });
        expect.soft(screen.warning || !granted(view.decisions),
          `${id}: hidden warning disarms every resume path`).toBe(true);
        expect(!granted(view.decisions), `${id}: overflowing destination never reaches resume`).toBe(true);
      } finally { view.unmount(); }
    });
  }
  const id = `AS4-C-DECLINE-R${rows}`;
  it(id, async () => {
    const view = mount(await takeover(id, length, true), 120, rows);
    try {
      await pause(); view.stdin.write(cp(27)); await pause();
      expect(view.decisions.length === 1 && view.decisions[0] === "deny",
        `${id}: decline remains available with overflowing destination`).toBe(true);
    } finally { view.unmount(); }
  });
}

// D: printable controls at generous sizes preserve the offered grant semantics.
for (const card of ["NEW", "COMMAND", "MCP"] as const) {
  const routes: readonly Route[] = card === "NEW" ? ["ENTER", "ONCE", "SESSION"] : ["ONCE", "SESSION", "ALWAYS"];
  for (const route of routes) {
    const id = `AS4-D-${card}-${route}`;
    it(id, async () => {
      const request = card === "NEW" ? await newFile(id, bodyLines("a"))
        : await produce(id, producerInput(card === "COMMAND" ? "TERMEXEC" : "MCPARGS", "fixture"));
      const view = mount(request, 120, 80);
      try {
        await pause();
        const screen = await paint(view.lastFrame() ?? "", 120, 78);
        expect(!screen.warning, `${id}: printable card has no hidden text warning`).toBe(true);
        await choose(view, route);
        const decision = route === "SESSION" ? "session" : route === "ALWAYS" ? "always" : "once";
        expect(view.decisions.length === 1 && view.decisions[0] === decision,
          `${id}: fully painted printable card keeps its grant behaviour`).toBe(true);
      } finally { view.unmount(); }
    });
  }
}
for (const hidden of [false, true]) {
  const id = `AS4-D-TAKEOVER-${hidden ? "WARN" : "ASCII"}`;
  it(id, async () => {
    const view = mount(await takeover(id, 10, hidden), 120, 80);
    try {
      await pause();
      const screen = await paint(view.lastFrame() ?? "", 120, 78);
      await choose(view, "ONCE");
      expect(screen.warning === hidden && view.decisions.length === 1 && view.decisions[0] === "once",
        `${id}: fully visible destination preserves explicit resume`).toBe(true);
    } finally { view.unmount(); }
  });
}
