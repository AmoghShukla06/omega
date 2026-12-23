import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { APPROVAL_ARRIVAL_BARRIER_MS } from "./components/ApprovalOverlay.js";
import { MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiModelOption,
  TuiStatus
} from "./types.js";

/**
 * P1 — an approval raised while another overlay is open used to rank BELOW nine of them in the render
 * chain (palette, wizard, model/session picker, process panel, configurator, auth, api-key, mcp-secret),
 * so it was never mounted and the turn blocked invisibly. These tests pin where it goes now.
 */

const STATUS: TuiStatus = {
  model: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const REQUEST: TuiApprovalRequest = {
  id: "ap-1",
  command: "rm -rf tmp",
  risk: "high",
  requestedAt: new Date().toISOString()
};

const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const CTRL_C = "\u0003";
const CTRL_P = "\u0010";
const CTRL_T = "\u0014";

const settleKey = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A small catalog so `/model` opens its vendor list, whose footer offers 1-9 quick picks. */
const MODELS: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: false, via: "none" }
];

function harness(options: { readonly models?: readonly TuiModelOption[] } = {}): {
  readonly controller: ChatTuiController;
  readonly resolveApproval: ReturnType<typeof vi.fn>;
  readonly interrupt: ReturnType<typeof vi.fn>;
  readonly cancelBackgroundTask: ReturnType<typeof vi.fn>;
  readonly stored: Array<{ name: string; value: string }>;
  emit(request: TuiApprovalRequest): void;
  setBusy(busy: boolean): void;
} {
  let handlers: TuiEventHandlers | undefined;
  const stored: Array<{ name: string; value: string }> = [];
  const resolveApproval = vi.fn((_id: string, _decision: TuiApprovalDecision) => Promise.resolve());
  const interrupt = vi.fn();
  const cancelBackgroundTask = vi.fn();
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      if (options.models !== undefined) { handlers.onModelOptions(options.models); }
      handlers.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit() {},
    interrupt,
    resolveApproval,
    listProcesses: () => [{ id: "bg-1", kind: "background-task", label: "long build", status: "running" }],
    cancelBackgroundTask,
    storeMcpSecret(name: string, value: string) {
      stored.push({ name, value });
    },
    stop() {
      handlers = undefined;
    }
  };
  return {
    controller,
    resolveApproval,
    interrupt,
    cancelBackgroundTask,
    stored,
    emit(request) {
      handlers?.onApproval(request);
    },
    setBusy(busy) {
      handlers?.onStatus({ busy, statusLabel: busy ? "working" : "ready" });
    }
  };
}

async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleKey();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(ESC); // dismiss the slash menu
  }
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/run command/i));
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

describe("approval overlay priority", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("an approval raised while the command palette is open preempts it and is answerable", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("type a task"));
    const palette = lastFrame() ?? "";

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Omega wants to run this command");
    expect(palette).not.toContain("rm -rf tmp");
  });

  // The keys in flight were aimed at the overlay underneath: ↓⏎ in a picker must not walk the card
  // from `deny` to `once`. The first non-text key is spent handing the keys over, and says so.
  it("the first key after a preempting arrival is not used — ↓⏎ meant for the palette still denies", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("type a task"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledTimes(1));
    expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny");
  });

  it("a card that takes over from /manage opens behind the arrival barrier — ↓⏎ meant for the manager still denies", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/manage");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("manage your Omega"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledTimes(1));
    expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny");
  });

  it("an approval over the plain composer has no arrival barrier (↓⏎ reaches once)", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    stdin.write(DOWN);
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
  });

  // Review finding — the /ps panel's App-level key handler stayed live under the card that took over
  // from it, so the `c` of a sentence typed at the card (and Ctrl-C, which Ink delivers as `c`) killed
  // the selected background task. Measured before the fix: 4 cancels for "check" + Ctrl-C.
  it("typing and Ctrl-C at a card over the process panel never cancel the selected process; the panel returns", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long build"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    for (const ch of "check") {
      stdin.write(ch);
      await settleKey();
    }
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(h.interrupt).toHaveBeenCalledTimes(1));
    expect(h.cancelBackgroundTask).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("cancelled background task");
    // The panel was never closed underneath: it is back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("long build");
  });

  // D4 (stuck-states lane) — PTY flow f0007: an approval raised while /ps is open preempts the panel
  // (the card is on screen within ~3 s), but the person who then read it and pressed Esc two minutes
  // later had that Esc spent by the arrival barrier ("that key was not used"). The barrier is for keys
  // in flight; once the card has been up past the arrival window a DENY is the card's (only a deny:
  // see the /model picker test below).
  it("an approval over /ps that has been up past the arrival window denies on its FIRST Esc; the panel returns after", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long build"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Omega wants to run this command");
    // Past the window the pills advertise Esc; the digits still wait for the hand-over.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/esc deny\s+once/), { timeout: 3_000 });
    expect(lastFrame() ?? "").not.toContain("1 once");

    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(lastFrame() ?? "").not.toContain("that key was not used");
    expect(h.cancelBackgroundTask).not.toHaveBeenCalled();
    // The panel underneath was never closed: it comes back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("long build");
  }, 15_000);

  // Review of the stuck-states lane (blocker) — the model and session pickers take 1-9 as quick picks,
  // so a digit that lands a couple of seconds after a card took over the /model picker may still have
  // been aimed at the picker. Letting every key through after the arrival window turned one such `2`
  // into a SESSION grant (PTY spec digitpick: the command ran, 3/3). Only a deny passes late; the digit
  // is kept as text, the card stays, and Esc (after typing, F20) denies.
  it("a digit that reaches a card over the /model picker after the arrival window stays text; Esc then denies", async () => {
    const h = harness({ models: MODELS });
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    expect(lastFrame() ?? "").toContain("OpenAI");

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await sleep(APPROVAL_ARRIVAL_BARRIER_MS + 300);

    stdin.write("2");
    await settleKey();
    await settleKey();
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("that key was not used");

    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(h.resolveApproval).toHaveBeenCalledTimes(1);
    // The picker underneath was never touched: it is back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
  }, 15_000);

  // Review finding — Ctrl-C is "deny + stop", the safe direction whatever it was aimed at; the arrival
  // barrier used to eat it, so stopping a turn from a preempting card took two presses.
  it("Ctrl-C as the first key on a preempting card denies it and stops the turn", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("type a task"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toContain("that key was not used");
  });

  // F20 — the arrival barrier spent the first Esc even after the person had been TYPING at the card:
  // the typing proved the card had their attention, yet Esc only "handed the keys over" and the card
  // stayed up, which read as stuck. Esc's outcome is deny (the safe side), so after stray typing the
  // first Esc now closes the card; the typing is kept for the draft.
  it("Esc after typing at a preempting card denies on the FIRST press and keeps the typing", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("type a task"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    for (const ch of "hold on") {
      stdin.write(ch);
      await settleKey();
    }

    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(h.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toContain("that key was not used");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the palette underneath comes back; closing it shows the typing waiting in the draft
    await settleKey();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hold on"));
  });

  // Review finding — the overlay underneath stays open, so every card queued behind the first also
  // opened behind the barrier and ate the first key aimed at it. Only the takeover's first card waits.
  it("only the first card of a takeover opens behind the barrier; the next card takes ↓⏎ as meant", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("type a task"));
    h.setBusy(true);
    h.emit(REQUEST);
    h.emit({ ...REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(DOWN); // spent on the hand-over
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    await settleKey();
    stdin.write(ESC); // deny the first card
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    await settleKey();

    stdin.write(DOWN);
    await settleKey();
    expect(lastFrame() ?? "").not.toContain("that key was not used");
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-2", "once"));
  });

  // A SECRET prompt keeps the keyboard: preempting it would route the rest of the key into the card's
  // stray-text path — the composer draft, and the next model turn. The approval is a banner instead.
  it("an approval waiting behind the masked secret prompt is a banner and never receives the secret", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/mcp key NOTION_TOKEN");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter the MCP secret for NOTION_TOKEN"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega is blocked — an approval is waiting: rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("enter the MCP secret for NOTION_TOKEN");

    stdin.write("sk-secret-9");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r"); // save the secret: it goes to the store, not anywhere else
    await vi.waitFor(() => expect(h.stored).toEqual([{ name: "NOTION_TOKEN", value: "sk-secret-9" }]));

    // The overlay closed; the card now owns the keys, and nothing of the secret reached it or the draft.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega wants to run this command"));
    expect(lastFrame() ?? "").not.toContain("sk-secret-9");
    expect(lastFrame() ?? "").not.toContain("Omega is blocked");
    expect(h.resolveApproval).not.toHaveBeenCalled();
  });

  // The setup wizard keeps its step state only while mounted, so a card does not take over from it: it
  // waits behind a banner, and is answerable once the wizard is finished or dismissed.
  it("an approval raised during the setup wizard is a banner above it, then the card once the wizard closes", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(
      <ChatApp controller={h.controller} initialStatus={STATUS} onboarding columns={110} rows={30} detectReusableLogins={() => []} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/setup|model/iu));
    const wizard = lastFrame() ?? "";

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega is blocked — an approval is waiting: rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("Omega wants to run this command");
    expect(wizard).not.toContain("rm -rf tmp");
    await settleKey();

    stdin.write(ESC); // the wizard's key: it closes the wizard, it does not answer the card
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega wants to run this command"));
    expect(lastFrame() ?? "").not.toContain("Omega is blocked");
    expect(h.resolveApproval).not.toHaveBeenCalled();
  });

  // flow-pager-approval-race (f0023.1) — the card replaced the Ctrl-T pager while the person was reading
  // it. Their pager keys reached the card: `q` went into the hidden draft (and later to the model), and
  // because that counted as "typing at the card", the Esc meant to close the pager DENIED the command
  // (F20). Keys typed for the pager must never become draft text or a decision.
  it("pager keys at a card that replaced the transcript pager never type into the draft or decide", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_T);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/transcript · \d+ entr/u));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("q"); // meant to close the pager
    await sleep(250);
    expect(lastFrame() ?? "").toContain("q closed the transcript pager under this card");
    stdin.write(ESC); // also meant for the pager: it hands the keys over, it does not deny
    await sleep(250);
    stdin.write("q"); // "close the pager that reappears"
    await sleep(400);
    stdin.write("\r"); // aimed at the composer: it decides nothing here
    await sleep(300);
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    // Now the person answers the card deliberately: ↓ to `once`, Enter.
    stdin.write(DOWN);
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(h.resolveApproval).toHaveBeenCalledTimes(1);
    // The pager's q closed the pager underneath; the composer is back, and nothing was typed into it.
    h.setBusy(false);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    expect(lastFrame() ?? "").not.toMatch(/› q\b/u);
  });

  it("a card that replaced the pager still takes a deny: Esc well after the last pager key denies", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(CTRL_T);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/transcript · \d+ entr/u));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    stdin.write("j"); // a pager scroll key
    await settleKey();
    expect(h.resolveApproval).not.toHaveBeenCalled();
    await sleep(APPROVAL_ARRIVAL_BARRIER_MS + 300);
    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
  }, 15_000);

  // P2 — mouse reporting stayed on under a preempting card, so wheel reports reached it as text
  // (`[<65;10;5M`) and landed in the draft. The pointer is released while the card is shown.
  it("turns terminal mouse reporting off while an approval covers the transcript pager", async () => {
    const stdout = process.stdout as NodeJS.WriteStream & { isTTY?: boolean };
    const wasTty = stdout.isTTY;
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    stdout.isTTY = true;
    try {
      const h = harness();
      const { lastFrame, stdin, unmount } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      stdin.write(CTRL_T);
      await vi.waitFor(() => expect(writes).toContain(MOUSE_ENABLE));
      const beforeCard = writes.filter((w) => w === MOUSE_DISABLE).length;

      h.setBusy(true);
      h.emit(REQUEST);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
      await vi.waitFor(() => expect(writes.filter((w) => w === MOUSE_DISABLE).length).toBe(beforeCard + 1));
      unmount();
    } finally {
      stdout.isTTY = wasTty;
    }
  });
});
