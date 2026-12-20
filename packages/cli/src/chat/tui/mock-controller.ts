/**
 * A scripted ChatTuiController for render tests + the first integration milestone (and a live demo via
 * `omega chat --tui --demo`). It drives the same event handlers a real controller will, so the React app
 * is wired and verifiable before the real backend bridge lands. No network, no model.
 */
import { LocalSandbox } from "@omega/core";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiEventHandlers,
  TuiModelOption
} from "./types.js";
import { connectorCatalogWithStatus } from "../connectors.js";
import { SchedulerService, type ScheduledTask } from "../scheduler.js";
import { chatSandboxPolicy } from "../sandbox-policy.js";
import { listMentionPathEntries } from "../input-completion.js";
import type { ChatPermissionMode } from "../operator-state.js";
import type { TuiOAuthLoginHooks } from "./oauth-login-relay.js";
import { foldSocietyEvent } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyTree } from "../../society/contract.js";
import { SAMPLE_SOCIETY_RUN } from "../../society/fixture.js";

// The demo shows the SAME 8-vendor catalog the live controller surfaces (only the first is "configured"
// so the picker has a realistic mix) — so `--demo` never misrepresents the product as "3 providers".
const DEMO_MODELS: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: false, via: "none" },
  { vendor: "groq", label: "Groq", defaultModel: "llama-3.3-70b", configured: false, via: "none" },
  { vendor: "openrouter", label: "OpenRouter", defaultModel: "auto", configured: false, via: "none" },
  { vendor: "xai", label: "xAI (Grok)", defaultModel: "grok-4", configured: false, via: "none" },
  { vendor: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", configured: false, via: "none" },
  { vendor: "mistral", label: "Mistral", defaultModel: "mistral-large", configured: false, via: "none" }
];

/** Live status label for an in-progress society run: "society: N of M done" once members exist, else "forming teams". */
function societyProgressLabel(tree: SocietyTree): string {
  const total = tree.totalAgents;
  if (total <= 0) {
    return "society: forming teams";
  }
  let done = 0;
  for (const node of tree.nodes.values()) {
    for (const agent of node.agents) {
      if (agent.status !== "running") {
        done += 1;
      }
    }
  }
  return `society: ${done} of ${total} done`;
}

export interface MockControllerOptions {
  /** Inject a clock-free delay; defaults to setTimeout. Tests pass an immediate runner. */
  readonly schedule?: (fn: () => void, ms: number) => void;
}

export function createMockTuiController(options: MockControllerOptions = {}): ChatTuiController {
  const schedule = options.schedule ?? ((fn, ms) => { setTimeout(fn, ms); });
  let handlers: TuiEventHandlers | undefined;
  // Demo connectors are tracked in memory only — `--demo` never writes real MCP config.
  const demoConnected = new Set<string>();
  // Demo scheduler — in-memory, no wall-clock tick (Phase V); makes /schedule list/create/cancel work offline.
  const demoScheduler = new SchedulerService({ now: () => Date.now(), run: () => {} });
  // A real (offline) governed listing of the cwd, so the `@path` dropdown (I4) is testable in `--demo`
  // without a model/key. Read-only directory listing — no network, no model. Created lazily on first use.
  let demoSandbox: LocalSandbox | undefined;
  // Society routing (Phase F): when on, `submit` scripts a multi-agent society turn — a live tree that grows
  // event-by-event, then ONE settled answer (single in, single out). Mirrors the real controller's flow so
  // the panel + `--demo` are faithful (a scripted demo, like the streamed-reply demo — not a fake product).
  let societyOn = false;
  let societyAuto = false;
  let societyElastic = false;
  let talkingTo: string | undefined;
  let permissionMode: ChatPermissionMode = "default";
  let browserAutonomyMode: "auto" | "approve" = "auto";

  return {
    start(h) {
      handlers = h;
      h.onModelOptions(DEMO_MODELS);
      h.onStatus({ statusLabel: "ready", busy: false, mode: "on-request", effort: "medium", inputTokens: 0, outputTokens: 0 });
    },
    submit(text) {
      const h = handlers;
      if (h === undefined) {
        return;
      }
      // NOTE: no user-message echo here — the App local-echoes the submitted line itself (App.tsx submit path),
      // so echoing again from the controller would double the message. The real controller doesn't echo either.
      h.onStatus({ busy: true, statusLabel: societyOn ? "society: forming teams" : "thinking", turn: 1 });
      if (societyOn) {
        // Replay the recorded run, folding the tree incrementally so the panel shows teams/agents appearing.
        let tree: SocietyTree = EMPTY_SOCIETY_TREE;
        SAMPLE_SOCIETY_RUN.forEach((event, i) => {
          schedule(() => {
            tree = foldSocietyEvent(tree, event);
            if (event.kind === "final") {
              h.onStreamDelta(event.text);              // the single final answer streams as the reply
              h.onStreamEnd();                          // settles into the transcript + clears the tree
              // `settledTurn` marks the GENUINE completion frame (the queue-drain trigger) — same
              // contract as the live controller; interrupt() below never carries it.
              h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true, outputTokens: 18, inputTokens: 40, costPriced: true, costUsd: 0.0019 });
            } else {
              h.onSocietyTree?.(tree);                  // live org tree update
              // Keep the status label honest as the run progresses: once members exist, show how many have
              // finished ("2 of 3 done") instead of a frozen "forming teams" (which reads as stuck).
              h.onStatus({ busy: true, statusLabel: societyProgressLabel(tree) });
            }
          }, 60 + i * 60);
        });
        return;
      }
      schedule(() => h.onThinking({ text: "considering the request…", streaming: true }), 60);
      schedule(() => h.onStreamDelta("Here's a "), 160);
      schedule(() => h.onStreamDelta("**streamed** reply with `code`."), 260);
      schedule(() => {
        h.onStreamEnd();
        h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true, outputTokens: 12, inputTokens: 30, costPriced: true, costUsd: 0.0012 });
      }, 360);
    },
    setSocietyMode(on: boolean) {
      societyOn = on;
      societyAuto = false;
      societyElastic = false;
    },
    setSocietyAuto(on: boolean) {
      societyAuto = on;
      societyElastic = false;
      if (on) { societyOn = false; }
    },
    setSocietyElastic(on: boolean) {
      societyElastic = on;
      if (on) {
        societyOn = true;
        societyAuto = false;
      }
    },
    societyMode() {
      return societyOn || societyAuto || societyElastic;
    },
    societyRoutingMode() {
      if (societyElastic) { return "elastic"; }
      if (societyAuto) { return "auto"; }
      return societyOn ? "on" : "off";
    },
    permissionMode() {
      return permissionMode;
    },
    setPermissionMode(mode) {
      permissionMode = mode;
      handlers?.onStatus({ mode });
    },
    cyclePermissionMode() {
      const order = ["default", "auto-edit", "plan"] as const;
      const idx = order.indexOf(permissionMode as (typeof order)[number]);
      permissionMode = order[idx < 0 ? 0 : (idx + 1) % order.length]!;
      handlers?.onStatus({ mode: permissionMode });
      return permissionMode;
    },
    browserAutonomy() {
      return browserAutonomyMode;
    },
    setBrowserAutonomy(mode) {
      browserAutonomyMode = mode;
    },
    setAddressee(solver: string | undefined) {
      talkingTo = solver;
    },
    addressee() {
      return talkingTo;
    },
    interrupt() {
      handlers?.onStreamEnd();
      handlers?.onStatus({ busy: false, statusLabel: "interrupted" });
    },
    resolveApproval(_id: string, _decision: TuiApprovalDecision) {
      handlers?.onStatus({ statusLabel: "ready" });
    },
    selectModel(vendor: string) {
      const picked = DEMO_MODELS.find((m) => m.vendor === vendor);
      handlers?.onStatus({ model: picked?.defaultModel ?? vendor });
    },
    async switchModel(vendor: string, modelId?: string) {
      const picked = DEMO_MODELS.find((m) => m.vendor === vendor);
      if (picked === undefined) {
        return { ok: false as const, reason: `unknown model provider: ${vendor}` };
      }
      if (!picked.configured) {
        return { ok: false as const, reason: `${picked.label} is not configured; log in before switching to it.` };
      }
      const model = modelId ?? picked.defaultModel;
      handlers?.onStatus({ model, providerId: model, vendor, statusLabel: "model switched" });
      return {
        ok: true as const,
        vendor,
        model,
        providerId: model,
        liveRebound: true,
      };
    },
    completeOnboarding(vendor: string) {
      const picked = DEMO_MODELS.find((m) => m.vendor === vendor);
      if (picked === undefined) {
        return { ok: false as const, reason: `unknown onboarding provider: ${vendor}` };
      }
      if (!picked.configured) {
        return { ok: false as const, reason: `${picked.label} is not configured; log in before completing onboarding.` };
      }
      handlers?.onStatus({ model: picked?.defaultModel ?? vendor, providerId: vendor, statusLabel: "setup complete" });
      return {
        ok: true as const,
        backend: vendor,
        model: picked?.defaultModel ?? vendor,
        completedAt: "demo",
      };
    },
    async loginReuse() {
      return { ok: true, vendor: "openai" as const }; // Render-test mock only; --demo refuses this, and the full-screen menu does not offer reuse.
    },
    async loginApiKey(vendor: string, _key: string) {
      return { ok: true, vendor };
    },
    async openAnthropicConsole() {
      return { url: "https://platform.claude.com/settings/keys" }; // demo: no browser opens
    },
    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginHooks) {
      hooks?.onProceed?.(); // demo: no terms are asked and no browser opens
      return { ok: true, vendor }; // demo: pretend the browser OAuth completed
    },
    listConnectors() {
      return connectorCatalogWithStatus(demoConnected);
    },
    addConnector(id: string) {
      // Demo only: reflect the toggle in memory; no real config is written.
      demoConnected.add(id);
      return { ok: true, note: "(demo — not written to config)" };
    },
    addMcpServer(entry) {
      // Demo only: reflect the add in memory; no real config is written.
      demoConnected.add(entry.name);
      return { ok: true, note: `(demo) added "${entry.name}" (gated); tools load on next start` };
    },
    // Phase V — in-memory scheduler (no real tick); list/create/cancel work for demos + tests.
    scheduleTask(spec) {
      return Promise.resolve(demoScheduler.add(spec));
    },
    listScheduledTasks() {
      return demoScheduler.list();
    },
    cancelScheduledTask(id) {
      return demoScheduler.cancel(id);
    },
    async fireSchedulerEvent(name) {
      return demoScheduler.fireEvent(name);
    },
    storeMcpSecret(_envVarName, _value) {
      // Demo: no real secret is written.
    },
    async importProviderKeys(_tool) {
      // Demo: no real keys are read or written.
      return { imported: [], note: "(demo — no keys imported)" };
    },
    onScheduledFire(_cb: (prompt: string, origin: "scheduled", task?: ScheduledTask) => unknown) {
      // Demo: no wall-clock tick; firing is exercised by the live controller, not the mock.
    },
    async listPathEntries(dir: string) {
      if (demoSandbox === undefined) {
        demoSandbox = new LocalSandbox(chatSandboxPolicy(process.cwd()));
      }
      const sandbox = demoSandbox;
      return listMentionPathEntries(dir, (rel) => sandbox.listFiles(rel));
    },
    stop() {
      handlers?.onExit();
    }
  };
}

/**
 * OT-FIX-TUI-2 — the controller `omega chat --tui --demo` runs: the scripted mock above, labelled as a
 * demo. No model runs in it, so it must not look like a connected session:
 * - ready frames use {@link DEMO_STATUS_LABEL}; other idle labels carry the demo prefix. The App's
 *   own settled frames use `idleStatusLabel`, and `signInRefusal` prevents every menu action;
 * - a settled turn reports no priced cost (`costPriced: false`, no `costUsd`): its token counts are
 *   scripted, so a price would be invented;
 * - every model row is marked "(demo)" and not configured, and a model switch, onboarding completion or
 *   sign-in is refused (the mock reports a configured Anthropic row and sign-ins that never happened).
 * The render tests keep using {@link createMockTuiController} unchanged.
 */
export function createDemoTuiController(options: MockControllerOptions = {}): ChatTuiController {
  const base = createMockTuiController(options);
  const refuse = async () => ({ ok: false as const, reason: DEMO_SIGNS_NOTHING_IN });
  return {
    ...base,
    signInRefusal: DEMO_SIGNS_NOTHING_IN,
    idleStatusLabel: DEMO_STATUS_LABEL,
    start(h) {
      base.start({
        ...h,
        onModelOptions: (options) => h.onModelOptions(options.map(demoModelRow)),
        onStatus: (status) => h.onStatus(demoStatus(status))
      });
    },
    selectModel() {
      // Nothing to select: the demo has no model, and its status keeps the demo label.
    },
    async switchModel() {
      return { ok: false as const, reason: DEMO_RUNS_NO_MODEL };
    },
    completeOnboarding() {
      return { ok: false as const, reason: DEMO_RUNS_NO_MODEL };
    },
    loginReuse: refuse,
    loginApiKey: refuse,
    loginOAuth: refuse,
    openAnthropicConsole: async () => { throw new Error(DEMO_SIGNS_NOTHING_IN); }
  };
}

/** The ready label of `--demo`; other idle labels retain a demo prefix too. */
export const DEMO_STATUS_LABEL = "demo — scripted, no model";
const DEMO_RUNS_NO_MODEL = "the demo runs no model; its replies are scripted. Start omega chat without --demo to use one.";
const DEMO_SIGNS_NOTHING_IN = "the demo signs nothing in; start omega chat without --demo to connect a provider.";

function demoModelRow(model: TuiModelOption): TuiModelOption {
  return { ...model, label: `${model.label} (demo)`, configured: false, via: "none" };
}

type DemoStatusFrame = Parameters<TuiEventHandlers["onStatus"]>[0];

function demoStatus(status: DemoStatusFrame): DemoStatusFrame {
  const { costUsd: _scriptedCost, ...rest } = status;
  return {
    ...rest,
    ...(status.statusLabel === "ready"
      ? { statusLabel: DEMO_STATUS_LABEL }
      : status.busy === false && status.statusLabel !== undefined
        ? { statusLabel: `demo — ${status.statusLabel}` }
        : {}),
    ...(status.costPriced !== undefined || status.costUsd !== undefined ? { costPriced: false } : {})
  };
}
