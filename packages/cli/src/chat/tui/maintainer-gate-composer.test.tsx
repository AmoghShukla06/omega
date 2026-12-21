/**
 * OT-FIX-TUI-1-d (lead ruling 465, option B). In the full-screen terminal TUI-B09's OMEGA_MAINTAINER=1 rule keeps
 * the ten maintainer commands out of the catalog the `/` menu, ⌃P and Tab read. Typed in full, each name and each
 * alias must still run, idle or during a turn:
 *
 * - (1) `/next` (an alias of /blockers) plus Enter runs it; the composer used to read it as half of `/next-step`
 *   and rewrite the line to `/now ` (Composer.tsx knownCommandTokens);
 * - (2) `/m1` and the other aliases no menu row matches show no false "No command /m1" panel;
 * - (9) no full-screen command card names a maintainer command in its example or next steps.
 *
 * The Composer rows are wired the way App wires it (`commands` from allSlashCommandNames, `commandEntries` from
 * allSlashCommandEntries, `unlistedCommandTokens` from maintainerSlashTokens); the App rows mount the real ChatApp,
 * type the line and check what the controller received. The last block is the control with OMEGA_MAINTAINER=1,
 * read from a fresh module graph because the catalog is cached per process.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { Composer } from "./components/Composer.js";
import { filterSlashEntries } from "./components/SlashMenu.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import * as slash from "./slash.js";
import { allSlashCommandEntries, allSlashCommandNames, resolveTuiSlash, type TuiSlashCommandInfo } from "./slash.js";
import { buildSlashCommandPreview } from "./slash-command-preview.js";
import { defaultTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Never read the developer's real home for saved logins (see App.test.tsx). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => []
}));

/** The ten maintainer commands (TUI-B09's `CHAT_MAINTAINER_COMMANDS`). */
const MAINTAINER_COMMANDS = [
  "/release",
  "/release-notes",
  "/dogfood",
  "/readiness",
  "/progress",
  "/blockers",
  "/todos",
  "/components",
  "/framework",
  "/platforms"
] as const;

/** Their 18 aliases. `/next` is a prefix of `/next-step` (/now), `/compat` of `/compact`, `/todo` of the unlisted /todos. */
const MAINTAINER_ALIASES: readonly (readonly [alias: string, command: string])[] = [
  ["/ship", "/release"],
  ["/m1-release", "/release"],
  ["/release-status", "/release"],
  ["/tty-check", "/dogfood"],
  ["/dogfood-tty", "/dogfood"],
  ["/m1", "/readiness"],
  ["/daily-driver", "/readiness"],
  ["/left", "/progress"],
  ["/remaining", "/progress"],
  ["/todo", "/progress"],
  ["/m1-progress", "/progress"],
  ["/blocked", "/blockers"],
  ["/m1-blockers", "/blockers"],
  ["/next", "/blockers"],
  ["/routes", "/components"],
  ["/wiring", "/components"],
  ["/compat", "/platforms"],
  ["/parity", "/platforms"]
];

const ALL_TYPED: readonly string[] = [...MAINTAINER_COMMANDS, ...MAINTAINER_ALIASES.map(([alias]) => alias)];

/** Every maintainer name or alias a text names as a whole command word. */
function maintainerNamed(text: string): string[] {
  return ALL_TYPED.filter((token) =>
    new RegExp(`(^|[^\\w/-])${token.replace(/[-/]/g, (c) => `\\${c}`)}(?![\\w-])`, "m").test(text)
  ).sort();
}

let savedMaintainer: string | undefined;
let catalog: readonly TuiSlashCommandInfo[];
let names: readonly string[];
let unlisted: readonly string[];

/**
 * The tokens App passes as `unlistedCommandTokens`. Where the loader is missing (TUI-B09 before this fix) it reads
 * as an empty list, so the file still runs there and its rows go red one by one.
 */
async function loadUnlisted(): Promise<readonly string[]> {
  const loader = (slash as { maintainerSlashTokens?: () => Promise<readonly string[]> }).maintainerSlashTokens;
  return loader === undefined ? [] : loader();
}

beforeAll(async () => {
  // Without OMEGA_MAINTAINER (TUI-B09 reads exactly "1"), before the catalog is first built and cached.
  savedMaintainer = process.env.OMEGA_MAINTAINER;
  delete process.env.OMEGA_MAINTAINER;
  catalog = await allSlashCommandEntries();
  names = await allSlashCommandNames();
  unlisted = await loadUnlisted();
}, 30_000);

afterAll(() => {
  if (savedMaintainer === undefined) delete process.env.OMEGA_MAINTAINER;
  else process.env.OMEGA_MAINTAINER = savedMaintainer;
});

/** Render the Composer as App does, holding `value`, and press Enter once. */
async function enterInComposer(
  value: string,
  wiring: { readonly catalog: readonly TuiSlashCommandInfo[]; readonly names: readonly string[]; readonly unlisted: readonly string[] },
  busy = false
): Promise<{ submitted: unknown[][]; changed: unknown[][]; frame: string }> {
  const onSubmit = vi.fn();
  const onChange = vi.fn();
  const { stdin, lastFrame, unmount } = render(
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={onChange}
      onSubmit={onSubmit}
      busy={busy}
      commandEntries={wiring.catalog}
      commands={wiring.names}
      unlistedCommandTokens={wiring.unlisted}
      columns={80}
    />
  );
  const frame = lastFrame() ?? "";
  stdin.write("\r");
  try {
    await vi.waitFor(() => expect(onSubmit.mock.calls.length + onChange.mock.calls.length).toBeGreaterThan(0));
  } finally {
    unmount();
  }
  return { submitted: onSubmit.mock.calls, changed: onChange.mock.calls, frame };
}

describe("without OMEGA_MAINTAINER: no list offers a maintainer command, and typed in full each one runs", () => {
  it("App's unlisted-command list is exactly the ten names and their 18 aliases", () => {
    expect([...unlisted].sort()).toEqual([...ALL_TYPED].sort());
  });

  it.each(ALL_TYPED.map((token) => [token] as const))(
    "%s: not in the menu catalog, bare / or Tab; Enter sends it as typed, idle and during a turn, with no 'No command' panel",
    async (token) => {
      expect(catalog.map((entry) => entry.name), "menu catalog").not.toContain(token);
      expect(names, "Tab completion names").not.toContain(token);
      expect(filterSlashEntries("/", catalog).map((entry) => entry.name), "bare /").not.toContain(token);

      for (const busy of [false, true]) {
        const result = await enterInComposer(token, { catalog, names, unlisted }, busy);
        expect(result.frame, `${token} busy=${busy}: the composer holding it`).not.toContain(`No command ${token}`);
        expect(result.submitted, `${token} busy=${busy}: Enter`).toEqual([[token]]);
        expect(result.changed.filter(([value]) => value !== ""), `${token} busy=${busy}: the line was not rewritten`).toEqual([]);
      }
      // The full-screen router passes it to the chat registry, which runs it (maintainer-gate-views.test.ts).
      expect(resolveTuiSlash(token)).toEqual({ kind: "passthrough", text: token });
    },
    30_000
  );

  it("a half-typed user command runs the highlighted row the hint line names (control)", async () => {
    const result = await enterInComposer("/mod", { catalog, names, unlisted });
    expect(result.frame).toContain("⏎ run /model");
    expect(result.submitted).toEqual([["/model"]]);
  });

  it("(9) no full-screen command card names a maintainer command in its example or next steps", () => {
    const offenders = catalog.flatMap((entry) => {
      const preview = buildSlashCommandPreview(entry);
      const text = [preview.coach.example ?? "", preview.coach.next ?? "", ...preview.rows.filter((row) => row.label === "try" || row.label === "next").map((row) => row.value)].join("\n");
      const named = maintainerNamed(text);
      return named.length > 0 ? [`${entry.name}: ${named.join(", ")}`] : [];
    });
    expect(offenders).toEqual([]);
    // The cards keep their other next steps: /copy-context still points at /handoff.
    const copyContext = catalog.find((entry) => entry.name === "/copy-context");
    expect(copyContext).toBeDefined();
    expect(buildSlashCommandPreview(copyContext!).rows.find((row) => row.label === "next")?.value).toContain("/handoff --json");
  });
});

const { render: renderApp, cleanup: cleanupApp } = createTrackedInkRenderer();
afterEach(cleanupApp);

const STATUS: TuiStatus = {
  model: "fixture-model",
  branch: "main",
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

/** A controller that records the slash lines App hands to the chat registry, and every turn submitted. */
function recordingController(): ChatTuiController & { readonly dispatched: string[]; readonly submitted: unknown[] } {
  let handlers: TuiEventHandlers | undefined;
  const dispatched: string[] = [];
  const submitted: unknown[] = [];
  return {
    dispatched,
    submitted,
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {
      handlers = undefined;
    },
    submit(text: string) {
      submitted.push(text);
    },
    interrupt() {
      handlers?.onStatus({ statusLabel: "interrupted", busy: false });
    },
    resolveApproval() {
      handlers?.onStatus({ statusLabel: "ready", busy: false });
    },
    dispatchSlash(line: string) {
      dispatched.push(line);
      handlers?.onMessage({ id: `cmd-${dispatched.length}`, role: "system", text: `ran ${line}` });
    }
  };
}

describe("without OMEGA_MAINTAINER, the real ChatApp: a maintainer alias typed in full runs", () => {
  it.each([
    ["/next", "the menu highlights /now through its alias /next-step"],
    ["/m1", "no menu row matches it"],
    ["/compat", "the menu highlights /compact"]
  ] as const)("%s plus Enter reaches the chat registry as typed (%s)", async (line, why) => {
    const controller = recordingController();
    const { lastFrame, stdin } = renderApp(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(line);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
    // Let the catalog effects settle and the slash panel paint before Enter.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(lastFrame() ?? "").not.toContain(`No command ${line}`);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.dispatched, `${line} (${why})`).toEqual([line]), { timeout: 3_000 });
    expect(controller.submitted, "nothing went to the model").toEqual([]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`ran ${line}`));
  }, 30_000);
});

describe("with OMEGA_MAINTAINER=1: the catalog offers them as TUI-B09 does (control)", () => {
  let listed: { readonly catalog: readonly TuiSlashCommandInfo[]; readonly names: readonly string[]; readonly unlisted: readonly string[] };

  beforeAll(async () => {
    process.env.OMEGA_MAINTAINER = "1";
    vi.resetModules();
    const fresh = await import("./slash.js");
    listed = {
      catalog: await fresh.allSlashCommandEntries(),
      names: await fresh.allSlashCommandNames(),
      unlisted: await ((fresh as { maintainerSlashTokens?: () => Promise<readonly string[]> }).maintainerSlashTokens?.() ?? Promise.resolve([]))
    };
    delete process.env.OMEGA_MAINTAINER;
  }, 30_000);

  it("the menu catalog and Tab list each maintainer command", () => {
    for (const name of MAINTAINER_COMMANDS) {
      expect(listed.catalog.map((entry) => entry.name), name).toContain(name);
      expect(listed.names, name).toContain(name);
    }
  });

  it.each([["/next"], ["/m1"], ["/compat"], ["/release"]] as const)("%s plus Enter is sent as typed", async (token) => {
    const result = await enterInComposer(token, listed);
    expect(result.submitted).toEqual([[token]]);
  });

  it("the /copy-context card keeps /readiness among its next steps", () => {
    const copyContext = listed.catalog.find((entry) => entry.name === "/copy-context");
    process.env.OMEGA_MAINTAINER = "1";
    try {
      expect(buildSlashCommandPreview(copyContext!).rows.find((row) => row.label === "next")?.value).toContain("/readiness --json");
    } finally {
      delete process.env.OMEGA_MAINTAINER;
    }
  });
});
