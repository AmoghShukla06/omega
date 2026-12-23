import { afterEach, describe, expect, it, vi } from "vitest";
import { Text } from "ink";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./theme.js";
import { render, cleanup } from "ink-testing-library";
import { useApprovalSubmission, type ApprovalSubmission, type ApprovalSubmissionInput } from "./useApprovalSubmission.js";
import type { TuiApprovalRequest } from "./types.js";
import { isK1DisplayFor, k1GrantReady, renderK1Section } from "../decision-surface-envelope.js";

const request: TuiApprovalRequest = { id: "synthetic-attempt", command: "printable", risk: "low", allowedDecisions: ["once", "deny"] };
function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function mount(input: ApprovalSubmissionInput) {
  let latest: ApprovalSubmission | undefined;
  function Harness() {
    latest = useApprovalSubmission(input);
    const display = latest.state?.errorDisplay;
    return <Text>{display === undefined ? "" : renderK1Section(display, "error", "verbatim").text}</Text>;
  }
  const view = render(<Harness />);
  return { view, get: () => latest! };
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("C26 repair origin paint custody", () => {
  it.each([{ columns: 120, rows: 40 }, { columns: 52, rows: 24 }])(
    "sanitizes legacy provenance in the $columns-column approval card without changing the command",
    async ({ columns, rows }) => {
      const onDecide = vi.fn();
      const origin = `background lane bg-1 · Co${String.fromCharCode(0x202e)}der`;
      const raw = { ...request, command: "chmod 777 fixture.txt", origin };
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={raw} onDecide={onDecide}
        columns={columns} rows={rows} motion="off" />);
      await vi.waitFor(() => expect(view.lastFrame()).toContain("from · background lane bg-1 · Co\\u202eder"));
      expect(view.lastFrame()).toContain("Hidden characters found");
      expect(view.lastFrame()).not.toContain(String.fromCharCode(0x202e));
      expect(view.lastFrame()).toContain("chmod 777 fixture.txt");
      expect(raw.origin).toBe(origin); expect(raw.command).toBe("chmod 777 fixture.txt");
      expect(onDecide).not.toHaveBeenCalled();
    }
  );

  it("keeps provenance visible on every full-view page", async () => {
    const onDecide = vi.fn();
    const raw = { ...request, origin: "background lane bg-pages · Coder", command: Array.from({ length: 40 }, (_, i) => `echo row-${i}`).join("\n") };
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={raw} onDecide={onDecide}
      columns={80} rows={30} motion="off" />);
    await vi.waitFor(() => expect(view.lastFrame()).toContain(`from · ${raw.origin}`));
    view.stdin.write(String.fromCharCode(15));
    await vi.waitFor(() => expect(view.lastFrame()).toContain("the whole request · lines 1"));
    expect(view.lastFrame()).toContain(`from · ${raw.origin}`);
    view.stdin.write(" ");
    await vi.waitFor(() => expect(view.lastFrame()).not.toContain("echo row-0"));
    expect(view.lastFrame()).toContain(`from · ${raw.origin}`);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("withholds a grant when provenance cannot fit the viewport", async () => {
    const onDecide = vi.fn();
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const view = render(<ApprovalOverlay theme={defaultTuiTheme}
      request={{ ...request, origin: `background lane bg-long · ${"lane ".repeat(100)}` }}
      onDecide={onDecide} columns={52} rows={20} motion="off" />);
    await vi.waitFor(() => expect(view.lastFrame()).toContain("background lane bg-long"));
    clock.mockReturnValue(11_000);
    view.stdin.write("1");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("ctrl-c deny + stop the turn"));
    expect(onDecide).not.toHaveBeenCalled();
    view.stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });
});

describe("r2-17 current-attempt original rejection custody", () => {
  for (const thrownAsError of [true, false]) {
    it(`r2-17 full ${thrownAsError ? "Error.message" : "String(error)"} survives projection and retry`, async () => {
      const raw = "head\u001b]0;payload\u0007\n" + "x".repeat(300) + "​tail";
      let tries = 0;
      const resolveApproval = vi.fn(async () => { if (++tries === 1) throw (thrownAsError ? new Error(raw) : raw); });
      const onResolved = vi.fn();
      const h = mount({ resolveApproval, onResolved });
      await vi.waitFor(() => expect(h.get()).toBeDefined());
      h.get().decide(request, "deny");
      await vi.waitFor(() => expect(h.get().state?.error).toBe(raw));
      const state = h.get().state!;
      expect(state.errorIdentity, "r2-17 rejection identity exists").toBeDefined();
      expect(state.errorDisplay, "r2-17 rejection envelope exists").toBeDefined();
      expect(isK1DisplayFor(state.errorIdentity, state.errorDisplay)).toBe(true);
      expect(state.errorDisplay!.fields.some((f) => f.original === raw)).toBe(true);
      expect(state.errorDisplay!.hasHidden).toBe(true);
      const shown = renderK1Section(state.errorDisplay!, "error", "verbatim");
      expect(shown.text).toBe("head\\u001b]0;payload\\u0007\n" + "x".repeat(300) + "\\u200btail");
      expect(k1GrantReady(state.errorIdentity!, state.errorDisplay!)).toBe(false);
      expect(h.get().inFlight(request.id)).toBe(false);
      h.get().decide(request, "deny");
      await vi.waitFor(() => expect(onResolved).toHaveBeenCalledWith(request.id));
      await vi.waitFor(() => expect(h.get().state).toBeUndefined());
      expect(resolveApproval).toHaveBeenCalledTimes(2);
    });
  }

  it("r2-17 released stale rejection cannot overwrite the next rejection pair", async () => {
    const first = deferred(), second = deferred();
    let tries = 0;
    const h = mount({ resolveApproval: () => ++tries === 1 ? first.promise : second.promise, onResolved: vi.fn() });
    await vi.waitFor(() => expect(h.get()).toBeDefined());
    h.get().decide(request, "once");
    await vi.waitFor(() => expect(h.get().state?.submitting).toBe(true));
    h.get().release(request.id, "synthetic release");
    await vi.waitFor(() => expect(h.get().state?.submitting).toBe(false));
    h.get().decide(request, "deny");
    second.reject(new Error("current​"));
    await vi.waitFor(() => expect(h.get().state?.error).toBe("current​"));
    expect(h.get().state?.errorDisplay).toBeDefined();
    const state = h.get().state;
    first.reject(new Error("stale\u001b"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.get().state).toBe(state);
  });

  it("r2-17 timeout releases and late success still settles the original id", async () => {
    const first = deferred();
    const onResolved = vi.fn();
    const h = mount({ resolveApproval: () => first.promise, onResolved, submitTimeoutMs: 25 });
    await vi.waitFor(() => expect(h.get()).toBeDefined());
    h.get().decide(request, "deny");
    await vi.waitFor(() => expect(h.get().state?.error).toContain("was not acknowledged"));
    expect(h.get().inFlight(request.id)).toBe(false);
    first.resolve();
    await vi.waitFor(() => expect(onResolved).toHaveBeenCalledWith(request.id));
    await vi.waitFor(() => expect(h.get().state).toBeUndefined());
  });

  it("r2-17 duplicate submit, unsupported choices and clear retain their raw lifecycle", async () => {
    const pending = deferred();
    const resolveApproval = vi.fn(() => pending.promise);
    const h = mount({ resolveApproval, onResolved: vi.fn() });
    await vi.waitFor(() => expect(h.get()).toBeDefined());
    h.get().decide(request, "once");
    h.get().decide(request, "once");
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    h.get().release(request.id, "synthetic release");
    h.get().decide(request, "always");
    await vi.waitFor(() => expect(h.get().state?.error).toContain("not supported"));
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    h.get().clear(request.id);
    await vi.waitFor(() => expect(h.get().state).toBeUndefined());
    pending.resolve();
  });
});
