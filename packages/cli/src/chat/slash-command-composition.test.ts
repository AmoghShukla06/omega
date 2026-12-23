import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryDurableRunStore, OMEGA_PLUGIN_MANIFEST_FILE, OMEGA_PLUGIN_MANIFEST_PROTOCOL, registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf, type AgentSpec, type JsonObject, type Message, type ModelRequest, type ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider } from "@omega/browser-tools-provider";
import { BROWSER_DRIVER_TOOLS } from "./browser-driver-status.js";
import { browserOriginPolicyFromConfig, type ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  CHAT_COMMAND_PALETTE,
  CHAT_RETIRED_COMMANDS,
  CHAT_TRUST_COMMAND_PALETTE_ENTRY,
  commandPaletteRecords,
  hostedBackendUnavailableTokens,
  isDiscoverableCommandToken,
  isHostedBackendUnavailableToken,
  renderUnknownSlashCommand,
} from "./command-palette.js";
import { externalPlatformCommandReferences } from "./external-platform-surface.js";
import {
  buildSlashCommandExecutionCoverage,
  type ChatSlashInvalidArgumentScenario,
  type ChatSlashJsonReceiptScenario,
  type ChatSlashModelBackedExecutionScenario,
  type ChatSlashWorkflowCockpitScenario
} from "./slash-command-execution-coverage.js";
import {
  createChatSlashComposition,
  type ChatSlashCompositionInput
} from "./slash-command-composition.js";
import { allSlashCommandEntries, resolveTuiSlash, TUI_NATIVE_COMMANDS, tuiNativeHelpCommands } from "./tui/slash.js";
import { restoreTranscript } from "./session-controls.js";
import { liveChatSessionRef } from "./session-switch.js";
import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { BACKGROUND_LANE_PROTOCOL } from "./background-tasks.js";
import { pluginRegistryPath, readPluginRegistry, sessionPluginRecords, writePluginRegistry } from "../plugin-store.js";
import { createChatSessionSpend, SESSION_TOKEN_BUDGET_REASON } from "./turn-cost.js";

const tempRoots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("/browser shows the policy the tool runtime resolved", () => {
  it("keeps showing the runtime's policy after the config object changes mid-session", async () => {
    const out = capture();
    const config: { browser: { deniedOrigins?: string[]; blockIpLiterals?: boolean } } = {
      browser: { deniedOrigins: ["https://a.example.test"] }
    };
    const browserOriginPolicy = browserOriginPolicyFromConfig({ browser: config.browser });
    const runtime = createChatSlashComposition(fixtureInput({ out, config: config as never, browserOriginPolicy }));
    config.browser = { deniedOrigins: ["https://b.example.test"], blockIpLiterals: true };

    expect(await runtime.registry.dispatch("/browser", runtime.context)).toBe(true);

    const text = out.text();
    expect(text).toContain("Denied origins: https://a.example.test");
    expect(text).toContain("IP literals: allowed");
    expect(text).not.toContain("b.example.test");
    expect(text).not.toContain("IP literals: blocked");
  });
});

describe("prompt commands of a --plugin-dir plugin", () => {
  function pluginDir(name: string, commands: readonly { name: string; prompt: string }[]): string {
    const root = tempWorkspace();
    writeFileSync(path.join(root, OMEGA_PLUGIN_MANIFEST_FILE), JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "acme.notes",
      name,
      version: "1.0.0",
      description: "notes",
      engines: { omega: "*" },
      contributes: { commands: commands.map((command) => ({ ...command, summary: `run ${command.name}` })) }
    }));
    return root;
  }
  const session = (args: readonly string[], env: NodeJS.ProcessEnv, out = capture()) => {
    const fixture = fixtureInput({ out });
    return { out, runtime: createChatSlashComposition({ ...fixture, args, io: { ...fixture.io, env } }) };
  };

  it("runs in this session only, and never writes the registry", async () => {
    const env = { ...process.env, OMEGA_HOME: tempWorkspace() };
    const dir = pluginDir("dev", [{ name: "triage", prompt: "Triage the note." }]);
    const { runtime } = session(["--plugin-dir", dir], env);
    expect(await runtime.registry.dispatch("/plugin:acme.notes:triage crash on boot", runtime.context)).toBe(true);
    expect(runtime.context.pendingTurnInput).toBe("Triage the note.\n\ncrash on boot");
    expect(existsSync(pluginRegistryPath(env))).toBe(false);
    expect(session([], env).runtime.registry.has("/plugin:acme.notes:triage")).toBe(false);
  });

  it("replaces the installed copy of the same plugin, with every command it had", async () => {
    const env = { ...process.env, OMEGA_HOME: tempWorkspace() };
    const installed = pluginDir("installed", [{ name: "triage", prompt: "Old prompt." }, { name: "retired", prompt: "Gone." }]);
    const record = sessionPluginRecords([installed]).plugins[0]!;
    writePluginRegistry({ ...readPluginRegistry(env), plugins: [record] }, env);
    expect(session([], env).runtime.registry.has("/plugin:acme.notes:retired")).toBe(true);

    const { runtime } = session([`--plugin-dir=${pluginDir("dev", [{ name: "triage", prompt: "New prompt." }])}`], env);
    await runtime.registry.dispatch("/plugin:acme.notes:triage", runtime.context);
    expect(runtime.context.pendingTurnInput).toBe("New prompt.");
    expect(runtime.registry.has("/plugin:acme.notes:retired")).toBe(false);
  });

});
describe("fullscreen /help and the command registry agree", () => {
  // Fullscreen `/help all` and `/help <name>` run in this registry, which only knew the line-mode catalog:
  // `/help /skin` (and 14 more commands the TUI runs) said "no commands matched", and `/help /stop` gave the
  // line-mode usage. The TUI now passes its own commands in; this guard runs in both directions.
  function fullscreenRuntime(out: ReturnType<typeof capture>) {
    return createChatSlashComposition({ ...fixtureInput({ out }), inputLayer: "ink", surfaceCommands: tuiNativeHelpCommands() });
  }
  async function helpText(runtime: ReturnType<typeof fullscreenRuntime>, out: ReturnType<typeof capture>, line: string): Promise<string> {
    const before = out.text().length;
    expect(await runtime.registry.dispatch(line, runtime.context)).toBe(true);
    return out.text().slice(before);
  }
  const listedRows = (text: string): string[] =>
    text.split("\n").map((line) => /^ {4}(\/\S+)\s/u.exec(line)?.[1]).filter((name): name is string => name !== undefined);

  it("/help all names every registered command once, and every name it lists runs", async () => {
    const out = capture();
    const runtime = fullscreenRuntime(out);
    const rows = listedRows(await helpText(runtime, out, "/help all"));
    expect(rows.length).toBeGreaterThan(100);
    expect(new Set(rows).size, "a command is listed twice").toBe(rows.length);
    const listed = new Set(rows);

    // Registered -> listed. A name /help all does not print as its own row must be an alias that
    // `/help <name>` resolves to the command that owns it.
    const registered = [...new Set([
      ...TUI_NATIVE_COMMANDS.map((command) => command.name),
      ...runtime.registry
        .palette()
        .map((entry) => entry.name.trim().split(/\s+/)[0] ?? entry.name)
        .filter((token) => isDiscoverableCommandToken(token))
    ])];
    const missing: string[] = [];
    for (const token of registered) {
      if (listed.has(token)) continue;
      if ((await helpText(runtime, out, `/help ${token}`)).includes("no commands matched")) missing.push(token);
    }
    expect(missing, `registered but not in /help: ${missing.join(", ")}`).toEqual([]);
    for (const command of TUI_NATIVE_COMMANDS) {
      expect(listed.has(command.name), `${command.name} missing from /help all`).toBe(true);
    }

    // Listed -> runs: the TUI handles it, the registry resolves it, or it is a declared hosted refusal.
    const dead = rows.filter((name) =>
      resolveTuiSlash(name).kind === "passthrough" &&
      runtime.registry.resolve(name) === undefined &&
      !isHostedBackendUnavailableToken(name)
    );
    expect(dead, `listed in /help all but nothing runs it: ${dead.join(", ")}`).toEqual([]);
  });

  it("/help <name> finds every TUI command and alias in the TUI's own words", async () => {
    const out = capture();
    const runtime = fullscreenRuntime(out);
    const unmatched: string[] = [];
    for (const command of TUI_NATIVE_COMMANDS) {
      for (const token of [command.name, ...(command.aliases ?? [])].filter((name) => name.startsWith("/"))) {
        const text = await helpText(runtime, out, `/help ${token}`);
        if (text.includes("no commands matched") || !text.includes(command.name)) unmatched.push(`${token} -> ${command.name}`);
      }
    }
    expect(unmatched, unmatched.join("\n")).toEqual([]);

    const stop = await helpText(runtime, out, "/help /stop");
    expect(stop).toContain("stop the current response");
    expect(stop).not.toContain("stop the session cleanly");
    const theme = await helpText(runtime, out, "/help /theme");
    expect(theme).toContain("switch theme");
    expect(theme).not.toContain("set terminal theme mode");
    expect(await helpText(runtime, out, "/help /skin")).toContain("branding skin");
  });

  it("/help <alias> still finds a registry alias whose command the TUI replaced", async () => {
    // A TUI command replaces the line-mode entry of the same name, but that entry's other aliases still run
    // in the TUI (`/reset`, `/backend`, `/auth`, `/signout`, `/recipe`). `/help` must keep finding them.
    const out = capture();
    const runtime = fullscreenRuntime(out);
    const surface = tuiNativeHelpCommands();
    const replaced = new Set(surface.map((command) => command.name));
    const claimed = new Set(surface.flatMap((command) => [command.name, ...command.aliases]));
    const lost: string[] = [];
    const replacedEntries = runtime.registry.palette().filter((entry) => replaced.has(entry.name.trim().split(/\s+/)[0] ?? entry.name));
    expect(replacedEntries.length).toBeGreaterThan(10);
    for (const entry of replacedEntries) {
      for (const alias of entry.aliases.filter((token) => isDiscoverableCommandToken(token) && !claimed.has(token))) {
        if ((await helpText(runtime, out, `/help ${alias}`)).includes("Commands matching")) lost.push(`${alias} (${entry.name})`);
      }
    }
    expect(lost, `/help no longer finds: ${lost.join(", ")}`).toEqual([]);
    expect(await helpText(runtime, out, "/help /reset")).toContain("/new");
    expect(await helpText(runtime, out, "/help /backend")).toContain("/model");
    expect(await helpText(runtime, out, "/help /recipe")).toContain("/workflow");
  });

  it("line mode keeps its own catalog: the TUI-only commands are not listed there", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    expect(await helpText(runtime, out, "/help /skin")).toContain("no commands matched");
  });
});

describe("catalog and registry agree (GATE-TUI-001..004)", () => {
  // The Gate re-run found four BROKEN rows with one cause: names the operator can type that the
  // MENU's entry list does not hold. The panel then said `No command /x` about commands that work,
  // and Enter replaced the typed token with a fuzzy neighbour. Enter is fixed separately; this test
  // is the standing guard, and it runs in BOTH directions because only the second would have caught
  // this defect.

  it("every cataloged command either resolves in the registry or is a declared hosted refusal", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const offenders: string[] = [];
    for (const [name] of CHAT_COMMAND_PALETTE) {
      if (isHostedBackendUnavailableToken(name)) {
        continue; // answered honestly by the unknown-command card, deliberately not registered
      }
      const nativeAction = resolveTuiSlash(name);
      const nativelyHandled = nativeAction.kind !== "passthrough";
      if (!nativelyHandled && runtime.registry.resolve(name) === undefined) {
        offenders.push(name);
      }
    }
    expect(offenders, `cataloged but neither registered nor honestly refused: ${offenders.join(", ")}`)
      .toEqual([]);
  });

  it("every registered command the operator can discover is in the menu's entry list", async () => {
    // THE DIRECTION THAT FAILED. `/changelog` and `/offload` were registered and answering, with no
    // palette entry — so the menu could not match them, showed `No command`, and Enter substituted a
    // neighbour. A name may be absent only if it is deliberately hidden from discovery.
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const listed = new Set((await allSlashCommandEntries()).map((entry) => entry.name));
    // Compare the leading TOKEN. A registry name may carry a subcommand (`/permissions rules`), and
    // the menu correctly lists the command it belongs to (`/permissions`) — the operator types the
    // token, so the token is the unit the menu has to know.
    const missing = [...new Set(
      runtime.registry
        .palette()
        .map((entry) => entry.name.trim().split(/\s+/)[0] ?? entry.name)
        .filter((token) => !listed.has(token) && isDiscoverableCommandToken(token))
    )];
    expect(missing, `registered and discoverable but absent from the menu list: ${missing.join(", ")}`)
      .toEqual([]);
  });

  it("names the two the Gate re-run caught, so a silent removal re-opens it here", async () => {
    const listed = new Set((await allSlashCommandEntries()).map((entry) => entry.name));
    expect(listed.has("/changelog")).toBe(true);
    expect(listed.has("/offload")).toBe(true);
  });

  // TUI-B09 (X19; lead ruling 147). The registry keeps every retired command routable (typed, it answers one
  // line), but neither its palette nor Tab completion offers one.
  it("offers no retired command in the registry palette or completion; typed, each answers one line", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const paletteNames = new Set(runtime.registry.palette().map((entry) => entry.name));
    const completion = new Set(runtime.registry.completionNames());
    for (const command of ["/yolo", "/stickers", "/tui", "/experimental", "/claude-api", "/setup-bedrock", "/upgrade", "/heapdump"]) {
      expect(paletteNames.has(command), `${command} in the registry palette`).toBe(false);
      expect(completion.has(command), `${command} completes`).toBe(false);
      const before = out.text().length;
      expect(await runtime.registry.dispatch(`${command} anything`, runtime.context)).toBe(true);
      const printed = out.text().slice(before);
      expect(printed, command).toMatch(new RegExp(`^ {2}${command} → \\S[^\\n]*\\n$`, "u"));
    }
    expect(out.text()).not.toContain("guidance-only");
    expect(out.text()).not.toContain("boundary    :");
  });

  it("control: a retired command's --json receipt is unchanged", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    expect(await runtime.registry.dispatch("/stickers --json", runtime.context)).toBe(true);
    const parsed = JSON.parse(out.text().trim()) as { externalPlatform: { command: string; status: string } };
    expect(parsed.externalPlatform).toEqual(expect.objectContaining({ command: "/stickers", status: "guidance-only" }));
  });

  // TUI-B09 owns the catalog line for TUI-B08's /trust (plan item X15). A catalog line with no handler is a dead end,
  // so the line-mode catalog lists /trust exactly when the line-mode registry answers it. A full-screen /trust lists
  // itself from TUI_NATIVE_COMMANDS, and must use the same words.
  it("catalogs /trust only where something answers it, in one set of words", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    expect(CHAT_COMMAND_PALETTE.some(([name]) => name === "/trust")).toBe(runtime.registry.resolve("/trust") !== undefined);
    if (resolveTuiSlash("/trust").kind !== "passthrough") {
      expect(TUI_NATIVE_COMMANDS.find((command) => command.name === "/trust")?.summary).toBe(CHAT_TRUST_COMMAND_PALETTE_ENTRY[1]);
    }
    expect(CHAT_TRUST_COMMAND_PALETTE_ENTRY).toEqual([
      "/trust",
      "trust this folder so Omega reads its AGENTS.md — /trust reset forgets a saved trust"
    ]);
  });
});

describe("true status: chat surfaces state their true status", () => {
  // Each one states its true status: a "coming soon" token, a guidance-only card and the /platforms parity count each say what
  // the chat does, in neutral words, and nothing claims to work when it does not. Each case reads the behaviour from the
  // composed registry (what typing the command reaches), never from the label under test.
  const cardNames = new Set(externalPlatformCommandReferences().filter((ref) => !ref.inventoryOnly).map((ref) => ref.name));
  type Behaviour = "runs" | "guidance-only" | "not-available" | "unknown";
  function dispatchBehaviour(runtime: ReturnType<typeof createChatSlashComposition>, token: string): Behaviour {
    const resolved = runtime.registry.resolve(token);
    if (resolved === undefined) {
      // `/exit` and `/stop` are session controls the chat loop answers before the registry; resolveTuiSlash knows them.
      if (resolveTuiSlash(token).kind !== "passthrough") return "runs";
      return isHostedBackendUnavailableToken(token) ? "not-available" : "unknown";
    }
    return cardNames.has(resolved.command.name) ? "guidance-only" : "runs";
  }
  async function parity(runtime: ReturnType<typeof createChatSlashComposition>, out: ReturnType<typeof capture>, line: string) {
    await runtime.registry.dispatch(line, runtime.context);
    const record = out.text().split("\n").filter((row) => row.startsWith("{\"externalPlatformParity\":")).at(-1);
    return (JSON.parse(record!) as { externalPlatformParity: {
      status: string; total: number; covered: number; missing: number; workflowEquivalent: number;
      equivalents?: { externalCommand: string; servedBy: string }[]; coverageRule: string;
      behaviourCounts: Record<string, number>;
      rows: { externalCommand: string; coverage: string; behaviour: string }[];
    } }).externalPlatformParity;
  }

  it("every /platforms --parity row states the behaviour its command has, and its label agrees", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const receipt = await parity(runtime, out, "/platforms --parity --include-compat --json");
    expect(receipt.rows).toHaveLength(receipt.total);
    const wrong: string[] = [];
    for (const row of receipt.rows) {
      const actual = dispatchBehaviour(runtime, row.externalCommand);
      if (row.behaviour !== actual) wrong.push(`${row.externalCommand}: states ${row.behaviour}, dispatch ${actual}`);
      const labelRuns = row.coverage === "native" || row.coverage === "native-alias" || row.coverage === "workflow-equivalent";
      if (labelRuns !== (actual === "runs")) wrong.push(`${row.externalCommand}: labelled ${row.coverage}, dispatch ${actual}`);
    }
    expect(wrong).toEqual([]);
  });

  it("/platforms --parity counts as covered only the native and native-alias rows whose command runs", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const receipt = await parity(runtime, out, "/platforms --parity --include-compat --json");
    const runs = (row: { externalCommand: string }) => dispatchBehaviour(runtime, row.externalCommand) === "runs";
    const covered = receipt.rows.filter((row) => (row.coverage === "native" || row.coverage === "native-alias") && runs(row)).length;
    expect(receipt.covered).toBe(covered);
    expect(receipt.covered).toBeLessThan(receipt.total);
    expect(receipt.missing).toBe(receipt.total - covered - receipt.workflowEquivalent);
    expect(receipt.missing).toBe(receipt.behaviourCounts["guidance-only"]! + receipt.behaviourCounts["not-available"]!);
    expect(receipt.status).toBe("partial");
    await runtime.registry.dispatch("/platforms --parity", runtime.context);
    expect(out.text()).toContain(`coverage    : ${covered}/${receipt.total} covered`);
    expect(out.text()).not.toContain(`${receipt.total}/${receipt.total} covered`);
  });

  it("/platforms --parity shows the workflow-equivalent row as its own count, with what serves it, and never as covered", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const receipt = await parity(runtime, out, "/platforms --parity --include-compat --json");
    // The rows Omega does another way: they run here, and they are counted apart from `covered`.
    const equivalentRows = receipt.rows.filter((row) => row.coverage === "workflow-equivalent");
    expect(equivalentRows.map((row) => row.externalCommand)).toEqual(["/background", "/deep-research"]);
    expect(dispatchBehaviour(runtime, "/background")).toBe("runs");
    expect(dispatchBehaviour(runtime, "/deep-research")).toBe("runs");
    expect(receipt.workflowEquivalent).toBe(2);
    expect(receipt.equivalents).toEqual([
      { externalCommand: "/background", servedBy: "/background [researcher|coder] <task>" },
      { externalCommand: "/deep-research", servedBy: "/deep-research <question>" }
    ]);
    expect([receipt.covered, receipt.total, receipt.missing]).toEqual([67, 108, 39]); // /cd is native now
    expect(receipt.coverageRule).toBe(
      "covered counts native and native-alias rows whose command runs in this chat; a workflow-equivalent row is counted apart, as an equivalent, never as covered; guidance-only and not-available rows are missing"
    );
    const equivalent = "2 equivalent (/background, served by /background [researcher|coder] <task>; /deep-research, served by /deep-research <question>)";
    await runtime.registry.dispatch("/platforms --parity", runtime.context);
    await runtime.registry.dispatch("/platforms", runtime.context);
    const text = out.text();
    expect(text).toContain(`    coverage    : 67/108 covered · ${equivalent} · missing=39 (26 guidance-only, 13 not available in this release) · visible=`);
    expect(text).toContain(`    parity      : Claude Code Commands 67/108 covered · ${equivalent} · missing=39 (26 guidance-only, 13 not available in this release)\n`);
    expect(text).not.toContain("workflow-equivalent=");
    expect(text).not.toContain("68/108 covered"); // the workflow-equivalent row is never counted as covered
  });

  it("a token nothing registers says it is not available in this release, never coming soon, and does not run", () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const unregistered = hostedBackendUnavailableTokens().filter((token) => runtime.registry.resolve(token) === undefined);
    expect(unregistered.length).toBeGreaterThanOrEqual(15);
    for (const token of unregistered) {
      const human = renderUnknownSlashCommand(`${token} x`);
      expect(human, token).toContain("Status: not available in this release");
      expect(human, token).not.toMatch(/coming soon|coming-soon|roadmap|\byet\b/iu);
      const json = JSON.parse(renderUnknownSlashCommand(token, [], { json: true })) as { commandError: { reason: string; availability: { status: string; registered: boolean } } };
      expect(json.commandError.availability, token).toEqual(expect.objectContaining({ status: "not-available", registered: false }));
    }
    // A token on that list that the chat does register runs: /schedule is the local scheduler.
    expect(dispatchBehaviour(runtime, "/schedule")).toBe("runs");
  });

  it("every guidance-only card's summary starts with 'does not', and the card changes nothing", async () => {
    const out = capture();
    const fixture = fixtureInput({ out });
    const runtime = createChatSlashComposition(fixture);
    const before = operatorSnapshot(fixture.operatorState);
    const historyBefore = structuredClone(fixture.history);
    // Retired cards are deliberately absent from every discovery palette. Inspect the actual
    // registered descriptor reached by a typed command, without putting dead ends back in help.
    const summaries = new Map([...cardNames].map((name) => [name, runtime.registry.resolve(name)?.command.summary]));
    expect(cardNames.size).toBeGreaterThanOrEqual(30);
    const wrong: string[] = [];
    for (const name of cardNames) {
      if (!(summaries.get(name) ?? "").startsWith("does not")) wrong.push(`${name}: "${summaries.get(name)}"`);
      expect(dispatchBehaviour(runtime, name), name).toBe("guidance-only");
      await runtime.registry.dispatch(`${name} --json`, runtime.context);
      expect(operatorSnapshot(fixture.operatorState), name).toEqual(before);
      expect(fixture.history, name).toEqual(historyBefore);
    }
    expect(wrong).toEqual([]);
  });

  it("the outside-chat steps of every card and inventory entry name no product: each says 'if it offers one' or similar", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    for (const name of cardNames) await runtime.registry.dispatch(`${name} --json`, runtime.context);
    // The inventory lists every entry, the inventory-only ones (/mention, /insights, /ultrareview ...) included.
    await runtime.registry.dispatch("/platforms --include-compat --json", runtime.context);
    // Every `external` / `externalActions` / `externalSteps` list anywhere in those JSON receipts.
    const keys = new Set(["external", "externalActions", "externalSteps"]);
    const collect = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.flatMap(collect);
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value).flatMap(([key, child]) =>
        keys.has(key) && Array.isArray(child) ? child.filter((s): s is string => typeof s === "string") : collect(child));
    };
    const steps = out.text().split("\n").filter((row) => row.startsWith("{")).flatMap((row) => collect(JSON.parse(row)));
    expect(steps.length).toBeGreaterThanOrEqual(externalPlatformCommandReferences().length);
    expect(steps.filter((step) => /when available|coming soon|\byet\b|hosted remote-control (?:product|surface)|hosted[ /](?:powerup|team|account)/iu.test(step))).toEqual([]);
    expect(steps).toEqual(expect.arrayContaining([
      "use your provider's remote-control feature, if it offers one",
      "use your provider's remote-control feature outside chat, if it offers one",
      "use your host's mention picker, if it has one",
      // The /powerup card's step and the /powerup and /team-onboarding continuation steps name the provider's onboarding, not a hosted one of Omega's.
      "use your provider's account onboarding outside this terminal, if it offers one",
      "use your provider's powerup or account onboarding outside chat, if it offers one",
      "use your provider's team onboarding outside chat, if it offers one"
    ]));
  });

  it("the component and readiness receipts give the hosted backends the status not-available, and /schedule runs", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    for (const line of ["/components --json", "/framework --json", "/readiness --json"]) {
      const before = out.text().length;
      await runtime.registry.dispatch(line, runtime.context);
      const json = out.text().slice(before);
      for (const [id, label] of [["cloud-backend-orchestration", "Cloud backend orchestration"], ["hosted-workflow-automation", "Hosted workflow automation"]]) {
        expect(json, `${line} ${id}`).toContain(`"id":"${id}","label":"${label}","status":"not-available"`);
      }
    }
    for (const line of ["/components --verbose", "/readiness"]) await runtime.registry.dispatch(line, runtime.context);
    const text = out.text();
    expect(text).toContain("backend boundaries hidden/manual/not-available");
    expect(text).toContain("backend-required work stays hidden/manual/not-available");
    expect(text).not.toMatch(/coming soon|coming-soon|until implemented/iu);
    const record = text.split("\n").find((row) => row.startsWith("{\"componentRoutes\":"));
    const boundaries = (JSON.parse(record!) as { componentRoutes: { releaseManifest: { localWiringAudit: {
      backendBoundaries: { id: string; status: string; reason: string }[];
    } } } }).componentRoutes.releaseManifest.localWiringAudit.backendBoundaries;
    const byId = new Map(boundaries.map((boundary) => [boundary.id, boundary]));
    expect(byId.get("cloud-backend-orchestration")?.status).toBe("not-available");
    expect(byId.get("hosted-workflow-automation")?.status).toBe("not-available");
    // The hosted-workflow boundary names the local scheduler, which runs here.
    expect(byId.get("hosted-workflow-automation")?.reason).toContain("this release does not include; /schedule runs scheduled prompts locally");
    expect(dispatchBehaviour(runtime, "/schedule")).toBe("runs");
  });

  it("the upgrading page lists the three JSON values that now read not-available, and the chat prints the new values", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const upgrading = readFileSync(path.join(root, "docs/public-docs/help/upgrading.md"), "utf8");
    const rows = [
      "| `omega chat --json`, for a command of another tool that needs a managed backend or an outside integration, such as `/loop`, `/routines` or `/install-github-app` | `commandError.availability.status` | `coming-soon` | `not-available` |",
      "| `/platforms --json` and `/platforms --parity --json`, for a command that needs a managed backend (they are listed only with `--include-compat`) | `backend.status` | `unavailable-coming-soon` | `not-available` |",
      "| `/components --json`, `/framework --json` and `/readiness --json`, for the `cloud-backend-orchestration` and `hosted-workflow-automation` backend boundaries | `status` | `coming-soon` | `not-available` |"
    ];
    for (const row of rows) expect(upgrading).toContain(row);
    expect(upgrading).toContain("### Chat JSON values that read not-available\n");
    expect(upgrading).toContain("| `coming-soon` or `unavailable-coming-soon` in a script that reads `omega chat` JSON | [Chat JSON values that read not-available](#chat-json-values-that-read-not-available) |");
    // The CHANGELOG's Breaking entry for these values links the section.
    const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
    const entry = changelog.split("\n").find((line) => line.startsWith("- `omega chat` answers a command from another tool that needs a hosted backend"));
    expect(entry).toMatch(/\[Upgrading\]\(docs\/public-docs\/help\/upgrading\.md#chat-json-values-that-read-not-available\)$/u);

    // The "after" column is what the chat prints.
    expect(upgrading).toContain("Each output also names what to run here instead: `alternatives` in the chat's answer, `capability.localAlternatives` in `/platforms --json`, `omegaCommand` in `/platforms --parity --json`, and `localFallback` on a backend boundary.");
    for (const token of ["/loop", "/routines", "/install-github-app"]) {
      const json = JSON.parse(renderUnknownSlashCommand(token, [], { json: true })) as { commandError: { availability: { status: string }; alternatives: unknown[] } };
      expect(json.commandError.availability.status, token).toBe("not-available");
      expect(json.commandError.alternatives.length, token).toBeGreaterThan(0);
    }
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    await runtime.registry.dispatch("/platforms --include-compat --json", runtime.context);
    await runtime.registry.dispatch("/platforms --parity --include-compat --json", runtime.context);
    const records = out.text().split("\n").filter((row) => row.startsWith("{")).map((row) => JSON.parse(row) as {
      externalPlatformInventory?: { commands: { requiresHostedBackend: boolean; backend: { status: string }; capability: { localAlternatives: string[] } }[] };
      externalPlatformParity?: { rows: { omegaCommand: string; backend: { requiresHostedBackend: boolean; status: string } }[] };
    });
    const hostedCommands = records.flatMap((record) => record.externalPlatformInventory?.commands.filter((command) => command.requiresHostedBackend) ?? []);
    const hostedRows = records.flatMap((record) => record.externalPlatformParity?.rows.filter((row) => row.backend.requiresHostedBackend) ?? []);
    expect(hostedCommands.length).toBeGreaterThan(0);
    expect(hostedRows.length).toBeGreaterThan(0);
    expect(new Set([...hostedCommands, ...hostedRows].map((entry) => entry.backend.status))).toEqual(new Set(["not-available"]));
    expect(hostedCommands.filter((command) => command.capability.localAlternatives.length === 0)).toEqual([]);
    expect(hostedRows.filter((row) => row.omegaCommand.length === 0)).toEqual([]);
    await runtime.registry.dispatch("/components --json", runtime.context);
    for (const id of ["cloud-backend-orchestration", "hosted-workflow-automation"]) {
      expect(out.text()).toMatch(new RegExp(`"id":"${id}","label":"[^"]+","status":"not-available","defaultSurface":"hidden","commands":\\[\\],"reason":"[^"]+","localFallback":\\["/`, "u"));
    }
  });
});

describe("quick-shell slash commands on a surface without a line-mode spinner", () => {
  // The TUI builds this composition with isTty:true (confirmations are real) but
  // activityIndicatorEnabled:false: its captured stdout is a buffer that becomes the command's
  // rendered output, so `\r`-repainted spinner frames land in the transcript as text. `!cmd` was
  // fixed for exactly this in live-controller.ts; /run /test /lint /git passed isTty straight through.
  for (const invocation of ["/run echo hi", "/test echo hi", "/lint echo hi", "/git status"]) {
    it(`${invocation.split(" ")[0]} writes the command output without spinner frames`, async () => {
      const out = capture();
      const base = fixtureInput({ out });
      const runtime = createChatSlashComposition({
        ...base,
        isTty: true,
        activityIndicatorEnabled: false,
        mentionSandbox: {
          ...base.mentionSandbox,
          run: async () => ({ exitCode: 0, stdout: "command-output", stderr: "", timedOut: false }),
        } as unknown as ChatSlashCompositionInput["mentionSandbox"],
      });
      await runtime.registry.dispatch(invocation, runtime.context);
      const text = out.text();
      expect(text).toContain("command-output");
      expect(text).not.toContain("\r");
      expect(text).not.toMatch(/running .*sandboxed/u);
    });
  }
});

describe("chat slash-command composition", () => {
  it("resolves every advertised backend slash token through the real registry", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const unresolved: string[] = [];
    const native: string[] = [];
    const backend: string[] = [];

    for (const entry of await allSlashCommandEntries()) {
      const action = resolveTuiSlash(entry.name);
      if (action.kind !== "passthrough" || !action.text.startsWith("/")) {
        native.push(entry.name);
        continue;
      }
      const match = runtime.registry.resolve(action.text);
      if (match === undefined) {
        unresolved.push(`${entry.name} -> ${action.text}`);
        continue;
      }
      backend.push(entry.name);
    }

    expect(unresolved).toEqual([]);
    expect(native).toEqual(expect.arrayContaining([":q", "/workflow", "/schedule"]));
    expect(backend).toEqual(expect.arrayContaining(["/status", "/compact", "/task-tree", "/society"]));
  }, 10000);

  it("executes every advertised command-only slash scenario without queuing a model turn", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(fixtureInput({ out }));
    const coverage = buildSlashCommandExecutionCoverage(
      commandPaletteRecords(runtime.registry.palette(), { includeHidden: true })
        .filter((record) => record.source === "builtin")
    );
    const failures: string[] = [];

    expect(coverage).toMatchObject({
      protocol: "omega-chat-slash-command-execution-coverage/v0",
      releaseGate: "REL2-slash-command-execution",
    });
    expect(coverage.commandOnly.commands).toBeGreaterThan(80);
    expect(coverage.commandOnly.scenarios).toBeGreaterThan(coverage.commandOnly.commands);
    expect(coverage.excludedNativeControls).toEqual(expect.arrayContaining(["/stop", "/cancel", "/exit", "/quit", ":q"]));
    expect(coverage.excludedModelBacked).toEqual(expect.arrayContaining(["/task-tree", "/review", "/correct"]));

    for (const scenario of coverage.scenarios) {
      const before = out.text().length;
      runtime.context.pendingTurnInput = undefined;
      let handled = false;
      try {
        handled = await runtime.registry.dispatch(scenario.invocation, runtime.context);
      } catch (error) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: threw ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!handled) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: not handled`);
        continue;
      }
      if (runtime.context.pendingTurnInput !== undefined) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: queued model turn`);
        runtime.context.pendingTurnInput = undefined;
      }
      if (out.text().length === before) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: no output`);
      }
    }

    expect(failures).toEqual([]);
  }, 30000);

  it("covers every advertised model-backed backend slash command with an explicit execution scenario", async () => {
    const out = capture();
    let modelRuns = 0;
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: modelBackedWorkflowReceipt(),
      runtimeOutput: parseablePlanModelOutput(),
      onRuntimeRun: () => { modelRuns += 1; }
    }));
    const coverage = buildSlashCommandExecutionCoverage(
      commandPaletteRecords(runtime.registry.palette(), { includeHidden: true })
        .filter((record) => record.source === "builtin")
    );
    const failures: string[] = [];

    expect(coverage.modelBacked).toMatchObject({
      commands: expect.any(Number),
      scenarios: expect.any(Number),
      receiptValidated: {
        commands: expect.any(Number),
        scenarios: expect.any(Number),
        protocols: expect.arrayContaining([
          "omega-chat-background-lane/v0",
          "omega-chat-delegate/v0",
          "omega-chat-task-tree-operator-drive/v0",
          "omega-chat-task-tree-operator-run/v0",
        ]),
      },
      missing: [],
      nativeOnly: expect.arrayContaining(["/correct"]),
    });
    expect(coverage.modelBacked.commands).toBeGreaterThan(10);
    expect(coverage.modelBacked.scenarios).toBeGreaterThan(18);
    expect(coverage.modelBacked.receiptValidated.commands).toBeGreaterThan(4);
    expect(coverage.modelBacked.receiptValidated.scenarios).toBeGreaterThan(5);
    expect(coverage.modelBackedScenarios.map((scenario) => scenario.command)).toEqual(expect.arrayContaining([
      "/ask",
      "/code",
      "/review",
      "/load",
      "/plan",
      "/task-tree",
      "/delegate",
    ]));
    expect(coverage.modelBackedScenarios
      .filter((scenario) => scenario.command === "/task-tree")
      .map((scenario) => scenario.invocation)
    ).toEqual(expect.arrayContaining([
      "/task-tree run wire parser coverage --route elastic --json",
      "/task-tree drive --route elastic --wait-ms 50 --max-steps 2 --max-launches 1 --json",
    ]));

    for (const scenario of coverage.modelBackedScenarios) {
      const beforeOutput = out.text().length;
      const beforeModelRuns = modelRuns;
      runtime.context.pendingTurnInput = undefined;
      let handled = false;
      try {
        handled = await runtime.registry.dispatch(scenario.invocation, runtime.context);
      } catch (error) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: threw ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!handled) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: not handled`);
        continue;
      }
      assertModelBackedScenario(scenario, {
        beforeModelRuns,
        afterModelRuns: modelRuns,
        beforeOutput,
        afterOutput: out.text().length,
        output: out.text().slice(beforeOutput),
        pendingTurnInput: runtime.context.pendingTurnInput,
      }, failures);
      runtime.context.pendingTurnInput = undefined;
    }

    expect(failures).toEqual([]);
  }, 30000);

  it("rejects generated invalid slash argument scenarios with structured command errors", async () => {
    const out = capture();
    let modelRuns = 0;
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: modelBackedWorkflowReceipt(),
      readClipboard: () => "fixture clipboard handoff",
      onRuntimeRun: () => { modelRuns += 1; }
    }));
    const coverage = buildSlashCommandExecutionCoverage(
      commandPaletteRecords(runtime.registry.palette(), { includeHidden: true })
        .filter((record) => record.source === "builtin")
    );
    const failures: string[] = [];

    expect(coverage.invalidArguments).toMatchObject({
      commands: expect.any(Number),
      scenarios: expect.any(Number),
      missing: [],
      families: expect.arrayContaining([
        "core",
        "inspect",
        "queue",
        "session",
        "diff",
        "process",
        "terminal",
        "capability",
        "context",
        "memory",
        "model",
        "realtime",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "delivery",
        "handoff",
        "operator",
        "safety",
      ]),
    });
    expect(coverage.invalidArguments.commands).toBeGreaterThan(40);
    expect(coverage.invalidArguments.scenarios).toBeGreaterThan(55);

    for (const scenario of coverage.invalidArgumentScenarios) {
      const beforeOutput = out.text().length;
      const beforeModelRuns = modelRuns;
      runtime.context.pendingTurnInput = undefined;
      let handled = false;
      try {
        handled = await runtime.registry.dispatch(scenario.invocation, runtime.context);
      } catch (error) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: threw ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!handled) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: not handled`);
        continue;
      }
      assertInvalidArgumentScenario(scenario, {
        beforeModelRuns,
        afterModelRuns: modelRuns,
        output: out.text().slice(beforeOutput),
        pendingTurnInput: runtime.context.pendingTurnInput,
      }, failures);
      runtime.context.pendingTurnInput = undefined;
    }

    expect(failures).toEqual([]);
  }, 30000);

  it("threads latest workflow cockpit evidence through generated slash receipt scenarios", async () => {
    const out = capture();
    let modelRuns = 0;
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: modelBackedWorkflowReceipt(),
      readClipboard: () => "fixture clipboard handoff",
      onRuntimeRun: () => { modelRuns += 1; }
    }));
    const coverage = buildSlashCommandExecutionCoverage(
      commandPaletteRecords(runtime.registry.palette(), { includeHidden: true })
        .filter((record) => record.source === "builtin")
    );
    const failures: string[] = [];

    expect(coverage.workflowCockpit).toMatchObject({
      commands: expect.any(Number),
      scenarios: expect.any(Number),
      missing: [],
      families: expect.arrayContaining([
        "inspect",
        "terminal",
        "capability",
        "context",
        "memory",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "session",
        "delivery",
        "process",
      ]),
    });
    expect(coverage.workflowCockpit.commands).toBeGreaterThan(20);
    expect(coverage.workflowCockpit.scenarios).toBeGreaterThan(20);

    for (const scenario of coverage.workflowCockpitScenarios) {
      const beforeOutput = out.text().length;
      const beforeModelRuns = modelRuns;
      runtime.context.pendingTurnInput = undefined;
      let handled = false;
      try {
        handled = await runtime.registry.dispatch(scenario.invocation, runtime.context);
      } catch (error) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: threw ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!handled) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: not handled`);
        continue;
      }
      assertWorkflowCockpitScenario(scenario, {
        beforeModelRuns,
        afterModelRuns: modelRuns,
        output: out.text().slice(beforeOutput),
        pendingTurnInput: runtime.context.pendingTurnInput,
      }, failures);
      runtime.context.pendingTurnInput = undefined;
    }

    expect(failures).toEqual([]);
  }, 30000);

  it("pins generated slash JSON receipt schemas for expanded command families", async () => {
    // TUI-B09 (X19): the release families' commands are listed for maintainers only; this pin covers them too.
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    const out = capture();
    let modelRuns = 0;
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: modelBackedWorkflowReceipt(),
      onRuntimeRun: () => { modelRuns += 1; }
    }));
    const coverage = buildSlashCommandExecutionCoverage(
      commandPaletteRecords(runtime.registry.palette(), { includeHidden: true })
        .filter((record) => record.source === "builtin")
    );
    const failures: string[] = [];

    expect(coverage.jsonReceipts).toMatchObject({
      commands: expect.any(Number),
      scenarios: expect.any(Number),
      missing: [],
      families: expect.arrayContaining([
        "core",
        "setup",
        "readiness",
        "release",
        "session",
        "diff",
        "inspect",
        "queue",
        "terminal",
        "capability",
        "context",
        "memory",
        "model",
        "cost",
        "realtime",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "delivery",
        "handoff",
        "operator",
        "safety",
      ]),
    });
    // TUI-B09: fewer listed commands since the retired ones left the catalog; their --json receipts run below.
    expect(coverage.jsonReceipts.commands).toBeGreaterThan(70);
    expect(coverage.jsonReceipts.scenarios).toBeGreaterThan(95);

    for (const retired of Object.keys(CHAT_RETIRED_COMMANDS)) {
      const before = out.text().length;
      expect(await runtime.registry.dispatch(`${retired} --json`, runtime.context), retired).toBe(true);
      // Commands that need an argument answer bare `--json` with their typed JSON argument error, as before.
      const parsed = JSON.parse(out.text().slice(before).trim()) as {
        externalPlatform?: { protocol: string; command: string };
        commandError?: { protocol: string; token: string };
      };
      if (parsed.commandError !== undefined) {
        expect(parsed.commandError, retired).toEqual(expect.objectContaining({ protocol: "omega-chat-command-error/v0", token: retired }));
      } else {
        expect(parsed.externalPlatform, retired).toEqual(expect.objectContaining({ protocol: "omega-chat-external-platform/v0", command: retired }));
      }
    }

    for (const scenario of coverage.jsonReceiptScenarios) {
      const beforeOutput = out.text().length;
      const beforeModelRuns = modelRuns;
      runtime.context.pendingTurnInput = undefined;
      let handled = false;
      try {
        handled = await runtime.registry.dispatch(scenario.invocation, runtime.context);
      } catch (error) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: threw ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!handled) {
        failures.push(`${scenario.command} -> ${scenario.invocation}: not handled`);
        continue;
      }
      assertJsonReceiptScenario(scenario, {
        beforeModelRuns,
        afterModelRuns: modelRuns,
        output: out.text().slice(beforeOutput),
        pendingTurnInput: runtime.context.pendingTurnInput,
      }, failures);
      runtime.context.pendingTurnInput = undefined;
    }

    expect(failures).toEqual([]);
  }, 30000);

  it("registers composed built-ins without entering the chat loop", async () => {
    const out = capture();
    let modelRuns = 0;
  const workflowReceipt: ChatWorkflowTurnReceipt = {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "frontier work",
      signalCount: 2,
      signals: ["tools", "society"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        laneMix: {
          nodeCount: 3,
          lanes: ["coder", "direct", "society"],
          researcherLaneCount: 0,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 1,
          fullOrganismLaneMix: false,
        },
      },
    },
  };
  const runtime = createChatSlashComposition(fixtureInput({
    out,
    lastWorkflowReceipt: workflowReceipt,
    onRuntimeRun: () => { modelRuns += 1; }
  }));

	    const palette = runtime.registry.palette();
	    expect(palette.find((entry) => entry.name === "/home")?.aliases).toEqual(["/dashboard", "/menu"]);
	    expect(palette.find((entry) => entry.name === "/activity")?.aliases).toEqual(["/loading", "/working"]);
	    expect(palette.find((entry) => entry.name === "/actions")?.aliases).toEqual(["/shortcuts", "/after-turn"]);
	    expect(palette.find((entry) => entry.name === "/help")?.aliases).toEqual(["/commands", "/?"]);
    expect(palette.find((entry) => entry.name === "/model")?.acceptsArgs).toBe(true);
    expect(palette.find((entry) => entry.name === "/route")?.aliases).toEqual(["/routing", "/workflow-mode", "/society-mode"]);
    expect(palette.find((entry) => entry.name === "/clear")?.aliases).toEqual(["/cls"]);
    expect(palette.find((entry) => entry.name === "/usage")?.aliases).toEqual(["/stats"]);
    expect(palette.find((entry) => entry.name === "/permissions")?.aliases).toEqual(["/allowed-tools"]);
    expect(palette.find((entry) => entry.name === "/background")?.aliases).toEqual(["/bg"]);
    expect(palette.find((entry) => entry.name === "/tasks")?.aliases).toEqual(["/bashes"]);
    expect(palette.find((entry) => entry.name === "/cancel-task")?.aliases).toEqual(["/stop-task"]);
    expect(palette.find((entry) => entry.name === "/model")?.aliases).toEqual(["/backend"]);
    expect(palette.find((entry) => entry.name === "/memory")?.aliases).toEqual(["/memories", "/learned", "/audit", "/rollback", "/remember", "/recall", "/forget"]);
	    expect(palette.find((entry) => entry.name === "/feedback")?.aliases).toEqual([]); // /share is its own command
	    expect(palette.find((entry) => entry.name === "/rewind")?.aliases).toEqual(["/checkpoint"]);
		    expect(palette.find((entry) => entry.name === "/retry")?.aliases).toEqual(["/again", "/rerun", "/regenerate"]);
	    expect(palette.find((entry) => entry.name === "/last")?.aliases).toEqual(["/last-reply", "/response", "/answer"]);
	    expect(palette.find((entry) => entry.name === "/verbose")?.aliases).toEqual(["/details"]);
	    expect(palette.find((entry) => entry.name === "/resume")?.aliases).toEqual(["/continue"]);
	    expect(palette.find((entry) => entry.name === "/handoff")?.aliases).toEqual(["/handover"]);
	    expect(palette.find((entry) => entry.name === "/recap")?.aliases).toEqual(["/summary"]);
	    expect(palette.find((entry) => entry.name === "/history")?.aliases).toEqual(["/transcript", "/search", "/find"]);
	    expect(palette.find((entry) => entry.name === "/title")?.aliases).toEqual(["/rename"]);
	    expect(palette.find((entry) => entry.name === "/side")?.aliases ?? []).not.toContain("/btw");
	    expect(palette.find((entry) => entry.name === "/btw")).toMatchObject({ name: "/btw", acceptsArgs: true });
	    expect(palette.find((entry) => entry.name === "/new")?.aliases).toEqual(["/reset"]);
	    expect(palette.find((entry) => entry.name === "/bug")?.aliases).toEqual(["/report-bug"]);
	    expect(palette.find((entry) => entry.name === "/export")?.acceptsArgs).toBe(true);
	    expect(palette.find((entry) => entry.name === "/history")?.acceptsArgs).toBe(true);
	    expect(palette.find((entry) => entry.name === "/cost")).toBeDefined();
    expect(palette.find((entry) => entry.name === "/capabilities")?.aliases).toEqual(["/capability"]);
    expect(palette.find((entry) => entry.name === "/platforms")?.aliases).toEqual(["/compat", "/parity"]);
    expect(palette.find((entry) => entry.name === "/connect")?.aliases).toEqual(["/connections", "/messaging"]);
    expect(palette.find((entry) => entry.name === "/channels")?.aliases).toEqual(["/channel", "/messaging-status", "/remotes"]);
    expect(palette.find((entry) => entry.name === "/notifications")?.aliases).toEqual(["/notify-status", "/presence"]);
    expect(palette.find((entry) => entry.name === "/desktop")).toBeUndefined();
    expect(palette.find((entry) => entry.name === "/teleport")).toBeUndefined();
    expect(palette.find((entry) => entry.name === "/remote-control")).toBeUndefined();
    expect(palette.find((entry) => entry.name === "/mobile")).toBeUndefined();
    // TUI-B09 (X19): retired commands stay routable but leave the registry palette and Tab completion.
    expect(palette.find((entry) => entry.name === "/usage-credits")).toBeUndefined();
    expect(palette.find((entry) => entry.name === "/sandbox-add-read-dir")?.aliases).toEqual(["/add-dir"]);
    expect(palette.find((entry) => entry.name === "/sandbox-add-read-dir")?.acceptsArgs).toBe(true);
    expect(palette.find((entry) => entry.name === "/cd")).toBeDefined(); // /cd moves the chat (cd-surface.ts)
    expect(palette.find((entry) => entry.name === "/plugin")).toBeUndefined();
    expect(runtime.registry.resolve("/cd ..")?.command.name).toBe("/cd");
    // OMEGA-QA-012 — `/schedule` used to sit here with the hosted-posture names because line mode
    // had nothing to run. It is now composed: the TUI resolves the token to its real local
    // scheduler before this registry is reached, and line mode answers honestly about where the
    // scheduler lives (schedule-surface.ts). `/help schedule` searches THIS palette, so leaving it
    // out is what made a working feature undiscoverable. `/loop` and `/mobile` stay out — they have
    // no local implementation in either mode.
    expect(palette.find((entry) => entry.name === "/schedule")?.aliases).toEqual(["/schedules"]);
    expect(palette.find((entry) => entry.name === "/loop")).toBeUndefined();
	    expect(runtime.completionNames).toEqual(expect.arrayContaining([
	      "/home",
	      "/dashboard",
	      "/menu",
	      "/activity",
	      "/loading",
	      "/working",
	      "/actions",
	      "/shortcuts",
	      "/after-turn",
	      "/help",
      "/commands",
      "/model",
      "/models",
      "/backend",
      "/status",
	      "/why",
	      "/history",
	      "/transcript",
	      "/search",
	      "/find",
	      "/export",
      "/handover",
      "/rename",
      "/capability",
      "/mention",
      "/simplify",
      "/verify",
      "/connect",
      "/connections",
      "/channels",
      "/channel",
      "/messaging-status",
      "/remotes",
      "/notifications",
      "/notify-status",
      "/presence",
      "/add-dir",
      "/sandbox",
      "/recap",
      "/summary",
      "/cls",
      "/stats",
      "/allowed-tools",
      "/bg",
      "/bashes",
      "/memories",
      "/remember",
      "/recall",
      "/forget",
      "/share",
	      "/checkpoint",
	      "/retry",
	      "/again",
	      "/rerun",
	      "/regenerate",
      "/last",
      "/last-reply",
      "/response",
	      "/answer",
	      "/verbose",
	      "/details",
		      "/continue",
      "/side",
      "/btw",
      "/new",
      "/reset",
      "/cost",
      "/bug",
	      "/report-bug"
	    ]));
    for (const retired of ["/unarchive", "/setup-bedrock", "/setup-vertex", "/extra-usage", "/reload-plugins", "/reload-skills", "/claude-api", "/experimental", "/enable", "/disable", "/profile", "/image", "/fewer-permission-prompts", "/yolo", "/heapdump", "/powerup", "/passes", "/stickers", "/chrome", "/plugin", "/tui", "/color", "/focus", "/scroll-speed"]) {
      expect(runtime.completionNames, `${retired} completes`).not.toContain(retired);
    }
    // TUI-B09 (X19): a maintainer command, and each alias of one, completes only for OMEGA_MAINTAINER=1; typed, it runs.
    for (const maintainer of ["/platforms", "/compat", "/parity", "/todos", "/release-notes", "/release", "/readiness", "/framework"]) {
      expect(runtime.completionNames, `${maintainer} completes`).not.toContain(maintainer);
      expect(runtime.registry.resolve(maintainer), `${maintainer} still runs`).toBeDefined();
    }
    for (const token of [
      "/desktop",
      "/app",
      "/teleport",
      "/tp",
      "/remote-control",
      "/rc",
      "/mobile",
      "/ios",
      "/android",
      "/remote"
    ]) {
      expect(runtime.completionNames).not.toContain(token);
    }
    expect(runtime.registry.resolve("/model fixture-next")?.command.name).toBe("/model");
    expect(runtime.registry.resolve("/backend --json")?.command.name).toBe("/model");
    expect(runtime.registry.resolve("/remember I prefer concise answers")?.command.name).toBe("/memory");
    expect(runtime.registry.resolve("/recall --json")?.command.name).toBe("/memory");
    expect(runtime.registry.resolve("/forget my name")?.command.name).toBe("/memory");
    expect(runtime.registry.resolve("/loading --json")?.command.name).toBe("/activity");
    expect(runtime.registry.resolve("/working --json")?.command.name).toBe("/activity");
    expect(runtime.registry.resolve("/shortcuts --json")?.command.name).toBe("/actions");
    expect(runtime.registry.resolve("/after-turn --json")?.command.name).toBe("/actions");
    expect(runtime.registry.resolve("/stats --json")?.command.name).toBe("/usage");
    expect(runtime.registry.resolve("/allowed-tools --json")?.command.name).toBe("/permissions");
    expect(runtime.registry.resolve("/bg researcher inspect docs")?.command.name).toBe("/background");
    expect(runtime.registry.resolve("/bashes --json")?.command.name).toBe("/tasks");
    expect(runtime.registry.resolve("/memories --json")?.command.name).toBe("/memory");
    expect(runtime.registry.resolve("/feedback looks useful --json")?.command.name).toBe("/feedback");
    expect(runtime.registry.resolve("/share list --json")?.command.name).toBe("/share");
	    expect(runtime.registry.resolve("/checkpoint 1 --json")?.command.name).toBe("/rewind");
	    expect(runtime.registry.resolve("/again --json")?.command.name).toBe("/retry");
	    expect(runtime.registry.resolve("/regenerate --json")?.command.name).toBe("/retry");
	    expect(runtime.registry.resolve("/response --json")?.command.name).toBe("/last");
	    expect(runtime.registry.resolve("/answer --json")?.command.name).toBe("/last");
	    expect(runtime.registry.resolve("/details on --json")?.command.name).toBe("/verbose");
	    expect(runtime.registry.resolve("/continue prior-session --json")?.command.name).toBe("/resume");
	    expect(runtime.registry.resolve("/handover --json")?.command.name).toBe("/handoff");
	    expect(runtime.registry.resolve("/search hello --json")?.command.name).toBe("/history");
	    expect(runtime.registry.resolve("/rename Roadmap --json")?.command.name).toBe("/title");
	    expect(runtime.registry.resolve("/btw what changed --json")?.command.name).toBe("/btw");
	    expect(runtime.registry.resolve("/side preserve safety context --json")?.command.name).toBe("/side");
	    expect(runtime.registry.resolve("/reset --json")?.command.name).toBe("/new");
	    expect(runtime.registry.resolve("/cost --json")?.command.name).toBe("/cost");
	    expect(runtime.registry.resolve("/bug external alias drift --json")?.command.name).toBe("/bug");
    expect(runtime.registry.resolve("/export .omega/transcript.md --json")?.command.name).toBe("/export");
    expect(runtime.registry.resolve("/capability --json")?.command.name).toBe("/capabilities");
    expect(runtime.registry.resolve("/compat --json")?.command.name).toBe("/platforms");
    expect(runtime.registry.resolve("/parity --status workflow-equivalent-available --json")?.command.name).toBe("/platforms");
    expect(runtime.registry.resolve("/app --json")?.command.name).toBe("/desktop");
    expect(runtime.registry.resolve("/tp --json")?.command.name).toBe("/teleport");
    expect(runtime.registry.resolve("/rc --json")?.command.name).toBe("/remote-control");
    expect(runtime.registry.resolve("/android --json")?.command.name).toBe("/mobile");
    expect(runtime.registry.resolve("/remote ws://localhost:8787 --json")?.command.name).toBe("/remote");
    expect(runtime.registry.resolve("/unarchive prior-session --json")?.command.name).toBe("/unarchive");
    expect(runtime.registry.resolve("/extra-usage --json")?.command.name).toBe("/usage-credits");
    expect(runtime.registry.resolve("/routines 5m check release --json")).toBeUndefined();
    expect(runtime.registry.resolve("/setup-bedrock --json")?.command.name).toBe("/setup-bedrock");
    expect(runtime.registry.resolve("/reload-plugins --force --json")?.command.name).toBe("/reload-plugins");
    expect(runtime.registry.resolve("/add-dir ../shared --json")?.command.name).toBe("/sandbox-add-read-dir");
    expect(runtime.registry.resolve("/cd ../next-workspace --json")?.command.name).toBe("/cd");
    expect(runtime.registry.resolve("/chrome --json")?.command.name).toBe("/chrome");
    expect(runtime.registry.resolve("/plugin install local-tools --json")?.command.name).toBe("/plugin");
    expect(runtime.registry.resolve("/tui fullscreen --json")?.command.name).toBe("/tui");
    expect(runtime.registry.resolve("/sandbox status --json")?.command.name).toBe("/sandbox");
    expect(runtime.registry.resolve("/color cyan --json")?.command.name).toBe("/color");
    expect(runtime.registry.resolve("/focus --json")?.command.name).toBe("/focus");
    expect(runtime.registry.resolve("/scroll-speed --json")?.command.name).toBe("/scroll-speed");
    expect(runtime.registry.resolve("/advisor fixture-advisor --json")).toBeUndefined();
    expect(runtime.registry.resolve("/recap --json")?.command.name).toBe("/recap");
    expect(runtime.registry.resolve("/summary --json")?.command.name).toBe("/recap");
    expect(runtime.registry.resolve("/release-notes --json")?.command.name).toBe("/release-notes");
    expect(runtime.registry.resolve("/claude-api --json")?.command.name).toBe("/claude-api");
    expect(runtime.registry.resolve("/experimental summaries --json")?.command.name).toBe("/experimental");
    expect(runtime.registry.resolve("/enable cloud-tasks --json")?.command.name).toBe("/enable");
    expect(runtime.registry.resolve("/disable cloud-tasks --json")?.command.name).toBe("/disable");
    expect(runtime.registry.resolve("/profile release --json")?.command.name).toBe("/profile");
    expect(runtime.registry.resolve("/mention src/index.ts --json")?.command.name).toBe("/mention");
    expect(runtime.registry.resolve("/image screenshot.png --json")?.command.name).toBe("/image");
    expect(runtime.registry.resolve("/fewer-permission-prompts --json")?.command.name).toBe("/fewer-permission-prompts");
    expect(runtime.registry.resolve("/yolo --json")?.command.name).toBe("/yolo");
    expect(runtime.registry.resolve("/heapdump --json")?.command.name).toBe("/heapdump");
    expect(runtime.registry.resolve("/powerup --json")?.command.name).toBe("/powerup");
    expect(runtime.registry.resolve("/todos --json")?.command.name).toBe("/todos");
    expect(runtime.registry.resolve("/workflows --json")?.command.name).toBe("/workflows");
    expect(runtime.registry.resolve("/simplify src/chat --json")?.command.name).toBe("/simplify");
    expect(runtime.registry.resolve("/verify release --json")?.command.name).toBe("/verify");
    expect(runtime.registry.resolve("/messaging slack --json")?.command.name).toBe("/connect");
    expect(runtime.registry.resolve("/connections notifications --json")?.command.name).toBe("/connect");
    expect(runtime.registry.resolve("/channel --json")?.command.name).toBe("/channels");
    expect(runtime.registry.resolve("/messaging-status --json")?.command.name).toBe("/channels");
    expect(runtime.registry.resolve("/remotes --json")?.command.name).toBe("/channels");
    expect(runtime.registry.resolve("/notify-status --json")?.command.name).toBe("/notifications");
    expect(runtime.registry.resolve("/presence --json")?.command.name).toBe("/notifications");
    expect(runtime.registry.resolve("/passes --json")?.command.name).toBe("/passes");
    expect(runtime.registry.resolve("/stickers --json")?.command.name).toBe("/stickers");
	    expect(runtime.registry.resolve("/cloud fix ci --json")?.command.name).toBe("/offload");
	    expect(runtime.registry.resolve("/web-setup --json")).toBeUndefined();
	    expect(runtime.registry.resolve("/remote-env --json")).toBeUndefined();
	    expect(runtime.registry.resolve("/install-github-app --json")).toBeUndefined();
	    expect(runtime.registry.resolve("/messaging-setup --json")).toBeUndefined();
	    expect(runtime.registry.resolve("/install-slack-app --json")).toBeUndefined();
	    expect(runtime.registry.resolve("/ultraplan release plan --json")).toBeUndefined();
    expect(runtime.registry.resolve("/ultrareview 123 --json")).toBeUndefined();

    await expect(runtime.registry.dispatch("/status --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/framework --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/components --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/capabilities --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/tools --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/mcp --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/autonomy --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/loading --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/stats --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/parity --status workflow-equivalent-available --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/verify m1 release --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/connect messaging --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/messaging-status --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/presence --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/search hello --json", runtime.context)).resolves.toBe(true);
		    await expect(runtime.registry.dispatch("/again --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/response --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/details on --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/side preserve safety context --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/cost --json", runtime.context)).resolves.toBe(true);
	    await expect(runtime.registry.dispatch("/bug external alias drift --json", runtime.context)).resolves.toBe(true);
	    expect(runtime.registry.resolve("/proactive 5m inspect CI --json")).toBeUndefined();
    const status = jsonLine(out.text(), "status") as {
      status: {
        sessionId: string;
        model: string;
        provider: string;
        turns: number;
        cockpit: { workflow: { summary: string; last: { available: boolean } } };
      };
    };
    expect(status.status).toMatchObject({
      sessionId: "session-fixture",
      model: "fixture-model",
      provider: "fixture-provider",
      turns: 1,
      cockpit: {
        workflow: {
          summary: "organism: lanes partial; control plane no; society evidence no",
          last: { available: true },
        },
      },
    });
    const framework = jsonLine(out.text(), "framework") as {
      framework: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(framework.framework.workflow).toMatchObject({
      summary: "organism: lanes partial; control plane no; society evidence no",
      last: { available: true },
    });
    const componentRoutes = jsonLine(out.text(), "componentRoutes") as {
      componentRoutes: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(componentRoutes.componentRoutes.workflow).toMatchObject({
      summary: "organism: lanes partial; control plane no; society evidence no",
      last: { available: true },
    });
    const capabilities = jsonLine(out.text(), "capabilities") as {
      capabilities: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(capabilities.capabilities.workflow).toMatchObject({
      summary: "organism: lanes partial; control plane no; society evidence no",
      last: { available: true },
    });
    const tools = jsonLine(out.text(), "protocol") as {
      protocol: string;
      workflow: { summary: string; last: { available: boolean } };
    };
    expect(tools).toMatchObject({
      protocol: "omega-chat-tools/v0",
      workflow: {
        summary: "organism: lanes partial; control plane no; society evidence no",
        last: { available: true },
      },
    });
    const mcp = jsonLine(out.text(), "mcp") as {
      mcp: { workflow: { summary: string; last: { available: boolean } } };
    };
    expect(mcp.mcp.workflow).toMatchObject({
      summary: "organism: lanes partial; control plane no; society evidence no",
      last: { available: true },
    });
    const autonomy = jsonLine(out.text(), "autonomy") as {
      autonomy: { workflow: { summary: string; last: { available: boolean } } };
    };
    expect(autonomy.autonomy.workflow).toMatchObject({
      summary: "organism: lanes partial; control plane no; society evidence no",
      last: { available: true },
    });
    const activity = jsonLine(out.text(), "activity") as {
      activity: {
        protocol: string;
        invokedAs: string;
        terminal: { isTty: boolean; usingReadline: boolean; rich: boolean };
        activeTurnInput: { stopCommands: string[]; commandOnlySlashDrainsAfterTurn: boolean };
        safety: { modelTurn: boolean; runsShell: boolean; writes: boolean };
      };
    };
    expect(activity.activity).toMatchObject({
      protocol: "omega-chat-activity/v0",
      invokedAs: "/loading",
      terminal: { isTty: false, usingReadline: false, rich: false },
      activeTurnInput: {
        stopCommands: ["/stop", "/cancel"],
        commandOnlySlashDrainsAfterTurn: true
      },
      safety: { modelTurn: false, runsShell: false, writes: false }
    });
    const usage = jsonLine(out.text(), "usage") as { usage: { turns: number; inputTokens: number; outputTokens: number } };
    expect(usage.usage).toMatchObject({
      turns: 3,
      inputTokens: 12,
      outputTokens: 8
    });
    const inventory = jsonLine(out.text(), "externalPlatformInventory") as {
      externalPlatformInventory: { filters: { capabilityStatus: string }; commands: Array<{ command: string }> };
    };
    expect(inventory.externalPlatformInventory.filters).toEqual({ capabilityStatus: "workflow-equivalent-available" });
    expect(inventory.externalPlatformInventory.commands).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/loop" })
    ]));
    expect(runtime.completionNames).not.toContain("/messaging");
    const verify = jsonLine(out.text(), "verify") as {
      verify: { protocol: string; target: { inferredKind: string }; safety: { modelTurn: boolean; runsShell: boolean } };
    };
    expect(verify.verify).toMatchObject({
      protocol: "omega-chat-verification-plan/v0",
      target: { inferredKind: "m1-release" },
      safety: { modelTurn: false, runsShell: false }
    });
    const connect = jsonLine(out.text(), "connect") as {
      connect: {
        protocol: string;
        target: { inferredKind: string };
        messagingHandoff: { protocol: string; path: string[]; liveDelivery: string; safety: { modelTurn: boolean; liveNetwork: boolean; opensBrowser: boolean } };
        safety: { modelTurn: boolean; runsShell: boolean; opensBrowser: boolean };
      };
    };
    expect(connect.connect).toMatchObject({
      protocol: "omega-chat-connection-guide/v0",
      target: { inferredKind: "messaging" },
      messagingHandoff: {
        protocol: "omega-chat-messaging-handoff-path/v0",
        path: CHAT_MANUAL_HANDOFF_COMMANDS,
        liveDelivery: "external-setup-required",
        safety: { modelTurn: false, liveNetwork: false, opensBrowser: false }
      },
      safety: { modelTurn: false, runsShell: false, opensBrowser: false }
    });
    const channels = jsonLine(out.text(), "channels") as {
      channels: {
        protocol: string;
        invokedAs: string;
        summary: {
          available: number;
          setupRequired: number;
          connectionStates: { connected: number; disconnected: number; nextAction: number };
        };
        safety: { modelTurn: boolean; liveNetwork: boolean };
      };
    };
    expect(channels.channels).toMatchObject({
      protocol: "omega-chat-channels-status/v0",
      invokedAs: "/messaging-status",
      summary: {
        available: 3,
        setupRequired: 1,
        connectionStates: { connected: 2, disconnected: 1, nextAction: 1 }
      },
      safety: { modelTurn: false, liveNetwork: false }
    });
	    const notifications = jsonLine(out.text(), "notifications") as {
	      notifications: { protocol: string; invokedAs: string; summary: { available: number; setupRequired: number; backgroundTasks: { total: number } }; safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean } };
	    };
    expect(notifications.notifications).toMatchObject({
      protocol: "omega-chat-notifications-status/v0",
      invokedAs: "/presence",
      summary: {
        available: 5,
        setupRequired: 0,
        backgroundTasks: { total: 0 }
      },
	      safety: { modelTurn: false, liveNetwork: false, writes: false }
	    });
	    const history = jsonLine(out.text(), "history") as {
	      history: { protocol: string; command: string; invokedAs: string; mode: string; query: string; safety: { modelTurn: boolean; runsShell: boolean; writes: boolean } };
	    };
	    expect(history.history).toMatchObject({
	      protocol: "omega-chat-history/v0",
	      command: "/history",
	      invokedAs: "/search",
	      mode: "search",
	      query: "hello",
	      safety: { modelTurn: false, runsShell: false, writes: false }
	    });
	    const retry = jsonLine(out.text(), "retry") as {
	      retry: { protocol: string; command: string; invokedAs: string; status: string; execution: { modelTurn: boolean; pendingTurnQueued: boolean } };
	    };
	    expect(retry.retry).toMatchObject({
	      protocol: "omega-chat-retry/v0",
	      command: "/retry",
	      invokedAs: "/again",
	      status: "preview",
	      execution: { modelTurn: false, pendingTurnQueued: false }
	    });
    const lastResponse = jsonLine(out.text(), "lastResponse") as {
      lastResponse: { protocol: string; command: string; invokedAs: string; assistant: { content: string }; execution: { modelTurn: boolean } };
    };
	    expect(lastResponse.lastResponse).toMatchObject({
      protocol: "omega-chat-last-response/v0",
      command: "/last",
      invokedAs: "/response",
      assistant: { content: "hi" },
	      execution: { modelTurn: false }
	    });
	    const verbose = jsonLine(out.text(), "verbose") as {
	      verbose: { rawMode: boolean; verboseMode: boolean; fastMode: boolean };
	    };
	    expect(verbose.verbose).toMatchObject({
	      rawMode: false,
	      verboseMode: true,
	      fastMode: false
	    });
	    const side = jsonLine(out.text(), "side") as {
	      side: { ok: boolean; notes: string[] };
	    };
	    expect(side.side).toMatchObject({
	      ok: true,
	      notes: ["preserve safety context"]
	    });
	    const cost = jsonLine(out.text(), "cost") as {
	      cost: { protocol: string; inputTokens: number; outputTokens: number; modelTurn: boolean };
	    };
	    expect(cost.cost).toMatchObject({
	      protocol: "omega-chat-cost/v0",
	      inputTokens: 12,
	      outputTokens: 8,
	      modelTurn: false
	    });
	    const bug = jsonLine(out.text(), "bug") as {
	      bug: { protocol: string; status: string; report: { summary: string }; boundary: { modelTurn: boolean; sentExternally: boolean } };
	    };
	    expect(bug.bug).toMatchObject({
	      protocol: "omega-chat-bug/v0",
	      status: "recorded",
	      report: { summary: "external alias drift" },
	      boundary: { modelTurn: false, sentExternally: false }
	    });
    expect(modelRuns).toBe(0);
  });

  it("routes workflow override commands without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await runtime.registry.dispatch("/route organism", runtime.context);
    await runtime.registry.dispatch("/route last --json", runtime.context);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    expect(out.text()).toContain("route set: organism - full Omega task tree; its society steps run as an elastic team");
    const receipt = jsonLine(out.text(), "workflowRouteReceipt") as {
      workflowRouteReceipt: { available: boolean; execution: { modelTurn: boolean; pendingTurnQueued: boolean } };
    };
    expect(receipt.workflowRouteReceipt).toMatchObject({
      available: false,
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
      },
    });
  });

  it("QA #11 — /mode works in line mode: reports the current mode and really switches it", async () => {
    const out = capture();
    let modelRuns = 0;
    const input = fixtureInput({ out, onRuntimeRun: () => { modelRuns += 1; } });
    const runtime = createChatSlashComposition(input);

    // Bare /mode shows the current posture in plain words.
    expect(await runtime.registry.dispatch("/mode", runtime.context)).toBe(true);
    expect(out.text()).toContain("mode: default (ask)");
    expect(out.text()).toContain("/mode default|auto-edit|plan|full-access");

    // Setting a mode mutates the SAME operator state the approval gate reads — a real switch, not a stub.
    expect(await runtime.registry.dispatch("/mode plan", runtime.context)).toBe(true);
    expect(input.operatorState.permissionMode).toBe("plan");
    expect(out.text()).toContain("mode → plan (read-only)");

    // Aliases normalize like the TUI ("edits" → auto-edit); --json emits a typed receipt.
    expect(await runtime.registry.dispatch("/mode edits", runtime.context)).toBe(true);
    expect(input.operatorState.permissionMode).toBe("auto-edit");
    expect(await runtime.registry.dispatch("/mode --json", runtime.context)).toBe(true);
    const receipt = jsonLine(out.text(), "mode") as {
      mode: { protocol: string; mode: string; changed: boolean; valid: string[] };
    };
    expect(receipt.mode).toMatchObject({
      protocol: "omega-chat-permission-mode/v0",
      mode: "auto-edit",
      changed: false,
      valid: ["default", "auto-edit", "plan", "full-access"],
    });

    // An unknown mode never changes state and says what to do next.
    expect(await runtime.registry.dispatch("/mode bogus", runtime.context)).toBe(true);
    expect(input.operatorState.permissionMode).toBe("auto-edit");
    expect(out.text()).toContain('Mode not changed: "bogus" is not a mode.');

    // Command-only: nothing here queues a model turn.
    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
  });

  it("/mode and /permission-mode refuse the hidden full-access aliases (yolo, bypass, all) in line mode too", async () => {
    // fx1 bug 3 follow-up: the TUI refused them, but the backend /mode still mapped each to FULL ACCESS
    // through normalizePermissionMode. Every surface now shares one refusal rule; only the loud, named
    // "/mode full-access" grants it.
    const out = capture();
    const input = fixtureInput({ out });
    const runtime = createChatSlashComposition(input);
    for (const line of ["/mode yolo", "/permission-mode bypass", "/mode ALL", "/permission-mode --json yolo"]) {
      expect(await runtime.registry.dispatch(line, runtime.context), line).toBe(true);
      expect(input.operatorState.permissionMode, line).toBe("default");
    }
    expect(out.text()).toContain('Mode not changed: "yolo" is not a mode name. /yolo does not turn off approvals.');
    expect(out.text()).toContain("type /mode full-access");
    const receipt = jsonLine(out.text(), "mode") as { mode: { ok: boolean; reason: string; requested: string } };
    expect(receipt.mode).toMatchObject({ ok: false, reason: "hidden-full-access-alias", requested: "yolo" });

    expect(await runtime.registry.dispatch("/mode full-access", runtime.context)).toBe(true);
    expect(input.operatorState.permissionMode).toBe("full-access");
  });

  it("threads latest workflow receipt into composed route controls without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "route control work",
        signalCount: 3,
        signals: ["route", "society", "workflow evidence"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-route-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /route --json before claiming route control readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await runtime.registry.dispatch("/route society --json", runtime.context);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const route = jsonLine(out.text(), "workflowRoute") as {
      workflowRoute: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean; affectsFutureTurns: boolean };
      };
    };
    expect(route.workflowRoute.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /route --json before claiming route control readiness.",
      blocker: "needs setup: next action Inspect /route --json before claiming route control readiness.",
      last: { available: true },
    });
    expect(route.workflowRoute.execution).toMatchObject({
      modelTurn: false,
      pendingTurnQueued: false,
      affectsFutureTurns: true,
    });
  });

  it("threads latest workflow receipt into composed local evidence commands without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "local evidence and verification work",
        signalCount: 3,
        signals: ["project memory", "verification", "bug report"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-local-evidence",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /init --json, /verify --json, and /bug --json before claiming local evidence readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/init --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/verify setup --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/bug setup froze --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const init = jsonLine(out.text(), "init") as {
      projectInit: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    const verify = jsonLine(out.text(), "verify") as {
      verify: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    const bug = jsonLine(out.text(), "bug") as {
      bug: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    for (const workflow of [init.projectInit.workflow, verify.verify.workflow, bug.bug.workflow]) {
      expect(workflow).toMatchObject({
        summary: "needs setup: next action Inspect /init --json, /verify --json, and /bug --json before claiming local evidence readiness.",
        blocker: "needs setup: next action Inspect /init --json, /verify --json, and /bug --json before claiming local evidence readiness.",
        last: { available: true },
      });
    }
  });

  it("threads latest workflow receipt into composed setup receipts without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "setup and onboarding work",
        signalCount: 3,
        signals: ["setup", "provider", "full organism"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-setup-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /setup --json before claiming setup onboarding readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/setup --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const setup = jsonLine(out.text(), "setup") as {
      setup: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { modelTurn: boolean };
      };
    };
    expect(setup.setup.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /setup --json before claiming setup onboarding readiness.",
      blocker: "needs setup: next action Inspect /setup --json before claiming setup onboarding readiness.",
      last: { available: true },
    });
    expect(setup.setup.safety.modelTurn).toBe(false);
  });

  it("threads latest workflow receipt into composed project instructions without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "project instruction loading work",
        signalCount: 3,
        signals: ["instructions", "onboarding", "full organism"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-instructions-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /instructions --json before claiming project instruction readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/instructions --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const instructions = jsonLine(out.text(), "projectInstructions") as {
      projectInstructions: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(instructions.projectInstructions.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /instructions --json before claiming project instruction readiness.",
      blocker: "needs setup: next action Inspect /instructions --json before claiming project instruction readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed PR comment guidance without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "review comment inspection work",
        signalCount: 3,
        signals: ["review", "github", "workflow evidence"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-pr-comments-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /pr-comments --json before claiming PR-comment workflow readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/pr-comments 123 --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const prComments = jsonLine(out.text(), "prComments") as {
      prComments: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { modelTurn: boolean; runsShell: boolean; fetchesNetwork: boolean };
      };
    };
    expect(prComments.prComments.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /pr-comments --json before claiming PR-comment workflow readiness.",
      blocker: "needs setup: next action Inspect /pr-comments --json before claiming PR-comment workflow readiness.",
      last: { available: true },
    });
    expect(prComments.prComments.safety).toMatchObject({
      modelTurn: false,
      runsShell: false,
      fetchesNetwork: false,
    });
  });

  it("threads latest workflow receipt into composed platform parity guidance without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "external platform parity work",
        signalCount: 3,
        signals: ["hermes parity", "external platform", "workflow evidence"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-platforms-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /platforms --json before claiming platform parity readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/platforms --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const inventory = jsonLine(out.text(), "externalPlatformInventory") as {
      externalPlatformInventory: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { noModelTurn: boolean; noShell: boolean; noNetwork: boolean; noWrites: boolean };
      };
    };
    expect(inventory.externalPlatformInventory.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /platforms --json before claiming platform parity readiness.",
      blocker: "needs setup: next action Inspect /platforms --json before claiming platform parity readiness.",
      last: { available: true },
    });
    expect(inventory.externalPlatformInventory.safety).toMatchObject({
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true,
    });
  });

  it("threads latest workflow receipt into composed dogfood guidance without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "release dogfood work",
        signalCount: 3,
        signals: ["release", "dogfood", "workflow evidence"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-dogfood-composed",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /dogfood --json before claiming release dogfood readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/dogfood --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const dogfood = jsonLine(out.text(), "dogfood") as {
      dogfood: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { receiptOnly: boolean; runsShell: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(dogfood.dogfood.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.",
      blocker: "needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.",
      last: { available: true },
    });
    expect(dogfood.dogfood.safety).toMatchObject({
      receiptOnly: true,
      runsShell: false,
      liveNetwork: false,
      modelTurn: false,
    });
  });

  it("threads latest workflow receipt into composed /realtime status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "realtime continuity work",
        signalCount: 3,
        signals: ["realtime", "session continuity", "notification receipt"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-realtime",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /realtime --json before claiming realtime continuity integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/realtime --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const realtime = jsonLine(out.text(), "realtime") as {
      realtime: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(realtime.realtime.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /realtime --json before claiming realtime continuity integration.",
      blocker: "needs setup: next action Inspect /realtime --json before claiming realtime continuity integration.",
      last: { available: true },
    });
  });

  it.each(["unavailable", "partial", "available"])("DX9-B05/DX9-FH01 TUI /browser JSON reports %s from actual tools", async (label) => {
    const out = capture();
    let modelRuns = 0;
    const execute = vi.fn(async (): Promise<never> => { throw new Error("status must not drive a browser"); });
    const browserTools = createBrowserToolsForProvider({
      open: execute, click: execute, type: execute, snapshot: execute, scroll: execute,
      pressKey: execute, hover: execute, selectOption: execute, waitFor: execute, navigate: execute,
    });
    const tools = label === "available" ? browserTools
      : label === "partial" ? browserTools.filter((tool) => tool.name === "browser_open") : [];
    const names = BROWSER_DRIVER_TOOLS.filter((name) => tools.some((tool) => tool.name === name));
    const runtime = createChatSlashComposition(fixtureInput({ out, tools, onRuntimeRun: () => { modelRuns += 1; } }));
    const action = resolveTuiSlash("/browser --json");
    expect(action).toEqual({ kind: "passthrough", text: "/browser --json" });
    if (action.kind !== "passthrough") throw new Error("browser JSON must reach the backend with its flag");

    await expect(runtime.registry.dispatch("/browser", runtime.context)).resolves.toBe(true);
    expect(out.text()).toContain(`Browser: ${label}`);
    if (label !== "available") {
      expect(out.text()).not.toContain("can drive a real");
      expect(out.text()).not.toContain('Try: ask "open');
      expect(out.text()).toContain("startup browser diagnostic");
    }
    const beforeJson = out.text().length;
    await expect(runtime.registry.dispatch(action.text, runtime.context)).resolves.toBe(true);
    expect(JSON.parse(out.text().slice(beforeJson))).toMatchObject({ browser: {
      protocol: "omega-chat-browser/v0", driverProtocol: "omega-chat-browser-driver/v0",
      available: label === "available", partial: label === "partial", presentTools: names,
      missingTools: BROWSER_DRIVER_TOOLS.filter((tool) => !names.includes(tool)),
      governance: { provenance: "Browser origin policy and SSRF enforcement are not attested by this status." },
      modelTurn: false, takeoverAvailable: false,
      safety: { startsBrowser: false, probesNetwork: false, drivesPage: false },
    } });
    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("threads latest workflow receipt into composed /browser status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "browser driver work",
        signalCount: 3,
        signals: ["browser", "tooling", "inspection"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-browser",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /browser --json before claiming browser driver integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/browser --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const browser = jsonLine(out.text(), "browser") as {
      browser: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(browser.browser.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /browser --json before claiming browser driver integration.",
      blocker: "needs setup: next action Inspect /browser --json before claiming browser driver integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /forge status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "runtime tool-forge work",
        signalCount: 3,
        signals: ["forge", "runtime organs", "tools"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-forge",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /forge --json before claiming runtime tool-forge integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/forge --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const forge = jsonLine(out.text(), "forge") as {
      forge: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(forge.forge.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /forge --json before claiming runtime tool-forge integration.",
      blocker: "needs setup: next action Inspect /forge --json before claiming runtime tool-forge integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /connect status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "connection and messaging work",
        signalCount: 3,
        signals: ["connect", "messaging", "notifications"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-connect",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /connect --json before claiming external messaging integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/connect messaging --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const connect = jsonLine(out.text(), "connect") as {
      connect: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(connect.connect.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /connect --json before claiming external messaging integration.",
      blocker: "needs setup: next action Inspect /connect --json before claiming external messaging integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /channels status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "delivery channel integration work",
        signalCount: 3,
        signals: ["channels", "messaging", "realtime"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-channels",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /channels --json before claiming delivery channel integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/channels --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const channels = jsonLine(out.text(), "channels") as {
      channels: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(channels.channels.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /channels --json before claiming delivery channel integration.",
      blocker: "needs setup: next action Inspect /channels --json before claiming delivery channel integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /notifications status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "notification delivery integration work",
        signalCount: 3,
        signals: ["notifications", "channels", "realtime"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-notifications",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /notifications --json before claiming notification delivery integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/notifications --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const notifications = jsonLine(out.text(), "notifications") as {
      notifications: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(notifications.notifications.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /notifications --json before claiming notification delivery integration.",
      blocker: "needs setup: next action Inspect /notifications --json before claiming notification delivery integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /handoff without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "handoff continuity integration work",
        signalCount: 3,
        signals: ["handoff", "context", "continuation"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-handoff",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /handoff --json before claiming continuation handoff readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/handoff --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const handoff = jsonLine(out.text(), "handoff") as {
      handoff: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(handoff.handoff.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      blocker: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /context without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "context and continuation integration work",
        signalCount: 3,
        signals: ["context", "handoff", "copy-context"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-context",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /context --json before claiming context handoff readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/context --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const context = jsonLine(out.text(), "context") as {
      context: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(context.context.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
      blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /activity without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "activity progress integration work",
        signalCount: 3,
        signals: ["activity", "loading", "queue"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-activity",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /activity --json before claiming live activity progress readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/loading --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const activity = jsonLine(out.text(), "activity") as {
      activity: {
        invokedAs: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(activity.activity).toMatchObject({
      invokedAs: "/loading",
      workflow: {
        summary: "needs setup: next action Inspect /activity --json before claiming live activity progress readiness.",
        blocker: "needs setup: next action Inspect /activity --json before claiming live activity progress readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /actions without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "actions guidance integration work",
        signalCount: 3,
        signals: ["actions", "handoff", "task-tree"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-actions",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /actions --json before claiming after-turn action readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/shortcuts --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const actions = jsonLine(out.text(), "actions") as {
      actions: {
        invokedAs: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(actions.actions).toMatchObject({
      invokedAs: "/shortcuts",
      workflow: {
        summary: "needs setup: next action Inspect /actions --json before claiming after-turn action readiness.",
        blocker: "needs setup: next action Inspect /actions --json before claiming after-turn action readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /queue without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "queue progress integration work",
        signalCount: 3,
        signals: ["queue", "activity", "continuation"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-queue",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /queue --json before claiming queued work readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/turn-queue --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const queue = jsonLine(out.text(), "queue") as {
      queueSurface: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(queue.queueSurface.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      blocker: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /retry preview without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "retry recovery integration work",
        signalCount: 3,
        signals: ["retry", "recovery", "task-tree"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-retry",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /retry --json before replaying organism work."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/again --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const retry = jsonLine(out.text(), "retry") as {
      retry: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean };
      };
    };
    expect(retry.retry).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /retry --json before replaying organism work.",
        blocker: "needs setup: next action Inspect /retry --json before replaying organism work.",
        last: { available: true },
      },
      execution: { modelTurn: false, pendingTurnQueued: false },
    });
  });

  it("threads latest workflow receipt into composed /last without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "last response integration work",
        signalCount: 3,
        signals: ["last", "response", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-last",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /last --json before claiming response handoff readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/response --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lastResponse = jsonLine(out.text(), "lastResponse") as {
      lastResponse: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean };
      };
    };
    expect(lastResponse.lastResponse).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
        blocker: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
        last: { available: true },
      },
      execution: { modelTurn: false, pendingTurnQueued: false },
    });
  });

  it("threads latest workflow receipt into composed /history without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "history recovery integration work",
        signalCount: 3,
        signals: ["history", "transcript", "recovery"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-history",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /history --json before claiming transcript recovery readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/search hello --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const history = jsonLine(out.text(), "history") as {
      history: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { modelTurn: boolean };
      };
    };
    expect(history.history).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /history --json before claiming transcript recovery readiness.",
        blocker: "needs setup: next action Inspect /history --json before claiming transcript recovery readiness.",
        last: { available: true },
      },
      safety: { modelTurn: false },
    });
  });

  it("threads latest workflow receipt into composed /export without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "export handoff integration work",
        signalCount: 3,
        signals: ["export", "transcript", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-export",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /export --json before claiming transcript export readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/export --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const exported = jsonLine(out.text(), "export") as {
      export: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        contentIncluded: boolean;
        modelTurn: boolean;
        writes: boolean;
      };
    };
    expect(exported.export).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        blocker: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        last: { available: true },
      },
      contentIncluded: true,
      modelTurn: false,
      writes: false,
    });
  });

  it("threads latest workflow receipt into composed /sessions without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "session recovery integration work",
        signalCount: 3,
        signals: ["sessions", "resume", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-sessions",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /sessions --json before claiming session recovery readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/sessions --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const sessions = jsonLine(out.text(), "protocol") as {
      protocol: string;
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
      picker: { safety: { modelTurn: boolean; writes: boolean } };
    };
    expect(sessions).toMatchObject({
      protocol: "omega-chat-sessions/v0",
      workflow: {
        summary: "needs setup: next action Inspect /sessions --json before claiming session recovery readiness.",
        blocker: "needs setup: next action Inspect /sessions --json before claiming session recovery readiness.",
        last: { available: true },
      },
      picker: { safety: { modelTurn: false, writes: false } },
    });
  });

  it("threads latest workflow receipt into composed /resume failures without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "resume recovery integration work",
        signalCount: 3,
        signals: ["resume", "sessions", "recovery"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-resume",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /resume --json before claiming resumed session readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/resume missing-session --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const resume = jsonLine(out.text(), "resume") as {
      resume: {
        ok: boolean;
        reason: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(resume.resume).toMatchObject({
      ok: false,
      reason: "not_found",
      workflow: {
        summary: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        blocker: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /fork without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "fork recovery integration work",
        signalCount: 3,
        signals: ["fork", "sessions", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-fork",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /fork --json before claiming forked session readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/fork composed-fork --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const fork = jsonLine(out.text(), "fork") as {
      fork: {
        ok: boolean;
        sessionId: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(fork.fork).toMatchObject({
      ok: false,
      sessionId: "composed-fork",
      workflow: {
        summary: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        blocker: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /archive and /delete without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "session mutation integration work",
        signalCount: 3,
        signals: ["archive", "delete", "checkpoint"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-session-mutation",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /archive --json before claiming session mutation readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/archive --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/delete confirm --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const archive = jsonLine(out.text(), "archive") as {
      archive: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(archive.archive.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /archive --json before claiming session mutation readiness.",
      blocker: "needs setup: next action Inspect /archive --json before claiming session mutation readiness.",
      last: { available: true },
    });
    const deleted = jsonLine(out.text(), "delete") as {
      delete: {
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(deleted.delete).toMatchObject({
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /archive --json before claiming session mutation readiness.",
        blocker: "needs setup: next action Inspect /archive --json before claiming session mutation readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /clear and /new resets without queuing a model turn", async () => {
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "reset context integration work",
        signalCount: 3,
        signals: ["clear", "new", "reset"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-reset",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /clear --json before claiming reset context readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const clearOut = capture();
    let clearModelRuns = 0;
    const clearRuntime = createChatSlashComposition(fixtureInput({
      out: clearOut,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { clearModelRuns += 1; }
    }));

    await expect(clearRuntime.registry.dispatch("/clear --json", clearRuntime.context)).resolves.toBe(true);

    expect(clearRuntime.context.pendingTurnInput).toBeUndefined();
    expect(clearModelRuns).toBe(0);
    const cleared = jsonLine(clearOut.text(), "cleared") as {
      cleared: {
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(cleared.cleared).toMatchObject({
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        blocker: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        last: { available: true },
      },
    });

    const newOut = capture();
    let newModelRuns = 0;
    const newRuntime = createChatSlashComposition(fixtureInput({
      out: newOut,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { newModelRuns += 1; }
    }));

    await expect(newRuntime.registry.dispatch("/new --json", newRuntime.context)).resolves.toBe(true);

    expect(newRuntime.context.pendingTurnInput).toBeUndefined();
    expect(newModelRuns).toBe(0);
    const fresh = jsonLine(newOut.text(), "new") as {
      new: {
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(fresh.new).toMatchObject({
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        blocker: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /rewind without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "rewind checkpoint integration work",
        signalCount: 3,
        signals: ["rewind", "checkpoint", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-rewind",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /rewind --json before claiming rewound context readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/checkpoint 1 --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const rewind = jsonLine(out.text(), "rewind") as {
      rewind: {
        removedTurns: number;
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(rewind.rewind).toMatchObject({
      removedTurns: 1,
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /rewind --json before claiming rewound context readiness.",
        blocker: "needs setup: next action Inspect /rewind --json before claiming rewound context readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /undo and /redo without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "edit recovery integration work",
        signalCount: 3,
        signals: ["undo", "redo", "edit recovery"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-edit-history",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /undo --json and /redo --json before claiming edit recovery readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/undo --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/redo --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const undo = jsonLine(out.text(), "undo") as {
      undo: { status: string; workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(undo.undo).toMatchObject({
      status: "nothing",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true },
      },
    });
    const redo = jsonLine(out.text(), "redo") as {
      redo: { status: string; workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(redo.redo).toMatchObject({
      status: "nothing",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /diff without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "recent edit review integration work",
        signalCount: 3,
        signals: ["diff", "edit review", "verification"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-diff",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /diff --json before claiming recent edit review readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/diff --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const diff = JSON.parse(out.text()) as {
      count: number;
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
    };
    expect(diff).toMatchObject({
      count: 0,
      workflow: {
        summary: "needs setup: next action Inspect /diff --json before claiming recent edit review readiness.",
        blocker: "needs setup: next action Inspect /diff --json before claiming recent edit review readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /copy without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "output handoff integration work",
        signalCount: 3,
        signals: ["copy", "save", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-copy",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /copy --json and /save <path> --json before claiming output handoff readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/copy --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const copy = jsonLine(out.text(), "copy") as {
      copy: {
        status: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(copy.copy).toMatchObject({
      status: "failed",
      workflow: {
        summary: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        blocker: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        last: { available: true },
      },
      modelTurn: false,
    });
  });

  it("threads latest workflow receipt into composed /paste without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "clipboard handoff integration work",
        signalCount: 3,
        signals: ["paste", "clipboard", "handoff"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-paste",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /paste --json before claiming clipboard handoff readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      readClipboard: () => "continue with the full organism handoff",
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/paste --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const paste = jsonLine(out.text(), "paste") as {
      paste: {
        status: string;
        text: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(paste.paste).toMatchObject({
      status: "pasted",
      text: "continue with the full organism handoff",
      workflow: {
        summary: "needs setup: next action Inspect /paste --json before claiming clipboard handoff readiness.",
        blocker: "needs setup: next action Inspect /paste --json before claiming clipboard handoff readiness.",
        last: { available: true },
      },
      modelTurn: false,
    });
  });

  it("threads latest workflow receipt into composed /load without running the model", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "prompt context loading integration work",
        signalCount: 3,
        signals: ["load", "import", "context"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-load",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /load prompt.txt --json and /import prompt.txt --json before claiming prompt context readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/load prompt.txt --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBe("");
    expect(modelRuns).toBe(0);
    const load = jsonLine(out.text(), "load") as {
      load: {
        ok: boolean;
        path: string;
        pendingTurnQueued: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(load.load).toMatchObject({
      ok: true,
      path: "prompt.txt",
      pendingTurnQueued: true,
      workflow: {
        summary: "needs setup: next action Inspect /load prompt.txt --json and /import prompt.txt --json before claiming prompt context readiness.",
        blocker: "needs setup: next action Inspect /load prompt.txt --json and /import prompt.txt --json before claiming prompt context readiness.",
        last: { available: true },
      },
      modelTurn: false,
    });
  });

  it("threads latest workflow receipt into composed /add without running the model", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "context mutation integration work",
        signalCount: 3,
        signals: ["add", "context", "future turn"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-context-mutation",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /add notes.md --json and /drop notes.md --json before claiming context mutation readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/add notes.md --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const pin = jsonLine(out.text(), "pin") as {
      pin: {
        added: Array<{ path: string; mode: string }>;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(pin.pin).toMatchObject({
      added: [{ path: "notes.md", mode: "editable" }],
      workflow: {
        summary: "needs setup: next action Inspect /add notes.md --json and /drop notes.md --json before claiming context mutation readiness.",
        blocker: "needs setup: next action Inspect /add notes.md --json and /drop notes.md --json before claiming context mutation readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /map without running the model", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "workspace map integration work",
        signalCount: 3,
        signals: ["map", "context discovery", "future turn"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-map",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /map --json and /context next --json before claiming context discovery readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/map --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const map = jsonLine(out.text(), "map") as {
      map: {
        protocol: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(map.map).toMatchObject({
      protocol: "omega-chat-workspace-map/v0",
      workflow: {
        summary: "needs setup: next action Inspect /map --json and /context next --json before claiming context discovery readiness.",
        blocker: "needs setup: next action Inspect /map --json and /context next --json before claiming context discovery readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed prompt workflow previews without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "prompt workflow integration work",
        signalCount: 3,
        signals: ["review", "commit", "prompt workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-prompt-workflow",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/review src/chat --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const preview = jsonLine(out.text(), "promptWorkflowPreview") as {
      promptWorkflowPreview: {
        command: string;
        workflow: string;
        workflowCockpit: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(preview.promptWorkflowPreview).toMatchObject({
      command: "/review",
      workflow: "review",
      workflowCockpit: {
        summary: "needs setup: next action Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness.",
        blocker: "needs setup: next action Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /plan receipts and planning prompt context", async () => {
    const out = capture();
    let modelRuns = 0;
    const modelInputs: string[] = [];
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "plan distribution integration work",
        signalCount: 3,
        signals: ["plan", "task distribution", "organism"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-plan",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /plan --json before claiming plan distribution readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      runtimeOutput: [
        "```json",
        JSON.stringify({
          summary: "Plan distribution through organism evidence.",
          steps: [
            {
              title: "Inspect plan evidence",
              intent: "Check the latest workflow blocker before claiming plan readiness.",
              risk: "low",
              reversible: true,
              reversibility: "No state changes.",
              preview: "/route last --json",
            },
          ],
        }),
        "```",
      ].join("\n"),
      onRuntimeRun: (modelInput) => {
        modelRuns += 1;
        modelInputs.push(modelInput);
      }
    }));

    await expect(runtime.registry.dispatch("/plan wire distribution --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(2);
    expect(modelInputs[0]).toContain("Current Omega workflow evidence:");
    expect(modelInputs[0]).toContain("needs setup: next action Inspect /plan --json before claiming plan distribution readiness.");
    const plan = jsonLine(out.text(), "plan") as {
      plan: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(plan.plan.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
      blocker: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
      last: { available: true },
    });
    const execution = jsonLine(out.text(), "planExecution") as {
      planExecution: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(execution.planExecution.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
      blocker: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed local workflow preflight without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "local workflow execution readiness",
        signalCount: 3,
        signals: ["run", "test", "local workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-local-workflow",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /ls src/chat --json before claiming local workflow readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/ls src/chat --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const localWorkflow = jsonLine(out.text(), "localWorkflow") as {
      localWorkflow: {
        command: string;
        target: { kind: string; path: string };
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(localWorkflow.localWorkflow).toMatchObject({
      command: "/ls",
      target: { kind: "list", path: "src/chat" },
      workflow: {
        summary: "needs setup: next action Inspect /ls src/chat --json before claiming local workflow readiness.",
        blocker: "needs setup: next action Inspect /ls src/chat --json before claiming local workflow readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /why attribution context without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "why attribution integration work",
        signalCount: 3,
        signals: ["why", "attribution", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-why",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /why --json before claiming attribution readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/why --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const why = jsonLine(out.text(), "command") as {
      command: string;
      error: string;
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
    };
    expect(why).toMatchObject({
      command: "why",
      error: "no_trace",
      workflow: {
        summary: "needs setup: next action Inspect /why --json before claiming attribution readiness.",
        blocker: "needs setup: next action Inspect /why --json before claiming attribution readiness.",
        last: { available: true },
      },
    });
  });

  it("threads latest workflow receipt into composed /models without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "model/provider integration work",
        signalCount: 3,
        signals: ["model", "provider", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-model",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /models --json before claiming model readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/models --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const model = jsonLine(out.text(), "model") as {
      model: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(model.model.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /models --json before claiming model readiness.",
      blocker: "needs setup: next action Inspect /models --json before claiming model readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed safety status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "safety status integration work",
        signalCount: 3,
        signals: ["safety", "permissions", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-safety",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /sandbox --json before changing safety posture."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/sandbox --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const sandbox = jsonLine(out.text(), "sandbox") as {
      sandbox: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(sandbox.sandbox.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /sandbox --json before changing safety posture.",
      blocker: "needs setup: next action Inspect /sandbox --json before changing safety posture.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed safety control receipts without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "safety control integration work",
        signalCount: 3,
        signals: ["approve", "sandbox", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-safety-control",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /approve list --json and /add-dir before claiming safety-control readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/approve git status --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/add-dir ../shared --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /approve list --json and /add-dir before claiming safety-control readiness.",
      blocker: "needs setup: next action Inspect /approve list --json and /add-dir before claiming safety-control readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ approve: { command: "git status", workflow: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ sandboxAddReadDir: { workflow: expectedWorkflow } });
  });

  it("threads latest workflow receipt into composed operator controls without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "operator steering integration work",
        signalCount: 3,
        signals: ["operator", "goal", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-operator-control",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /fast status --json and /goal before claiming operator steering readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 3,
            lanes: ["coder", "direct", "society"],
            researcherLaneCount: 0,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 1,
            fullOrganismLaneMix: false,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/fast status --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/goal ship autonomous chat --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/side preserve society evidence --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /fast status --json and /goal before claiming operator steering readiness.",
      blocker: "needs setup: next action Inspect /fast status --json and /goal before claiming operator steering readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ fast: { command: "/fast status", workflow: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ goal: { goal: "ship autonomous chat", workflow: expectedWorkflow } });
    expect(lines[2]).toMatchObject({ side: { notes: ["preserve society evidence"], workflow: expectedWorkflow } });
  });

  it("threads latest workflow receipt into composed terminal preferences and feedback without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "terminal preference and feedback integration work",
        signalCount: 3,
        signals: ["terminal", "feedback", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-terminal-feedback",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /theme --json and /feedback --json before claiming preference feedback readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/theme plain --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/title Omega cockpit --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/feedback preserve evidence --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /theme --json and /feedback --json before claiming preference feedback readiness.",
      blocker: "needs setup: next action Inspect /theme --json and /feedback --json before claiming preference feedback readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ theme: { theme: "plain", workflow: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ title: { title: "Omega cockpit", workflow: expectedWorkflow } });
    expect(lines[2]).toMatchObject({ feedback: { ok: true, workflow: expectedWorkflow } });
  });

  it("threads latest workflow receipt into composed auth and eval receipts without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "auth and eval integration work",
        signalCount: 3,
        signals: ["auth", "eval", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-auth-eval",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /login --json and /eval contains hi --json before claiming auth/eval readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/login anthropic --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/eval contains hi --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /login --json and /eval contains hi --json before claiming auth/eval readiness.",
      blocker: "needs setup: next action Inspect /login --json and /eval contains hi --json before claiming auth/eval readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ auth: { action: "login", workflow: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ eval: { kind: "output.contains", workflow: expectedWorkflow } });
  });

  it("threads latest workflow receipt into composed cost and workflow-mode receipts", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "workflow mode and cost integration work",
        signalCount: 3,
        signals: ["cost", "mode", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-mode-cost",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /cost --json and /code fix parser --json before claiming mode/cost readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/cost --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/code fix parser --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /cost --json and /code fix parser --json before claiming mode/cost readiness.",
      blocker: "needs setup: next action Inspect /cost --json and /code fix parser --json before claiming mode/cost readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ cost: { workflow: expectedWorkflow, modelTurn: false } });
    expect(lines[1]).toMatchObject({
      workflowModePreview: {
        command: "/code",
        mode: "code",
        workflowCockpit: expectedWorkflow,
        execution: { modelTurn: false, pendingTurnQueued: false },
      },
    });

    await expect(runtime.registry.dispatch("/architect design parser", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toContain("design parser");
    expect(runtime.context.pendingTurnInput).toContain("Latest Omega workflow cockpit evidence:");
    expect(runtime.context.pendingTurnInput).toContain("needs setup: next action Inspect /cost --json and /code fix parser --json before claiming mode/cost readiness.");
    expect(modelRuns).toBe(0);
  });

  it("threads latest workflow receipt into composed guide and tour receipts without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "guide and tour integration work",
        signalCount: 3,
        signals: ["guide", "tour", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-guide-tour",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /tour 2 --json and /workflow m1 --json before claiming guidance readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/tour 2 --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/workflow m1 --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/workflows --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /tour 2 --json and /workflow m1 --json before claiming guidance readiness.",
      blocker: "needs setup: next action Inspect /tour 2 --json and /workflow m1 --json before claiming guidance readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ tour: { step: 2, workflowCockpit: expectedWorkflow, modelTurn: false } });
    expect(lines[1]).toMatchObject({ workflowGuide: { id: "m1-acceptance", workflowCockpit: expectedWorkflow, modelTurn: false } });
    expect(lines[2]).toMatchObject({ workflows: { workflowCockpit: expectedWorkflow, modelTurn: false } });
  });

  it("threads latest workflow receipt into composed terminal setup without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "terminal setup integration work",
        signalCount: 3,
        signals: ["terminal setup", "onboarding", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-terminal-setup",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /terminal-setup --json before claiming terminal setup readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/terminal-setup --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const line = out.text()
      .split("\n")
      .find((candidate) => candidate.startsWith("{\"terminalSetup\":"));
    expect(line).toBeDefined();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /terminal-setup --json before claiming terminal setup readiness.",
      blocker: "needs setup: next action Inspect /terminal-setup --json before claiming terminal setup readiness.",
      last: expect.objectContaining({ available: true }),
    };
    expect(JSON.parse(line!) as unknown).toMatchObject({
      terminalSetup: expect.objectContaining({
        protocol: "omega-chat-terminal-setup/v0",
        workflow: expect.objectContaining(expectedWorkflow),
        safety: expect.objectContaining({ modelTurn: false }),
      }),
    });
  });

  it("threads latest workflow receipt into composed help and quickstart receipts without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "command discovery integration work",
        signalCount: 3,
        signals: ["help", "quickstart", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-help",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /help --home --json and /quickstart --json before claiming command discovery readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/help --home --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/quickstart --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /help --home --json and /quickstart --json before claiming command discovery readiness.",
      blocker: "needs setup: next action Inspect /help --home --json and /quickstart --json before claiming command discovery readiness.",
      last: expect.objectContaining({ available: true }),
    };
    expect(lines[0]).toMatchObject({ home: { workflow: expect.objectContaining(expectedWorkflow), modelTurn: false } });
    expect(lines[1]).toMatchObject({ quickstart: { workflow: expect.objectContaining(expectedWorkflow), modelTurn: false } });
  });

  it("threads latest workflow receipt into composed compact receipts without queuing a normal model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "compact context integration work",
        signalCount: 3,
        signals: ["compact", "context", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-compact",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /compact --dry-run --json before claiming compacted context readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/compact --dry-run --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const line = out.text()
      .split("\n")
      .find((candidate) => candidate.startsWith("{\"compact\":"));
    expect(line).toBeDefined();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /compact --dry-run --json before claiming compacted context readiness.",
      blocker: "needs setup: next action Inspect /compact --dry-run --json before claiming compacted context readiness.",
      last: expect.objectContaining({ available: true }),
    };
    expect(JSON.parse(line!) as unknown).toMatchObject({
      compact: {
        workflow: expect.objectContaining(expectedWorkflow),
        safety: expect.objectContaining({
          normalTurn: false,
        }),
      },
    });
  });

  it("threads latest workflow receipt into composed /getstarted without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "onboarding setup integration work",
        signalCount: 3,
        signals: ["setup", "provider", "workflow"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-onboarding",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /getstarted --json before claiming setup readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/getstarted --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const onboarding = jsonLine(out.text(), "onboarding") as {
      onboarding: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(onboarding.onboarding.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /getstarted --json before claiming setup readiness.",
      blocker: "needs setup: next action Inspect /getstarted --json before claiming setup readiness.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /memory status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "memory integration work",
        signalCount: 2,
        signals: ["memory", "organism"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-memory",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /memory --json before claiming memory integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 3,
            lanes: ["coder", "direct", "society"],
            researcherLaneCount: 0,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 1,
            fullOrganismLaneMix: false,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/memory --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const memory = jsonLineByCommand(out.text(), "memory") as {
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
    };
    expect(memory.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /memory --json before claiming memory integration.",
      blocker: "needs setup: next action Inspect /memory --json before claiming memory integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /society status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "society integration work",
        signalCount: 3,
        signals: ["society", "elastic", "task distribution"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-society",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /society --json before claiming society integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/society --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const society = jsonLine(out.text(), "society") as {
      society: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(society.society.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /society --json before claiming society integration.",
      blocker: "needs setup: next action Inspect /society --json before claiming society integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /agents status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "agent roster integration work",
        signalCount: 3,
        signals: ["agents", "background", "task distribution"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-agents",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /agents --json before claiming agent roster integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/agents --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const agents = jsonLine(out.text(), "agents") as {
      agents: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(agents.agents.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /agents --json before claiming agent roster integration.",
      blocker: "needs setup: next action Inspect /agents --json before claiming agent roster integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /agent and /ps without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "agent/process control integration work",
        signalCount: 3,
        signals: ["agent", "process", "task distribution"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-agent-process",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /agent --json and /ps --json before claiming control-plane readiness."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/agent --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/agent coder --json", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/ps --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /agent --json and /ps --json before claiming control-plane readiness.",
      blocker: "needs setup: next action Inspect /agent --json and /ps --json before claiming control-plane readiness.",
      last: { available: true },
    };
    expect(lines[0]).toMatchObject({ agent: { workflow: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ agent: { activeAgent: "coder", workflow: expectedWorkflow } });
    expect(lines[2]).toMatchObject({ ps: { workflow: expectedWorkflow } });
  });

  it("threads latest workflow receipt into composed /tasks status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "background lane integration work",
        signalCount: 3,
        signals: ["background", "society", "task distribution"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-background",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /tasks --json before claiming background lane integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/tasks --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const tasks = jsonLine(out.text(), "tasks") as {
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
    };
    expect(tasks.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /tasks --json before claiming background lane integration.",
      blocker: "needs setup: next action Inspect /tasks --json before claiming background lane integration.",
      last: { available: true },
    });
  });

  it("threads latest workflow receipt into composed /task-tree status without queuing a model turn", async () => {
    const out = capture();
    let modelRuns = 0;
    const workflowReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "task-tree integration work",
        signalCount: 3,
        signals: ["task-tree", "background", "society"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status-task-tree",
          ok: false,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: ["Inspect /task-tree --json before claiming task-tree integration."],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "preflight-blocked",
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      lastWorkflowReceipt: workflowReceipt,
      onRuntimeRun: () => { modelRuns += 1; }
    }));

    await expect(runtime.registry.dispatch("/task-tree --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    const taskTree = jsonLine(out.text(), "taskTree") as {
      taskTree: { reason: string; workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(taskTree.taskTree).toMatchObject({
      reason: "no_task_tree_receipts",
      workflow: {
        summary: "needs setup: next action Inspect /task-tree --json before claiming task-tree integration.",
        blocker: "needs setup: next action Inspect /task-tree --json before claiming task-tree integration.",
        last: { available: true },
      },
    });
  });

  it("dispatches composed /task-tree drive through the registered drive_task_tree runtime", async () => {
    const out = capture();
    let modelRuns = 0;
    let capturedInput: JsonObject | undefined;
    const driveTool: ToolDefinition = {
      name: "drive_task_tree",
      description: "drive task tree fixture",
      inputSchema: { type: "object" },
      annotations: {
        readOnly: false,
        destructive: false,
        idempotent: false,
        openWorld: false,
        risk: "high",
        approval: { mode: "on-risk", reason: "test" },
      },
      execute: async (rawInput) => {
        capturedInput = rawInput as JsonObject;
        return {
          ok: true,
          protocol: "omega-chat-task-tree-drive/v0",
          stopReason: "background_started",
          nextActions: ["Inspect new background lanes before claiming completion."],
        };
      },
    };
    const runtime = createChatSlashComposition(fixtureInput({
      out,
      tools: [driveTool],
      onRuntimeRun: () => { modelRuns += 1; },
    }));

    await expect(runtime.registry.dispatch(
      "/task-tree drive --route elastic --wait-ms 50 --max-steps 2 --max-launches 1 --json",
      runtime.context,
    )).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(modelRuns).toBe(0);
    expect(capturedInput).toMatchObject({
      latest: true,
      route: "elastic",
      waitMs: 50,
      maxSteps: 2,
      maxLaunches: 1,
    });
    const taskTree = jsonLine(out.text(), "taskTree") as {
      taskTree: {
        protocol: string;
        command: string;
        route: string;
        toolAvailable: boolean;
        result: { stopReason: string };
        execution: {
          providerCalls: boolean;
          usesExistingToolRuntime: boolean;
          mayStartBackgroundLanes: boolean;
          mayRunDirectNodes: boolean;
          mayUseElasticSociety: boolean;
        };
        safety: {
          mayStartBackgroundWork: boolean;
        };
      };
    };
    expect(taskTree.taskTree).toMatchObject({
      protocol: "omega-chat-task-tree-operator-drive/v0",
      command: "/task-tree drive",
      route: "elastic",
      toolAvailable: true,
      result: { stopReason: "background_started" },
      execution: {
        providerCalls: true,
        usesExistingToolRuntime: true,
        mayStartBackgroundLanes: true,
        mayRunDirectNodes: true,
        mayUseElasticSociety: true,
      },
      safety: {
        mayStartBackgroundWork: true,
      },
    });
  });

  it("loads governed user commands after composed built-ins", async () => {
    const workspaceRoot = tempWorkspace();
    // `.omega/slash-commands` load only in a trusted folder: record `trusted` in a scratch Omega home.
    const trustEnv = { NO_COLOR: "1", OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-slash-ext-home-")) };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "slash-ext", env: trustEnv });
    const extensionDir = path.join(workspaceRoot, ".omega", "slash-commands");
    mkdirSync(extensionDir, { recursive: true });
    writeFileSync(
      path.join(extensionDir, "triage.json"),
      JSON.stringify({ name: "triage", summary: "triage issue", prompt: "Triage this issue" })
    );
    const out = capture();

    const runtime = createChatSlashComposition(withTrustEnv(fixtureInput({ out, workspaceRoot }), trustEnv));

    expect(runtime.registry.resolve("/help")?.command.source).toBe("builtin");
    expect(runtime.registry.resolve("/user:triage crash on boot")?.command.source).toBe("extension");
    expect(runtime.completionNames).toContain("/user:triage");
    expect(out.text()).toContain("slash-commands: loaded 1 user command");

    await expect(runtime.registry.dispatch("/user:triage crash on boot", runtime.context)).resolves.toBe(true);
    expect(runtime.context.pendingTurnInput).toBe("Triage this issue\n\ncrash on boot");
  });

  it("previews governed user commands as JSON without queuing a model turn", async () => {
    const workspaceRoot = tempWorkspace();
    // `.omega/slash-commands` load only in a trusted folder: record `trusted` in a scratch Omega home.
    const trustEnv = { NO_COLOR: "1", OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-slash-ext-home-")) };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "slash-ext", env: trustEnv });
    const extensionDir = path.join(workspaceRoot, ".omega", "slash-commands");
    mkdirSync(extensionDir, { recursive: true });
    writeFileSync(
      path.join(extensionDir, "triage.json"),
      JSON.stringify({
        name: "triage",
        summary: "triage issue",
        usage: "/user:triage <issue>",
        argumentHint: "issue summary",
        prompt: "Triage this issue"
      })
    );
    const out = capture();

    const runtime = createChatSlashComposition(withTrustEnv(fixtureInput({ out, workspaceRoot }), trustEnv));

    await expect(runtime.registry.dispatch("/user:triage crash on boot --json", runtime.context)).resolves.toBe(true);

    expect(runtime.context.pendingTurnInput).toBeUndefined();
    const receipt = jsonLine(out.text(), "slashExtension") as {
      slashExtension: {
        protocol: string;
        command: string;
        invocation: { args: string };
        effect: { usage: string; argumentHint: string; promptIncluded: boolean };
        execution: { pendingTurnQueued: boolean; modelTurn: boolean };
      };
    };
    expect(receipt.slashExtension).toMatchObject({
      protocol: "omega-chat-slash-extension/v0",
      command: "/user:triage",
      invocation: { args: "crash on boot" },
      effect: {
        usage: "/user:triage <issue>",
        argumentHint: "issue summary",
        promptIncluded: false
      },
      execution: {
        pendingTurnQueued: false,
        modelTurn: false
      }
    });
  });

  it("/new after /resume resets THIS session's record — the resumed session's saved transcript survives (finding 2)", async () => {
    const out = capture();
    const store = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "test", model: "fixture", sandbox: { mode: "none" } };
    const recordA = await store.create({
      agent,
      input: { input: "", sessionId: "chat-a", workspaceId: "project-fixture" },
      metadata: { chatSessionId: "chat-a", transcript: [], projectId: "project-fixture" }
    });
    const savedTurns: Message[] = [
      { role: "user", content: "session B's saved question" },
      { role: "assistant", content: "session B's saved answer" }
    ];
    const recordB = await store.create({
      agent,
      input: { input: "", sessionId: "chat-b", workspaceId: "project-fixture" },
      metadata: { chatSessionId: "chat-b", transcript: savedTurns as unknown as JsonObject[], projectId: "project-fixture" }
    });
    const runtime = createChatSlashComposition({
      ...fixtureInput({ out }),
      sessionId: "chat-a",
      sessionStore: store,
      sessionRecord: recordA
    } as ChatSlashCompositionInput);

    // `/resume` really switches the live identity to session B (W1-12)…
    await expect(runtime.registry.dispatch("/resume chat-b", runtime.context)).resolves.toBe(true);
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-b", recordId: recordB.id });

    // …then `/new` starts a fresh conversation. Pre-fix, the alias redirect sent the emptied
    // transcript into B's record, durably destroying its saved turns.
    await expect(runtime.registry.dispatch("/new", runtime.context)).resolves.toBe(true);

    const records = await store.list();
    const bAfter = records.find((record) => record.id === recordB.id)!;
    const aAfter = records.find((record) => record.id === recordA.id)!;
    expect(restoreTranscript(bAfter)).toEqual(savedTurns); // B keeps its transcript
    expect(restoreTranscript(aAfter)).toEqual([]);         // the fresh conversation is A's own record
    // The live identity is rebound to this process's own session, so post-/new turns save there.
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-a", recordId: recordA.id });
  });

  it("/new after /fork leaves the PARENT's turns intact and starts a new session (OMEGA-QA-044, P0)", async () => {
    const out = capture();
    const store = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "test", model: "fixture", sandbox: { mode: "none" } };
    // The parent is this process's startup record AND holds the conversation the fork is taken from.
    const parentTurns: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" }
    ];
    const parent = await store.create({
      agent,
      input: { input: "", sessionId: "qa-parent", workspaceId: "project-fixture" },
      metadata: { chatSessionId: "qa-parent", transcript: parentTurns as unknown as JsonObject[], projectId: "project-fixture" }
    });
    const runtime = createChatSlashComposition({
      ...fixtureInput({ out }),
      sessionId: "qa-parent",
      sessionStore: store,
      sessionRecord: parent
    } as ChatSlashCompositionInput);

    await expect(runtime.registry.dispatch("/fork", runtime.context)).resolves.toBe(true);
    const child = (await store.list()).find((record) => record.id !== parent.id)!;
    expect(liveChatSessionRef(store)?.recordId).toBe(child.id);

    // Pre-fix, `/new` rebound to the startup record and emptied it — durably destroying the parent,
    // which `/sessions` then showed at 0 turns and marked current.
    await expect(runtime.registry.dispatch("/new", runtime.context)).resolves.toBe(true);

    const records = await store.list();
    const parentAfter = records.find((record) => record.id === parent.id)!;
    const childAfter = records.find((record) => record.id === child.id)!;
    expect(restoreTranscript(parentAfter)).toEqual(parentTurns);  // the P0: parent untouched
    expect(restoreTranscript(childAfter)).toEqual(parentTurns);   // the fork keeps its copy too
    // The fresh conversation went to a NEW record, not over either existing one.
    const live = liveChatSessionRef(store)!;
    expect(live.recordId).not.toBe(parent.id);
    expect(live.recordId).not.toBe(child.id);
    expect(restoreTranscript(records.find((record) => record.id === live.recordId)!)).toEqual([]);
    // The receipt names the conversation that was kept, so it stays reachable.
    expect(out.text()).toContain("Previous conversation kept as");
    expect(out.text()).toContain("/resume ");
  });

  it("/handoff and /status after /fork name the LIVE (forked) session, not the startup one (f0011)", async () => {
    const out = capture();
    const store = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "test", model: "fixture", sandbox: { mode: "none" } };
    const parent = await store.create({
      agent,
      input: { input: "", sessionId: "qa-parent", workspaceId: "project-fixture" },
      metadata: { chatSessionId: "qa-parent", transcript: [{ role: "user", content: "hello" }] as unknown as JsonObject[], projectId: "project-fixture" }
    });
    const runtime = createChatSlashComposition({
      ...fixtureInput({ out }),
      sessionId: "qa-parent",
      sessionStore: store,
      sessionRecord: parent
    } as ChatSlashCompositionInput);

    await expect(runtime.registry.dispatch("/fork", runtime.context)).resolves.toBe(true);
    const fork = liveChatSessionRef(store)!;
    expect(fork.sessionId).not.toBe("qa-parent");

    // Pre-fix, /handoff's resume line was built from the STARTUP id, so following the handoff
    // resumed the parent conversation the user had just forked away from.
    await expect(runtime.registry.dispatch("/handoff --json", runtime.context)).resolves.toBe(true);
    const handoff = jsonLine(out.text(), "handoff") as {
      handoff: { session: { id: string; resumeCommand: string } };
    };
    expect(handoff.handoff.session.id).toBe(fork.sessionId);
    expect(handoff.handoff.session.resumeCommand).toContain(`--session ${fork.sessionId}`);
    expect(handoff.handoff.session.resumeCommand).not.toMatch(/--session qa-parent\b/);

    await expect(runtime.registry.dispatch("/status --json", runtime.context)).resolves.toBe(true);
    expect(out.text()).toContain(`"sessionId":"${fork.sessionId}"`);

    // A factory-built receipt (the health surface's /framework) reads the live id at run time too.
    const beforeFramework = out.text().length;
    await expect(runtime.registry.dispatch("/framework --json", runtime.context)).resolves.toBe(true);
    const framework = out.text().slice(beforeFramework);
    expect(framework).toContain(fork.sessionId);
    expect(framework).not.toContain('"qa-parent"');
  });

  it("/fork + /rewind + /retry replays the user's gated request, not the completion gate, at the /history turn", async () => {
    const out = capture();
    const store = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "test", model: "fixture", sandbox: { mode: "none" } };
    const gatedRequest = "add a --strict flag to parser.ts and test it";
    const gate = "[implementation completion gate]\nThe first successful workspace mutation followed 4 completed tool results. Perform a deliberate completion audit before a final answer.";
    // Six turns; turn 3 is a file edit the completion gate fired on (stored as a tagged user row).
    const transcript: Message[] = [
      { role: "user", content: "what does parser.ts do?" },
      { role: "assistant", content: "it parses flags" },
      { role: "user", content: "list its exports" },
      { role: "assistant", content: "parse, format" },
      { role: "user", content: gatedRequest },
      { role: "assistant", content: "edited parser.ts" },
      { role: "user", content: gate, metadata: { omegaSyntheticTurn: "steering" } },
      { role: "assistant", content: "audited the diff; done" },
      { role: "user", content: "now explain the change" },
      { role: "assistant", content: "it adds --strict" },
      { role: "user", content: "any risks?" },
      { role: "assistant", content: "none known" },
      { role: "user", content: "thanks" },
      { role: "assistant", content: "welcome" }
    ];
    const parent = await store.create({
      agent,
      input: { input: "", sessionId: "qa-parent", workspaceId: "project-fixture" },
      metadata: { chatSessionId: "qa-parent", transcript: transcript as unknown as JsonObject[], projectId: "project-fixture" }
    });
    const runtime = createChatSlashComposition({
      ...fixtureInput({ out }),
      sessionId: "qa-parent",
      sessionStore: store,
      sessionRecord: parent,
      history: transcript.map((message) => ({ ...message }))
    } as ChatSlashCompositionInput);

    await expect(runtime.registry.dispatch("/fork replay-trial", runtime.context)).resolves.toBe(true);
    await expect(runtime.registry.dispatch("/rewind 3", runtime.context)).resolves.toBe(true);

    let mark = out.text().length;
    await expect(runtime.registry.dispatch("/history --json", runtime.context)).resolves.toBe(true);
    const history = (jsonLine(out.text().slice(mark), "history") as {
      history: { turns: number; messages: number; results: { index: number; turn?: number; role: string }[] };
    }).history;
    expect(history.turns).toBe(3);
    expect(history.messages).toBe(8);
    const requestRow = history.results.find((row) => row.index === 5);
    expect(requestRow).toMatchObject({ role: "user", turn: 3 });

    mark = out.text().length;
    await expect(runtime.registry.dispatch("/retry --json", runtime.context)).resolves.toBe(true);
    const preview = (jsonLine(out.text().slice(mark), "retry") as {
      retry: { status: string; replay: { historyIndex: number; turn: number; chars: number; excerpt: string } };
    }).retry;
    expect(preview.status).toBe("preview");
    expect(preview.replay).toMatchObject({ historyIndex: 5, turn: history.turns, chars: gatedRequest.length, excerpt: gatedRequest });
    expect(runtime.context.pendingTurnInput).toBeUndefined();

    mark = out.text().length;
    await expect(runtime.registry.dispatch("/retry", runtime.context)).resolves.toBe(true);
    expect(runtime.context.pendingTurnInput).toBe(gatedRequest);
    const queued = out.text().slice(mark);
    expect(queued).toContain("queued fresh attempt from turn 3");
    expect(queued).not.toContain("implementation completion gate");
  });
});

describe("/task-tree run and drive hand a tool's memory record on as core does (lead ruling 408, PPOLL-DECLARED-c)", () => {
  // The chat builds the tool context of /task-tree run|drive itself. At 3860245f65 its remember handed the record to the
  // chat's store as given, so a tenancy id that only a Proxy's get trap answers, or that only the record's class
  // prototype holds, reached the store. It now hands the record on through @omega/core's toolMemoryRecord, as an agent
  // run, a workflow tool step and an MCP server tool do: refused naming the task-tree tool, nothing stored.
  const COMMANDS = [
    { tool: "run_task_tree", line: "/task-tree run remember the seat preference --json" },
    { tool: "drive_task_tree", line: "/task-tree drive --json" },
  ] as const;
  const FACT = { scope: "session", sessionId: "s-1", content: "Ada prefers aisle seats.", tags: ["preference"], importance: 0.5 };
  /** A record whose `orgId` only its Proxy's get trap answers: no own property, no descriptor trap. */
  const trapOnlyOrg = (): object => new Proxy({ ...FACT, ownerId: "ada" }, {
    get: (target, key, receiver) => (key === "orgId" ? "acme" : Reflect.get(target, key, receiver)),
  });
  /** A class instance whose `ownerId` only a getter on its class's prototype holds; `runs` counts the getter's runs. */
  const prototypeOwner = (runs: { count: number }): object => {
    class Note { constructor() { Object.assign(this, FACT); } }
    Object.defineProperty(Note.prototype, "ownerId", { get: () => { runs.count += 1; return "ada"; }, configurable: true });
    return new Note();
  };

  async function rememberThroughTaskTree(
    command: (typeof COMMANDS)[number],
    record: object,
  ): Promise<{ readonly handed: object[]; readonly outcome: { readonly remembered: boolean; readonly refusal?: string } | undefined }> {
    const out = capture();
    const handed: object[] = [];
    let outcome: { remembered: boolean; refusal?: string } | undefined;
    const tool: ToolDefinition = {
      name: command.tool,
      description: `${command.tool} fixture that remembers one record`,
      inputSchema: { type: "object" },
      execute: async (_input, context) => {
        try {
          await context.remember(record as never);
          outcome = { remembered: true };
        } catch (error) {
          outcome = { remembered: false, refusal: String(error) };
        }
        return { ok: true, protocol: "omega-chat-task-tree-fixture/v0", stopReason: "remembered" };
      },
    };
    const base = fixtureInput({ out, tools: [tool] });
    const runtime = createChatSlashComposition({
      ...base,
      memory: {
        ...base.memory,
        put: async (put: object) => {
          handed.push(put);
          return { ...put, id: "memory-fixture", createdAt: "2026-06-20T00:00:00.000Z", updatedAt: "2026-06-20T00:00:00.000Z" };
        },
      },
    } as unknown as ChatSlashCompositionInput);
    await expect(runtime.registry.dispatch(command.line, runtime.context)).resolves.toBe(true);
    return { handed, outcome };
  }

  for (const command of COMMANDS) {
    it(`(red) ${command.tool}: an orgId only a Proxy's get trap answers is refused naming ${command.tool}, and nothing reaches the store`, async () => {
      const got = await rememberThroughTaskTree(command, trapOnlyOrg());
      expect(got.handed).toEqual([]);
      expect(got.outcome?.remembered).toBe(false);
      expect(got.outcome?.refusal).toMatch(new RegExp(`^TypeError: The memory record handed to context\\.remember \\(tool "${command.tool}"\\) is a Proxy that answers "orgId" only through its get trap, with no property descriptor behind it`, "u"));
      expect(got.outcome?.refusal).not.toContain("acme");
    });

    it(`(red) ${command.tool}: an ownerId only the record's class prototype holds is refused naming ${command.tool}, its getter never runs, and nothing reaches the store`, async () => {
      const runs = { count: 0 };
      const got = await rememberThroughTaskTree(command, prototypeOwner(runs));
      expect(got.handed).toEqual([]);
      expect(got.outcome?.remembered).toBe(false);
      expect(got.outcome?.refusal).toMatch(new RegExp(`^TypeError: The memory record handed to context\\.remember \\(tool "${command.tool}"\\) holds "ownerId" only through its prototype \\(a class's prototype or an Object\\.create base\\), not as its own property`, "u"));
      expect(got.outcome?.refusal).not.toContain("ada");
      expect(runs.count).toBe(0);
    });

    it(`control, ${command.tool}: a record that holds its ids as own data properties reaches the store itself, ids as given`, async () => {
      const record = { ...FACT, ownerId: "ada", orgId: "acme" };
      const got = await rememberThroughTaskTree(command, record);
      expect(got.outcome).toEqual({ remembered: true });
      expect(got.handed).toHaveLength(1);
      expect(got.handed[0]).toBe(record);
      expect(got.handed[0]).toMatchObject({ ownerId: "ada", orgId: "acme", sessionId: "s-1" });
    });
  }
});

function assertModelBackedScenario(
  scenario: ChatSlashModelBackedExecutionScenario,
  observed: {
    readonly beforeModelRuns: number;
    readonly afterModelRuns: number;
    readonly beforeOutput: number;
    readonly afterOutput: number;
    readonly output: string;
    readonly pendingTurnInput: string | undefined;
  },
  failures: string[]
): void {
  if (scenario.expectation === "queues-model-turn") {
    if (observed.pendingTurnInput === undefined || observed.pendingTurnInput.trim().length === 0) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: did not queue a non-empty model turn`);
    }
    if (observed.afterModelRuns !== observed.beforeModelRuns) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: ran model immediately instead of queuing`);
    }
    return;
  }
  if (scenario.expectation === "queues-next-turn") {
    if (observed.pendingTurnInput === undefined) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: did not set next-turn input`);
    }
    if (observed.afterOutput <= observed.beforeOutput) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit a preview receipt`);
    }
    if (observed.afterModelRuns !== observed.beforeModelRuns) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: ran model immediately instead of loading next-turn input`);
    }
    return;
  }
  if (scenario.expectation === "runs-model-workflow") {
    if (observed.pendingTurnInput !== undefined) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: left a queued turn after running workflow`);
    }
    if (observed.afterModelRuns <= observed.beforeModelRuns) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: did not run the model-backed workflow`);
    }
    if (observed.afterOutput <= observed.beforeOutput) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit workflow output`);
    }
    assertModelBackedReceiptScenario(scenario, observed.output, failures);
    return;
  }
  if (observed.pendingTurnInput !== undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly queued a model turn`);
  }
  if (observed.afterModelRuns !== observed.beforeModelRuns) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly ran the model`);
  }
  if (observed.afterOutput <= observed.beforeOutput) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit workflow receipt output`);
  }
  assertModelBackedReceiptScenario(scenario, observed.output, failures);
}

function assertModelBackedReceiptScenario(
  scenario: ChatSlashModelBackedExecutionScenario,
  output: string,
  failures: string[]
): void {
  if (scenario.receiptPath === undefined || scenario.protocol === undefined) {
    return;
  }
  const parsed = parseFirstJsonObject(output);
  if (parsed === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit a JSON receipt`);
    return;
  }
  const receipt = objectAtPath(parsed, scenario.receiptPath);
  if (receipt === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: JSON output did not contain ${scenario.receiptPath.join(".")}`);
    return;
  }
  if (receipt.protocol !== scenario.protocol) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: expected protocol ${scenario.protocol}, got ${String(receipt.protocol)}`);
  }
  for (const requiredPath of scenario.requiredPaths ?? []) {
    if (valueAtPath(receipt, requiredPath) === undefined) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: missing required path ${[...scenario.receiptPath, ...requiredPath].join(".")}`);
    }
  }
  for (const falsePath of scenario.falsePaths ?? []) {
    const value = valueAtPath(receipt, falsePath);
    if (value !== false) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: expected ${[...scenario.receiptPath, ...falsePath].join(".")} to be false, got ${String(value)}`);
    }
  }
}

function assertInvalidArgumentScenario(
  scenario: ChatSlashInvalidArgumentScenario,
  observed: {
    readonly beforeModelRuns: number;
    readonly afterModelRuns: number;
    readonly output: string;
    readonly pendingTurnInput: string | undefined;
  },
  failures: string[]
): void {
  if (observed.pendingTurnInput !== undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly queued a turn`);
  }
  if (observed.afterModelRuns !== observed.beforeModelRuns) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly ran the model`);
  }
  const parsed = parseFirstJsonObject(observed.output);
  if (parsed === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit a JSON command error`);
    return;
  }
  const commandError = objectField(parsed, "commandError");
  if (commandError === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: JSON output did not contain commandError`);
    return;
  }
  if (commandError.protocol !== "omega-chat-command-error/v0") {
    failures.push(`${scenario.command} -> ${scenario.invocation}: wrong error protocol ${String(commandError.protocol)}`);
  }
  const expectedToken = scenario.errorToken ?? scenario.command;
  if (commandError.token !== expectedToken) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: error token ${String(commandError.token)} did not match ${expectedToken}`);
  }
  if (commandError.reason !== scenario.reason) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: expected ${scenario.reason}, got ${String(commandError.reason)}`);
  }
  if (Array.isArray(commandError.valid) && commandError.valid.length === 0) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: error valid list was empty`);
  }
}

function assertWorkflowCockpitScenario(
  scenario: ChatSlashWorkflowCockpitScenario,
  observed: {
    readonly beforeModelRuns: number;
    readonly afterModelRuns: number;
    readonly output: string;
    readonly pendingTurnInput: string | undefined;
  },
  failures: string[]
): void {
  if (observed.pendingTurnInput !== undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly queued a turn`);
  }
  if (observed.afterModelRuns !== observed.beforeModelRuns) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly ran the model`);
  }
  const parsed = parseFirstJsonObject(observed.output);
  if (parsed === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit a JSON receipt`);
    return;
  }
  const receipt = objectAtPath(parsed, scenario.receiptPath ?? [scenario.outputKey]);
  if (receipt === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: JSON output did not contain ${(scenario.receiptPath ?? [scenario.outputKey]).join(".")}`);
    return;
  }
  const workflow = objectField(receipt, scenario.field);
  if (workflow === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: ${scenario.outputKey} did not contain ${scenario.field}`);
    return;
  }
  if (typeof workflow.summary !== "string" || workflow.summary.trim().length === 0) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: workflow cockpit summary was missing`);
  }
  if (workflow.inspect !== "/route last --json") {
    failures.push(`${scenario.command} -> ${scenario.invocation}: workflow cockpit inspect command was ${String(workflow.inspect)}`);
  }
  if (workflow.control !== "/route elastic|auto|direct|organism|society") {
    failures.push(`${scenario.command} -> ${scenario.invocation}: workflow cockpit control command was ${String(workflow.control)}`);
  }
  const last = objectField(workflow, "last");
  if (last === undefined || last.available !== true) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: workflow cockpit last receipt was not available`);
  }
}

function assertJsonReceiptScenario(
  scenario: ChatSlashJsonReceiptScenario,
  observed: {
    readonly beforeModelRuns: number;
    readonly afterModelRuns: number;
    readonly output: string;
    readonly pendingTurnInput: string | undefined;
  },
  failures: string[]
): void {
  if (observed.pendingTurnInput !== undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly queued a turn`);
  }
  if (observed.afterModelRuns !== observed.beforeModelRuns) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: unexpectedly ran the model`);
  }
  const parsed = parseFirstJsonObject(observed.output);
  if (parsed === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: did not emit a JSON receipt`);
    return;
  }
  const receipt = objectAtPath(parsed, scenario.receiptPath);
  if (receipt === undefined) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: JSON output did not contain ${scenario.receiptPath.join(".")}`);
    return;
  }
  if (receipt.protocol !== scenario.protocol) {
    failures.push(`${scenario.command} -> ${scenario.invocation}: expected protocol ${scenario.protocol}, got ${String(receipt.protocol)}`);
  }
  for (const requiredPath of scenario.requiredPaths) {
    if (valueAtPath(receipt, requiredPath) === undefined) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: missing required path ${[...scenario.receiptPath, ...requiredPath].join(".")}`);
    }
  }
  for (const falsePath of scenario.falsePaths ?? []) {
    const value = valueAtPath(receipt, falsePath);
    if (value !== false) {
      failures.push(`${scenario.command} -> ${scenario.invocation}: expected ${[...scenario.receiptPath, ...falsePath].join(".")} to be false, got ${String(value)}`);
    }
  }
}

function parseablePlanModelOutput(): string {
  return [
    "```json",
    JSON.stringify({
      summary: "Generated plan for model-backed slash coverage.",
      steps: [
        {
          title: "Inspect coverage",
          intent: "Verify the generated model-backed slash scenario.",
          risk: "low",
          reversible: true,
          reversibility: "No mutation is required.",
          preview: "/commands --effect model-turn --json",
        },
      ],
    }),
    "```",
  ].join("\n");
}

function modelBackedWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "model-backed slash release coverage",
      signalCount: 3,
      signals: ["slash", "model-backed", "release"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        phase: "drive",
        stopReason: "background-started",
      },
    },
  };
}

function parseFirstJsonObject(text: string): Record<string, unknown> | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function objectAtPath(record: Record<string, unknown>, path: readonly string[]): Record<string, unknown> | undefined {
  let current: Record<string, unknown> | undefined = record;
  for (const part of path) {
    if (current === undefined) {
      return undefined;
    }
    current = objectField(current, part);
  }
  return current;
}

function valueAtPath(record: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = record;
  for (const part of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function tempWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-slash-composition-"));
  tempRoots.push(root);
  return root;
}

function fixtureInput(input: {
  readonly out: ReturnType<typeof capture>;
  readonly workspaceRoot?: string;
  readonly onRuntimeRun?: (modelInput: string) => void;
  readonly runtimeOutput?: string;
  readonly lastWorkflowReceipt?: unknown;
  readonly readClipboard?: () => string | undefined;
  readonly tools?: readonly ToolDefinition[];
  readonly config?: ChatSlashCompositionInput["config"];
  readonly browserOriginPolicy?: ChatBrowserOriginPolicy;
}): ChatSlashCompositionInput {
  const workspaceRoot = input.workspaceRoot ?? tempWorkspace();
  const operatorState = createDefaultChatOperatorState();
  const history = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" }
  ];
  const sessionCost = { inputTokens: 12, outputTokens: 8, usd: 0, priced: false };
  let model = "fixture-model";
  let providerId = "fixture-provider";
  let workflowOverride: ChatWorkflowRouteOverride = "auto";
  let agent = { spec: { id: "fixture-agent", name: "Fixture Agent", model } };
  let turn = 3;
  let lastAssistantMessage = "hi";
  let lastRunOutput: unknown;
  let lastTraceSink: unknown;
  let lastCognitionClass: unknown;
  let lastWorkflowReceipt: unknown = input.lastWorkflowReceipt;
  let realtimeAttachment: unknown;
  let pendingBackgroundMerge: unknown;

  return {
    args: [],
    cfgArgs: ["--backend", "echo"],
    io: { stdout: input.out.stdout, env: { NO_COLOR: "1" } },
    promptIo: { stdout: input.out.stdout, env: { NO_COLOR: "1" } },
    json: false,
    isTty: false,
    usingReadline: false,
    rich: false,
    workspaceRoot,
    projectId: "project-fixture",
    sessionId: "session-fixture",
    config: input.config ?? {},
    browserOriginPolicy: input.browserOriginPolicy ?? browserOriginPolicyFromConfig(input.config ?? {}),
    provider: { id: "fixture-provider", supports: ["text"] },
    chatVendor: undefined,
    app: {
      runtime: {
        providers: { register: () => undefined },
        run: async (_spec: unknown, runInput: { input: string }) => {
          input.onRuntimeRun?.(runInput.input);
          return { id: "run-fixture", content: input.runtimeOutput ?? "model output" };
        }
      }
    },
    tools: input.tools ?? [],
    mcpToolNames: new Set<string>(),
    mcpNotes: [],
    mentionSandbox: {
      listFiles: async () => [],
      readFile: async () => ""
    },
    memory: {
      list: async () => [],
      put: async (record: Record<string, unknown>) => ({
        ...record,
        id: "memory-fixture",
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z"
      }),
      remember: async () => ({ id: "memory-fixture" }),
      search: async () => [],
      delete: async () => false
    },
    operatorState,
    sessionStore: {
      list: async () => [],
      get: async () => undefined,
      save: async () => undefined
    },
    sessionRecord: { id: "session-record-fixture" },
    history,
    restoredInputHistoryEntries: 0,
    sessionCost,
    taskTreeReceipts: [],
    sentinel: {
      status: {
        level: "ok",
        summary: "ok",
        repeatStreak: 0,
        stallStreak: 0,
        totalTokens: 0,
        totalCostUsd: 0
      }
    },
    sentinelTokenBudget: undefined,
    sentinelCostBudgetUsd: undefined,
    maxRetries: 0,
    learningEnabled: false,
    rsiEnabled: false,
    flagshipOrgans: false,
    forgeEnabled: false,
    preactionDeny: false,
    editUndoStack: [],
    editRedoStack: [],
    backgroundRuntime: {
      waitForRunningBackgroundTasks: async () => [],
      startBackgroundTask: async (args: string, commandJson: boolean) => {
        const [first = "", ...rest] = args.trim().split(/\s+/);
        const agent = first === "coder" ? "coder" : "researcher";
        const task = (first === "coder" || first === "researcher" ? rest.join(" ") : args).trim();
        input.out.stdout.write(commandJson
          ? `${JSON.stringify({ background: { protocol: BACKGROUND_LANE_PROTOCOL, ok: true, id: "bg-fixture", agent, task, status: "running", artifactOnly: true, scope: agent === "coder" ? "all" : "read-only" } })}\n`
          : `\n  background started: ${args}\n`);
      },
      startDeepResearchTask: async (task: string, commandJson: boolean) => {
        input.out.stdout.write(commandJson
          ? `${JSON.stringify({ background: { protocol: BACKGROUND_LANE_PROTOCOL, ok: true, id: "bg-fixture", agent: "researcher", task, status: "running", artifactOnly: true, scope: "read-only" } })}\n`
          : `\n  background started: ${task}\n`);
      },
      resumeBackgroundTask: async (id: string, commandJson: boolean) => {
        input.out.stdout.write(commandJson
          ? `${JSON.stringify({ resumeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id, reason: "not-resumed" } })}\n`
          : `\n  background task ${id} could not be resumed.\n`);
      },
      cancelBackgroundTask: async (id: string, commandJson: boolean) => {
        input.out.stdout.write(commandJson
          ? `${JSON.stringify({ cancelTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id, reason: "not-running" } })}\n`
          : `\n  background task ${id} is not running.\n`);
      },
      prepareMergeTask: () => ({ id: "bg-1" })
    },
    backgroundTasks: [],
    pinnedContexts: [],
    healthRuntime: {
      buildPassiveRealtimeStatus: async () => ({ status: "disabled" }),
      buildHealthSnapshot: async () => ({
        protocol: "omega-chat-health/v0",
        status: "ok",
        generatedAt: "2026-06-20T00:00:00.000Z",
        checks: [],
        backgroundTasks: []
      }),
      healthRefFromSnapshot: () => ({ status: "ok", checks: [] }),
      buildContextSnapshot: () => ({
        protocol: "omega-chat-context/v0",
        sessionId: "session-1",
        projectId: "project-1",
        workspace: workspaceRoot,
        model,
        provider: providerId,
        historyMessages: history.length,
        userTurns: 1,
        assistantTurns: 1,
        lastUser: "hello",
        lastAssistant: lastAssistantMessage,
        pinnedContexts: [],
        sourceRefs: [],
        budget: {
          historyMessages: history.length,
          historyChars: 0,
          estimatedHistoryTokens: 0,
          pinnedContexts: 0,
          sourceRefs: 0,
          toolDefinitions: 0,
          backgroundTasks: 0,
          omittedItems: 0,
          snapshotPreviewChars: 0,
          hardLimits: {
            pinnedFileMaxLines: 400,
            pinnedDirectoryMaxEntries: 60
          }
        },
        omitted: [],
        contextPack: {
          protocol: "omega-chat-context-pack/v0",
          status: "needs-context",
          repairLinks: [],
          next: "/add <path>"
        },
        tools: { total: 0, mcp: 0, readOnly: 0 },
        backgroundTasks: [],
        operator: operatorSnapshot(operatorState),
        pinned: [],
        missing: [],
        suggested: [],
        latestAssistantMessage: lastAssistantMessage
      }),
      realtimeHealthFromStatus: () => ({ status: "disabled" })
    },
    getModel: () => model,
    setModel: (next: string) => { model = next; },
    getActiveProviderId: () => providerId,
    setActiveProviderId: (next: string) => { providerId = next; },
    getAgent: () => agent,
    setAgent: (next: typeof agent) => { agent = next; },
    getProjectInstructionText: () => undefined,
    getProjectInstructionStatus: () => ({
      protocol: "omega-chat-project-instructions/v0",
      status: "active",
      appliedChars: 38,
      sources: [{
        kind: "file",
        title: "AGENTS.md",
        path: "AGENTS.md",
        chars: 38,
        included: true,
        preview: "Keep chat integration evidence visible.",
        content: "Keep chat integration evidence visible."
      }],
      next: ["/instructions --json", "/setup wizard"]
    }),
    reloadProjectInstructions: () => ({
      protocol: "omega-chat-project-instructions/v0",
      status: "active",
      appliedChars: 38,
      sources: [{
        kind: "file",
        title: "AGENTS.md",
        path: "AGENTS.md",
        chars: 38,
        included: true,
        preview: "Keep chat integration evidence visible.",
        content: "Keep chat integration evidence visible."
      }],
      next: ["/instructions --json", "/setup wizard"]
    }),
    getTurn: () => turn,
    setTurn: (next: number) => { turn = next; },
    getLastAssistantMessage: () => lastAssistantMessage,
    setLastAssistantMessage: (next: string) => { lastAssistantMessage = next; },
    getLastRunOutput: () => lastRunOutput,
    setLastRunOutput: (next: unknown) => { lastRunOutput = next; },
    getLastTraceSink: () => lastTraceSink,
    setLastTraceSink: (next: unknown) => { lastTraceSink = next; },
    getLastCognitionClass: () => lastCognitionClass,
    setLastCognitionClass: (next: unknown) => { lastCognitionClass = next; },
    getLastWorkflowReceipt: () => lastWorkflowReceipt,
    setLastWorkflowReceipt: (next: unknown) => { lastWorkflowReceipt = next; },
    ...(input.readClipboard !== undefined ? { readClipboard: input.readClipboard } : {}),
    getRealtimeAttachment: () => realtimeAttachment,
    setRealtimeAttachment: (next: unknown) => { realtimeAttachment = next; },
    setPendingBackgroundMerge: (next: unknown) => { pendingBackgroundMerge = next; void pendingBackgroundMerge; },
    getWorkflowOverride: () => workflowOverride,
    setWorkflowOverride: (next: ChatWorkflowRouteOverride) => { workflowOverride = next; }
  } as unknown as ChatSlashCompositionInput;
}

function jsonLine(text: string, key: string): unknown {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`{"${key}":`));
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function jsonLineByCommand(text: string, command: string): unknown {
  const line = text.split("\n").find((candidate) => {
    if (!candidate.startsWith("{")) {
      return false;
    }
    try {
      const parsed = JSON.parse(candidate) as { readonly command?: string };
      return parsed.command === command;
    } catch {
      return false;
    }
  });
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

describe("slash commands honour the dispatching command's stop signal (Esc / Ctrl-C / /stop)", () => {
  type RunInputSeen = { readonly input: string; readonly signal?: AbortSignal; readonly history?: readonly Message[] };
  // S5 brief: "if any trips your floor, raise their fixture size" (assertions kept): the opening
  // turn is padded past the floor (the summary request's own overhead), so /compact makes its summary call.
  // brief: "interpret `--keep-recent <n>` as n TURNS" (its `--keep` alias too). The fixture holds one turn, so the /compact
  // cells below fold with `--keep 0`: `--keep 1` kept the reply alone when it counted messages, and keeps the whole turn in turns.
  function foldable(base: ChatSlashCompositionInput): ChatSlashCompositionInput {
    base.history[0] = { role: "user", content: `hello ${"walk me through the parser bridge and its --json details. ".repeat(24).trimEnd()}` };
    return base;
  }
  function withRuntime(
    base: ChatSlashCompositionInput,
    run: (runInput: RunInputSeen) => Promise<{ readonly id: string; readonly content: string }>,
    getSignal?: () => AbortSignal | undefined,
  ): ChatSlashCompositionInput {
    return {
      ...base,
      app: { runtime: { providers: { register: () => undefined }, run: async (_spec: unknown, runInput: RunInputSeen) => run(runInput) } },
      ...(getSignal !== undefined ? { getSignal } : {}),
    } as unknown as ChatSlashCompositionInput;
  }

  it("/compact forwards the stop signal to the summary call and folds NOTHING when stopped", async () => {
    const out = capture();
    const controller = new AbortController();
    const seen: RunInputSeen[] = [];
    const input = withRuntime(foldable(fixtureInput({ out })), async (runInput) => {
      seen.push(runInput);
      controller.abort();
      throw new DOMException("Runtime run aborted.", "AbortError");
    }, () => controller.signal);
    const before = [...input.history];
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal).toBe(controller.signal);
    expect(input.history).toEqual(before);
  });

  it("/compact treats a stop that raced the summary's arrival as a stop: nothing is folded", async () => {
    const out = capture();
    const controller = new AbortController();
    const input = withRuntime(foldable(fixtureInput({ out })), async () => {
      controller.abort(); // the user pressed Esc as the reply landed
      return { id: "run-late", content: "a perfectly good summary" };
    }, () => controller.signal);
    const before = [...input.history];
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    expect(out.text()).toContain("compact: nothing folded — the conversation stays as it was");
    // brief: "rewrite each in user terms or drop it: what was folded (N earlier turns), what stays (last K turns),
    // the size before and after in one plain clause ... No internal names ... field names (summaryUsage, input=)".
    expect(out.text()).toContain("Why: stopped before anything was folded");
    expect(input.history).toEqual(before);
  });

  it("/compact folds an older image turn using a bounded placeholder", async () => {
    const out = capture();
    const input = withRuntime(foldable(fixtureInput({ out })), async (runInput) => {
      const text = runInput.history?.map((message) => String(message.content)).join("\n") ?? "";
      expect(text).toContain("[image:image/png attachment 2 omitted from compacted history]");
      expect(text).not.toContain("AAAA");
      return { id: "run-image-summary", content: "SUMMARY-TEXT" };
    });
    input.history[0] = {
      role: "user",
      content: [{ type: "text", text: "inspect this" }, { type: "image", mimeType: "image/png", data: "A".repeat(100_000) }]
    };
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    expect(input.history.map((message) => String(message.content)).join("\n")).toContain("SUMMARY-TEXT");
  });

  it("/compact refuses to fold an EMPTY summary — the conversation is never replaced by nothing", async () => {
    const out = capture();
    const input = withRuntime(foldable(fixtureInput({ out })), async () => ({ id: "run-empty", content: "  \n " }));
    const before = [...input.history];
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    // brief: "rewrite each in user terms or drop it: what was folded (N earlier turns), what stays (last K turns),
    // the size before and after in one plain clause ... No internal names ... field names (summaryUsage, input=)".
    expect(out.text()).toContain("compact: nothing folded — the conversation stays as it was");
    expect(out.text()).toContain("Why: the summary came back empty");
    expect(input.history).toEqual(before);
  });

  it("invalidates provider context usage only after /compact adopts the rewritten history", async () => {
    const out = capture();
    let invalidations = 0;
    const base = foldable(fixtureInput({ out }));
    const input = withRuntime({ ...base, invalidateContextLedger: () => { invalidations += 1; } }, async () => ({ id: "run-summary", content: "SUMMARY-TEXT" }));
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    expect(invalidations).toBe(1);
  });

  it("/compact --json reports a refusal as a structured receipt, not a generic error", async () => {
    const out = capture();
    const input = withRuntime(foldable(fixtureInput({ out })), async () => ({ id: "run-empty", content: "" }));
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0 --json", runtime.context)).resolves.toBe(true);
    const line = out.text().split("\n").find((candidate) => candidate.startsWith("{\"compact\""));
    expect(line).toBeDefined();
    const receipt = (JSON.parse(line!) as { compact: { status: string; reason?: string; safety: { writesTranscript: boolean } } }).compact;
    expect(receipt.status).toBe("refused");
    expect(receipt.reason).toMatch(/summary came back empty/);
    expect(receipt.safety.writesTranscript).toBe(false);
    expect((receipt as { folded?: unknown }).folded).toBeUndefined();
  });

  it("/compact KEEPS messages that arrived while the summary was being written", async () => {
    const out = capture();
    let history: Message[] = [];
    const input = withRuntime(foldable(fixtureInput({ out })), async () => {
      // A model turn streaming beside /compact appends its reply meanwhile.
      history.push({ role: "assistant", content: "ARRIVED-DURING-SUMMARY" });
      return { id: "run-summary", content: "SUMMARY-TEXT" };
    });
    history = input.history;
    // the folded opening turn is longer than the scripted summary, so the fold shrinks the transcript.
    history[0] = { role: "user", content: `hello ${"walk me through the parser bridge and its --json details. ".repeat(24).trimEnd()}` };
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    // `--keep 0` folds the reply "hi" with its question (see foldable); the message that arrived meanwhile is kept.
    expect(history.map((message) => String(message.content))).toEqual([
      expect.stringContaining("SUMMARY-TEXT"),
      "ARRIVED-DURING-SUMMARY",
    ]);
  });

  it("/compact refuses when the transcript was REWRITTEN while the summary ran (e.g. /clear)", async () => {
    const out = capture();
    let history: Message[] = [];
    const input = withRuntime(foldable(fixtureInput({ out })), async () => {
      history.length = 0;
      history.push({ role: "user", content: "a brand new conversation" });
      return { id: "run-summary", content: "SUMMARY-OF-THE-OLD-ONE" };
    });
    history = input.history;
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 0", runtime.context)).resolves.toBe(true);
    // brief: "rewrite each in user terms or drop it: what was folded (N earlier turns), what stays (last K turns),
    // the size before and after in one plain clause ... No internal names ... field names (summaryUsage, input=)".
    expect(out.text()).toContain("compact: nothing folded — the conversation stays as it was");
    expect(out.text()).toContain("Why: the conversation changed while the summary was being written");
    expect(history).toEqual([{ role: "user", content: "a brand new conversation" }]);
  });

  it("/delegate forwards the stop signal to the sub-agent run", async () => {
    const out = capture();
    const controller = new AbortController();
    const seen: RunInputSeen[] = [];
    const input = withRuntime(fixtureInput({ out }), async (runInput) => {
      seen.push(runInput);
      return { id: "run-delegate", content: "delegated result" };
    }, () => controller.signal);
    const runtime = createChatSlashComposition(input);
    await runtime.registry.dispatch("/delegate researcher inspect the retry flow", runtime.context);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal).toBe(controller.signal);
  });

  it("/plan forwards the stop signal to its model calls and quits at the next step once stopped", async () => {
    const step = (title: string) => ({ title, intent: `Do ${title}.`, risk: "low", reversible: true, reversibility: "Read-only." });
    const threeStepPlan = ["```json", JSON.stringify({ summary: "three steps", steps: [step("one"), step("two"), step("three")] }), "```"].join("\n");
    const out = capture();
    const controller = new AbortController();
    const seen: RunInputSeen[] = [];
    const input = withRuntime(fixtureInput({ out }), async (runInput) => {
      seen.push(runInput);
      if (seen.length === 1) return { id: "run-plan", content: threeStepPlan };
      controller.abort(); // Esc while step 1 runs
      return { id: "run-step", content: "did step one" };
    }, () => controller.signal);
    const runtime = createChatSlashComposition(input);
    await runtime.registry.dispatch("/plan ship the parser", runtime.context);
    expect(seen.length).toBe(2); // the draft + step 1 only — no step ran after the stop
    expect(seen.every((runInput) => runInput.signal === controller.signal)).toBe(true);
    expect(out.text()).toMatch(/aborted at step 2/);
  });

  it("/run forwards the stop signal to the sandboxed process", async () => {
    const out = capture();
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const base = fixtureInput({ out });
    const input = {
      ...base,
      mentionSandbox: {
        ...base.mentionSandbox,
        run: async (command: { readonly signal?: AbortSignal }) => {
          signals.push(command.signal);
          return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
        },
      },
      getSignal: () => controller.signal,
    } as unknown as ChatSlashCompositionInput;
    const runtime = createChatSlashComposition(input);
    await runtime.registry.dispatch("/run echo hi", runtime.context);
    expect(signals).toEqual([controller.signal]);
  });
});

describe("quick-shell slash commands on a surface that disables the line-mode activity spinner (the TUI)", () => {
  function slowSandboxInput(
    out: ReturnType<typeof capture>,
    overrides: Partial<ChatSlashCompositionInput>,
    runs: string[],
  ): ChatSlashCompositionInput {
    const base = fixtureInput({ out });
    return {
      ...base,
      ...overrides,
      mentionSandbox: {
        ...base.mentionSandbox,
        // Long enough for the 120 ms spinner to paint several frames if it were running.
        run: async (command: { readonly command: string }) => {
          runs.push(command.command);
          await new Promise((resolve) => setTimeout(resolve, 400));
          return { exitCode: 0, stdout: "tests passed", stderr: "", timedOut: false };
        },
      },
    } as unknown as ChatSlashCompositionInput;
  }

  it.each(["/run npm test", "/test npm test", "/lint npm run lint", "/git status"])("%s writes its result, never '\\r' spinner frames, into the command output", async (line) => {
    const out = capture();
    const runs: string[] = [];
    const runtime = createChatSlashComposition(slowSandboxInput(out, { isTty: true, activityIndicatorEnabled: false }, runs));
    await runtime.registry.dispatch(line, runtime.context);
    expect(runs).toHaveLength(1); // the process really ran, for long enough to have spun
    expect(out.text()).toContain("tests passed");
    expect(out.text()).not.toContain("\r");
    expect(out.text()).not.toMatch(/running .*sandboxed/);
  });

  it("keeps the spinner for a real terminal that did not disable it (line mode is unchanged)", async () => {
    const out = capture();
    const runs: string[] = [];
    const runtime = createChatSlashComposition(slowSandboxInput(out, { isTty: true }, runs));
    await runtime.registry.dispatch("/run npm test", runtime.context);
    expect(runs).toHaveLength(1);
    expect(out.text()).toContain("\r");
  });
});

describe("Tab completion: line mode and the full-screen terminal complete the same maintainer names (OT-FIX-TUI-1-d)", () => {
  // TUI-B09's single gate: without OMEGA_MAINTAINER=1 neither terminal completes a maintainer
  // command or an alias of one; with it, both complete all of them. Line mode completes from chatSlashCompletionNames
  // (the registry's names, filtered), the full-screen terminal from allSlashCommandNames (its catalog, cached per
  // process, so it is read from a fresh module graph). Each list is compared on the maintainer names only.
  const MAINTAINER_TOKENS = [
    "/release", "/release-notes", "/dogfood", "/readiness", "/progress", "/blockers", "/todos", "/components",
    "/framework", "/platforms", "/ship", "/m1-release", "/release-status", "/tty-check", "/dogfood-tty", "/m1",
    "/daily-driver", "/left", "/remaining", "/todo", "/m1-progress", "/blocked", "/m1-blockers", "/next", "/routes",
    "/wiring", "/compat", "/parity"
  ];

  async function completedMaintainerNames(maintainer: boolean): Promise<{ readonly line: string[]; readonly fullScreen: string[] }> {
    const saved = process.env.OMEGA_MAINTAINER;
    if (maintainer) process.env.OMEGA_MAINTAINER = "1";
    else delete process.env.OMEGA_MAINTAINER;
    try {
      vi.resetModules();
      const tuiSlash = await import("./tui/slash.js");
      const fullScreen = await tuiSlash.allSlashCommandNames();
      const runtime = createChatSlashComposition(fixtureInput({ out: capture() }));
      const maintainerOnly = (names: readonly string[]): string[] =>
        [...new Set(names.map((name) => name.toLowerCase()).filter((name) => MAINTAINER_TOKENS.includes(name)))].sort();
      return { line: maintainerOnly(runtime.completionNames), fullScreen: maintainerOnly(fullScreen) };
    } finally {
      if (saved === undefined) delete process.env.OMEGA_MAINTAINER;
      else process.env.OMEGA_MAINTAINER = saved;
    }
  }

  it("without the variable neither terminal completes one", async () => {
    expect(await completedMaintainerNames(false)).toEqual({ line: [], fullScreen: [] });
  }, 30_000);

  it("with OMEGA_MAINTAINER=1 both complete every one, names and aliases alike", async () => {
    const both = await completedMaintainerNames(true);
    expect(both.line).toEqual([...MAINTAINER_TOKENS].sort());
    expect(both.fullScreen).toEqual(both.line);
  }, 30_000);
});


describe("operator task-tree inspection receipts (SOC-F-TREE-20, SOC-F-TREE-05)", () => {
  const planNodes = [
    { id: "survey", title: "Survey parser", objective: "Read parser", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Read"], expectedEvidence: ["Notes"] },
    { id: "summarize", title: "Summarize parser", objective: "Use survey", role: "integrator", lane: "direct", dependsOn: ["survey"], successCriteria: ["Summarized"], expectedEvidence: ["Summary"] },
  ];
  function operatorFixture(mode: "run" | "drive", settled = false, prior = false) {
    const out = capture();
    const dispatch = {
      ok: true, protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0",
      mode: "tree", task: "Inspect parser", rationale: "Survey before synthesis.",
      waves: [["survey"], ["summarize"]], nodes: planNodes,
    };
    const finalStatus = { nodes: planNodes.map((node) => ({
      ...node, executionLane: node.lane === "researcher" ? "background" : "direct", state: "done",
    })) };
    const result = mode === "run"
      ? { ok: true, protocol: "omega-chat-task-tree-run/v0", dispatch, ...(settled ? { drive: { finalStatus } } : {}) }
      : { ok: true, protocol: "omega-chat-task-tree-drive/v0", finalStatus };
    const input = fixtureInput({
      out,
      ...(prior ? { lastWorkflowReceipt: modelBackedWorkflowReceipt() } : {}),
      tools: [{
        name: mode === "run" ? "run_task_tree" : "drive_task_tree",
        description: "Recorded task-tree result fixture", inputSchema: { type: "object" },
        execute: () => result as unknown as JsonObject,
      }],
    });
    const runtime = createChatSlashComposition({
      ...input,
      sessionStore: { ...input.sessionStore, update: async () => input.sessionRecord },
    });
    const command = mode === "run" ? "/task-tree run Inspect parser" : "/task-tree drive --receipt-id selected-tree";
    return { out, input, runtime, command };
  }

  it.each(["run", "drive"] as const)("points the human %s footer at tree state, not a conversational route", async (mode) => {
    const h = operatorFixture(mode);
    await h.runtime.registry.dispatch(h.command, h.runtime.context);
    expect(h.out.text()).toContain("inspect   /task-tree");
    expect(h.out.text()).not.toContain("/route last");
  });

  it.each([
    { mode: "run", prior: false }, { mode: "drive", prior: false },
    { mode: "run", prior: true }, { mode: "drive", prior: true },
  ] as const)("keeps $mode JSON inspection separate from routing (prior=$prior)", async ({ mode, prior }) => {
    const h = operatorFixture(mode, false, prior);
    const previous = h.input.getLastWorkflowReceipt();
    await h.runtime.registry.dispatch(`${h.command} --json`, h.runtime.context);
    const { taskTree } = jsonLine(h.out.text(), "taskTree") as {
      taskTree: { nextActions: string[]; persistedReceipts?: string[]; result: unknown };
    };
    expect(taskTree.nextActions.join("\n")).not.toContain("/route last");
    expect(taskTree.nextActions.join("\n")).toContain("/task-tree");
    expect(h.input.getLastWorkflowReceipt()).toBe(previous);
    expect(h.runtime.context.pendingTurnInput).toBeUndefined();
    if (mode === "run") {
      expect(taskTree.persistedReceipts).toHaveLength(1);
      const start = h.out.text().length;
      await h.runtime.registry.dispatch(`/task-tree --receipt-id ${taskTree.persistedReceipts![0]} --json`, h.runtime.context);
      expect(h.out.text().slice(start)).toContain('"receiptId"');
      expect(h.out.text().slice(start)).not.toContain('"no_task_tree_receipts"');
    }
  });

  it.each([
    { mode: "run", settled: false }, { mode: "run", settled: true }, { mode: "drive", settled: true },
  ] as const)("shows recorded nodes and edges in human $mode (settled=$settled)", async ({ mode, settled }) => {
    const h = operatorFixture(mode, settled);
    await h.runtime.registry.dispatch(h.command, h.runtime.context);
    const text = h.out.text();
    expect(text).toContain("plan      2 nodes");
    expect(text).toMatch(/node\s+survey.*lane=researcher.*after=none.*Survey parser/);
    expect(text).toMatch(/node\s+summarize.*lane=direct.*after=survey.*Summarize parser/);
    if (settled) expect(text).toMatch(/node\s+survey.*state=done/);
    else expect(text).not.toContain("state=done");
    if (mode === "run") {
      expect(text).toContain("rationale Survey before synthesis.");
      expect(text).toContain("waves     survey -> summarize");
    } else {
      expect(text).not.toContain("rationale");
    }
  });
});

/** `input` with `env` as the io's environment (the Omega home that holds the folder's trust decision). */
function withTrustEnv(input: ChatSlashCompositionInput, env: NodeJS.ProcessEnv): ChatSlashCompositionInput {
  return { ...input, io: { ...input.io, env }, promptIo: { ...input.promptIo, env } } as ChatSlashCompositionInput;
}
describe("chat /compact helper requests carry no known credential (manual and automatic)", () => {
  // Synthetic credential, assembled at runtime; it matches no provider key pattern, so only known-value masking hides it.
  const KEY = ["chat", "synthetic", "c2mask", "credential", "value"].join("-");
  afterEach(() => { resetKnownSecretValuesSourcesForTests(); });
  function leakyInput(out: ReturnType<typeof capture>, extra: Record<string, unknown>): ChatSlashCompositionInput {
    resetKnownSecretValuesSourcesForTests();
    registerKnownSecretValuesSource(() => [KEY]);
    const base = fixtureInput({ out });
    base.history.splice(0, base.history.length,
      // S5 brief: "if any trips your floor, raise their fixture size" (assertions kept).
      { role: "user", content: `read the config file ${"and list each setting it holds for the parser bridge. ".repeat(12).trimEnd()}` },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: ".env" } }] },
      { role: "tool", toolCallId: "call-1", name: "read_file", content: `SERVICE_TOKEN=${KEY}\nDEBUG=1` },
      { role: "assistant", content: "found the settings" },
      { role: "user", content: "thanks" },
      { role: "assistant", content: "you are welcome" });
    return { ...base, ...extra } as unknown as ChatSlashCompositionInput;
  }
  const expectNoKey = (text: string): void => {
    for (const spelling of secretValueSpellingsOf(KEY)) expect(text).not.toContain(spelling);
  };

  it("manual /compact masks a tool result before the transcript reaches the summary run", async () => {
    const out = capture();
    const histories: (readonly Message[] | undefined)[] = [];
    const input = leakyInput(out, {
      app: { runtime: { providers: { register: () => undefined }, run: async (_spec: unknown, runInput: { history?: readonly Message[] }) => {
        histories.push(runInput.history);
        return { id: "run-summary", content: "SUMMARY-TEXT" };
      } } }
    });
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 1", runtime.context)).resolves.toBe(true);
    expect(histories).toHaveLength(1);
    const sent = JSON.stringify(histories[0]);
    expectNoKey(sent);
    expect(sent).toContain("SERVICE_TOKEN=[redacted]");
  });

  it("automatic fold masks a tool result before the helper request is dispatched", async () => {
    const out = capture();
    const requests: ModelRequest[] = [];
    const helper = { id: "fixture-provider", supports: ["text"], async generate(request: ModelRequest) { requests.push(request); return { content: "SUMMARY-TEXT" }; } };
    const input = leakyInput(out, {
      app: { runtime: { providers: { register: () => undefined, get: () => helper }, run: async () => { throw new Error("automatic folds dispatch the helper directly"); } } }
    });
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 1", { ...runtime.context, autoCompactionSignal: new AbortController().signal })).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    const sent = JSON.stringify(requests[0]!.messages);
    expectNoKey(sent);
    expect(sent).toContain("SERVICE_TOKEN=[redacted]");
  });
});

describe("chat automatic fold helper spend reaches /cost and the session budget", () => {
  function foldInput(out: ReturnType<typeof capture>, run: () => Promise<unknown>, usage = { inputTokens: 900, outputTokens: 150 }) {
    const base = fixtureInput({ out });
    base.history.splice(0, base.history.length,
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer ".repeat(40) },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer ".repeat(40) },
      { role: "user", content: "third question" },
      { role: "assistant", content: "third answer" });
    const spend = createChatSessionSpend({ cost: base.sessionCost, getModel: () => "fixture-provider", tokenBudget: 1000 });
    const helper = { id: "fixture-provider", supports: ["text"], async generate() { return { content: "SUMMARY-TEXT", usage }; } };
    const input = { ...base, getSessionSpend: () => spend,
      app: { runtime: { providers: { register: () => undefined, get: () => helper }, run, trace: { record: async () => undefined } } } } as unknown as ChatSlashCompositionInput;
    return { input, spend, cost: base.sessionCost };
  }

  it("adds the automatic fold's helper usage to the session cost /cost prints and to the budget check", async () => {
    const out = capture();
    const { input, spend, cost } = foldInput(out, async () => { throw new Error("automatic folds dispatch the helper directly"); });
    expect(spend.blockReason()).toBeUndefined();
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 1", { ...runtime.context, autoCompactionSignal: new AbortController().signal })).resolves.toBe(true);
    expect({ inputTokens: cost.inputTokens, outputTokens: cost.outputTokens }).toEqual({ inputTokens: 912, outputTokens: 158 });
    expect(spend.blockReason()).toBe(SESSION_TOKEN_BUDGET_REASON);
    expect(spend.settleTurn(undefined).usage).toMatchObject({ inputTokens: 900, outputTokens: 150 });
    await expect(runtime.registry.dispatch("/cost --json", runtime.context)).resolves.toBe(true);
    expect(out.text()).toContain('"inputTokens":912');
  });

  it("adds the helper usage of an automatic fold that is refused after the call", async () => {
    const out = capture();
    const { input, cost } = foldInput(out, async () => { throw new Error("automatic folds dispatch the helper directly"); });
    const refusing = { id: "fixture-provider", supports: ["text"], async generate() { return { content: "", usage: { inputTokens: 900, outputTokens: 0 } }; } };
    (input as unknown as { app: { runtime: { providers: { get: () => unknown } } } }).app.runtime.providers.get = () => refusing;
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 1", { ...runtime.context, autoCompactionSignal: new AbortController().signal })).resolves.toBe(true);
    expect(cost.inputTokens).toBe(912);
  });

  it("adds the usage of a manual /compact to the session cost", async () => {
    const out = capture();
    const { input, cost } = foldInput(out, async () => ({ id: "run-summary", traceId: "trace-summary", content: "SUMMARY-TEXT", usage: { inputTokens: 900, outputTokens: 150 } }));
    const runtime = createChatSlashComposition(input);
    await expect(runtime.registry.dispatch("/compact --keep 1", runtime.context)).resolves.toBe(true);
    expect({ inputTokens: cost.inputTokens, outputTokens: cost.outputTokens }).toEqual({ inputTokens: 912, outputTokens: 158 });
  });
});

describe("/compact --keep-recent <n> keeps whole turns, tool rows included", () => {
  // Five turns; turn four calls a tool, so its rows are the question, the call, the tool result and the answer.
  function toolTurnsInput(out: ReturnType<typeof capture>): ChatSlashCompositionInput {
    const base = fixtureInput({ out });
    base.history.splice(0, base.history.length,
      { role: "user", content: "question one" }, { role: "assistant", content: "answer one" },
      { role: "user", content: "question two" }, { role: "assistant", content: "answer two" },
      { role: "user", content: "question three" }, { role: "assistant", content: "answer three" },
      { role: "user", content: "question four" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-4", name: "read_file", arguments: { path: "notes.md" } }] },
      { role: "tool", toolCallId: "call-4", name: "read_file", content: "synthetic notes" },
      { role: "assistant", content: "answer four" },
      { role: "user", content: "question five" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-5", name: "read_file", arguments: { path: "plan.md" } }] },
      { role: "tool", toolCallId: "call-5", name: "read_file", content: "synthetic plan" },
      { role: "assistant", content: "answer five" });
    return base;
  }
  type PlanReceipt = { compact: { status: string; request: { keepRecent: number }; plan: Record<string, number> } };

  it("--keep-recent 2 keeps turns four and five whole: the cut is on a question, not inside a tool exchange", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(toolTurnsInput(out));
    await expect(runtime.registry.dispatch("/compact --dry-run --keep-recent 2 --json", runtime.context)).resolves.toBe(true);
    const receipt = (jsonLine(out.text(), "compact") as PlanReceipt).compact;
    expect(receipt.status).toBe("planned");
    expect(receipt.request.keepRecent).toBe(2);
    expect(receipt.plan).toEqual(expect.objectContaining({ totalMessages: 14, summarizeMessages: 6, keepMessages: 8, summarizeTurns: 3, keepTurns: 2 }));
  });

  it("--keep 1, the alias, keeps the last turn with its tool call and result", async () => {
    const out = capture();
    const runtime = createChatSlashComposition(toolTurnsInput(out));
    await expect(runtime.registry.dispatch("/compact --dry-run --keep 1 --json", runtime.context)).resolves.toBe(true);
    const receipt = (jsonLine(out.text(), "compact") as PlanReceipt).compact;
    expect(receipt.plan).toEqual(expect.objectContaining({ summarizeMessages: 10, keepMessages: 4, summarizeTurns: 4, keepTurns: 1 }));
  });
});

describe("/btw in the chat composition", () => {
  it("runs one side turn on a copy of the history, counts its spend, and saves nothing to the session", async () => {
    const out = capture();
    const base = fixtureInput({ out });
    const spend = createChatSessionSpend({ cost: base.sessionCost, getModel: () => "fixture-provider" });
    const calls: Array<{ spec: AgentSpec; input: string; history: unknown; options: unknown }> = [];
    const saves: unknown[] = [];
    const run = async (spec: AgentSpec, runInput: { input: string; history?: unknown }, options: unknown) => {
      calls.push({ spec, input: runInput.input, history: runInput.history, options });
      return { id: "run-side", content: "A side answer.", usage: { inputTokens: 40, outputTokens: 10 } };
    };
    const input = {
      ...base,
      tools: [
        { name: "read_file", description: "read", inputSchema: {}, annotations: { readOnly: true }, execute: async () => ({ content: "" }) },
        { name: "write_file", description: "write", inputSchema: {}, annotations: { readOnly: false }, execute: async () => ({ content: "" }) }
      ],
      getSessionSpend: () => spend,
      sessionStore: { ...base.sessionStore, save: async (record: unknown) => { saves.push(record); } },
      app: { runtime: { providers: { register: () => undefined }, run } }
    } as unknown as ChatSlashCompositionInput;
    const historyBefore = structuredClone(input.history);
    const runtime = createChatSlashComposition(input);

    await expect(runtime.registry.dispatch("/btw what did you just change? --json", runtime.context)).resolves.toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: "what did you just change?",
      history: historyBefore,
      spec: { tools: ["read_file"], handoffs: [] },
      options: { strictToolAllowlist: true, suppressEmbodimentEpisodeWrites: true, suppressAdaptiveToolObservations: true }
    });
    expect(runtime.context.pendingTurnInput).toBeUndefined();
    expect(input.history).toEqual(historyBefore);
    expect(saves).toEqual([]);
    expect({ inputTokens: base.sessionCost.inputTokens, outputTokens: base.sessionCost.outputTokens }).toEqual({ inputTokens: 52, outputTokens: 18 });
    expect(jsonLine(out.text(), "sideAnswer")).toMatchObject({ sideAnswer: { answer: "A side answer.", addedToHistory: false, readOnlyTools: ["read_file"] } });
  });
});
