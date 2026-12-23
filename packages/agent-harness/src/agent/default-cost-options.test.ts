// The cost options are on for a built agent unless the profile or the caller opts out:
//   toolLoading "deferred", organs.sideCallCaching, compactTurnHints, contextOverflowRefillFraction 0.5, cacheSafeOverflowTrim.
// An explicit value wins, and each opt-out sends the request bytes of an agent built with these options off.
// Fixture providers only, never live inference.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, createRetryingModelProvider, withVendorToolChoiceNoneRecovery, type ModelProvider } from "@omega/core";
import * as profiles from "./profiles.js";
import { alphaParityProfile, fullProfile, leanProfile, longHorizonProfile, longHorizonV2Profile, societyProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildOrgans } from "./organs.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

type Body = { readonly [key: string]: unknown };
type Tool = { readonly name?: string; readonly type?: string; readonly defer_loading?: boolean };

const roots: string[] = [];
const workdir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-default-cost-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RARELY_USED = ["extract_pdf", "extract_spreadsheet", "file_move", "file_delete"];
const OFF: Partial<HarnessProfile> = { toolLoading: "eager", compactTurnHints: false, contextOverflowRefillFraction: 0.75, cacheSafeOverflowTrim: false };

/** The cost options as a built agent resolves them; the helper is read off the module so a missing export fails the test, not the import. */
const resolved = (profile: HarnessProfile): Record<string, unknown> =>
  (profiles as unknown as { resolveCostOptions?: (profile: HarnessProfile) => Record<string, unknown> }).resolveCostOptions!(profile);

const hide = (wrapped: ModelProvider): ModelProvider => new Proxy(wrapped, {
  get(target, property) {
    if (property === "stream") return undefined;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
  has: (target, property) => property !== "stream" && Reflect.has(target, property)
}) as ModelProvider;

function route(baseUrl?: string) {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    if (((body["tools"] ?? []) as Tool[]).some((tool) => tool.name === "file_read")) main.push(body);
    return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20 } });
  }) as unknown as typeof fetch;
  const inner = new AnthropicMessagesProvider({ id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl, ...(baseUrl !== undefined ? { baseUrl } : {}) });
  return { main, provider: hide(createRetryingModelProvider(withVendorToolChoiceNoneRecovery("anthropic", inner))) };
}

async function firstRequest(profile: HarnessProfile, baseUrl?: string): Promise<Body> {
  const { main, provider } = route(baseUrl);
  const result = await createHarnessAgent({ profile, provider, env: {}, sandboxKind: "local" }).runTask({ taskId: "default-cost", goal: "Reply Done.", workdir: workdir() });
  expect(result.status).toBe("completed");
  return main[0]!;
}

const fingerprint = (profile: HarnessProfile): string => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;

describe("default cost options: the resolved line", () => {
  it("every built-in profile resolves to deferred tools, side-call caching, compact hints, refill 0.5 and the cache-safe trim", () => {
    const made = [fullProfile(), longHorizonProfile(), longHorizonV2Profile(), societyProfile(), leanProfile(), alphaParityProfile()];
    for (const profile of made) {
      expect(resolved(profile), profile.id).toEqual({
        toolLoading: "deferred", sideCallCaching: true, compactTurnHints: true, contextOverflowRefillFraction: 0.5, cacheSafeOverflowTrim: true
      });
    }
  });

  it("an explicit value wins, option by option", () => {
    expect(resolved(fullProfile({ toolLoading: "eager" }))["toolLoading"]).toBe("eager");
    expect(resolved(fullProfile({ compactTurnHints: false }))["compactTurnHints"]).toBe(false);
    expect(resolved(fullProfile({ contextOverflowRefillFraction: 0.6 }))["contextOverflowRefillFraction"]).toBe(0.6);
    expect(resolved(fullProfile({ cacheSafeOverflowTrim: false }))["cacheSafeOverflowTrim"]).toBe(false);
    expect(resolved(fullProfile({ organs: { ...fullProfile().organs, sideCallCaching: false } }))["sideCallCaching"]).toBe(false);
  });

  it("the profile fingerprint carries the resolved options, so an opt-out moves it and spelling the default does not", () => {
    const plain = fingerprint(longHorizonV2Profile());
    expect(fingerprint(longHorizonV2Profile({ toolLoading: "deferred", compactTurnHints: true, contextOverflowRefillFraction: 0.5, cacheSafeOverflowTrim: true }))).toBe(plain);
    for (const off of [{ toolLoading: "eager" }, { compactTurnHints: false }, { contextOverflowRefillFraction: 0.75 }, { cacheSafeOverflowTrim: false }] as const) {
      expect(fingerprint(longHorizonV2Profile(off)), JSON.stringify(off)).not.toBe(plain);
    }
  });
});

describe("default cost options: the first request", () => {
  it("a default-built agent on the kit route defers the four rarely-used built-ins and carries one tool_search", async () => {
    const tools = ((await firstRequest(longHorizonV2Profile({ webSearch: false }), "https://relay.example.test/slot-1"))["tools"] ?? []) as Tool[];
    const names = tools.map((tool) => tool.name);
    for (const name of RARELY_USED) expect(names, name).not.toContain(name);
    expect(tools.filter((tool) => tool.name === "tool_search")).toHaveLength(1);
  });

  it("a default-built agent on a direct Anthropic route marks the four rarely-used built-ins defer_loading", async () => {
    const tools = ((await firstRequest(longHorizonV2Profile({ webSearch: false })))["tools"] ?? []) as Tool[];
    const deferred = tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name);
    for (const name of RARELY_USED) expect(deferred, name).toContain(name);
  });

  it("toolLoading eager restores the full tool list with no defer_loading and no tool search tool", async () => {
    for (const baseUrl of [undefined, "https://relay.example.test/slot-1"]) {
      const body = await firstRequest(longHorizonV2Profile({ webSearch: false, toolLoading: "eager" }), baseUrl);
      const text = JSON.stringify(body);
      expect(text).not.toContain("defer_loading");
      expect(text).not.toContain("tool_search_tool");
      const names = ((body["tools"] ?? []) as Tool[]).map((tool) => tool.name);
      for (const name of RARELY_USED) expect(names, name).toContain(name);
    }
  });

  it("every opt-out together sends the request bytes pinned from an agent built with these options off", async () => {
    // Captured from the build before the defaults flipped, where an absent option meant off.
    // Re-pinned with the background shell job tools added: shell_output and shell_kill, and shell's background and wallClockMs.
    // Re-pinned with file_write's overwrite input, shell's timeoutMs description and file_read's outline note.
    // Re-pinned when shell and terminal_exec began to describe their line as a POSIX shell line (bash or zsh).
    // Re-pinned again for file_write's append mode, the only change: its longer description, the `mode` property
    // (overwrite | append) and `idempotent: false`.
    // Re-pinned when the shell tool began to name the shell that runs the line: bash, or the one OMEGA_SHELL names.
    vi.stubEnv("OMEGA_SHELL", undefined);
    const body = await firstRequest(longHorizonV2Profile({ webSearch: false, ...OFF, organs: { ...longHorizonV2Profile().organs, sideCallCaching: false } }), "https://relay.example.test/slot-1");
    expect(createHash("sha256").update(JSON.stringify(body)).digest("hex")).toBe("2e3ddf5b650784e4b368f4ec5b9d1eb265db270bf89ccc7583ed35a336eb2ce6");
  });
});

describe("default cost options: organ side calls", () => {
  const sideCallBodies = async (sideCallCaching?: boolean): Promise<Body[]> => {
    const bodies: Body[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Body);
      return Response.json({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "VERDICT: CORRECT" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } });
    };
    const provider = new AnthropicMessagesProvider({ id: "fixture-route", model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", fetch: fetchImpl, authMode: "apiKey", token: () => "fixture", maxTokens: 32000 });
    Object.defineProperty(provider, "stream", { value: undefined });
    const base = fullProfile().organs;
    const organs = buildOrgans({ provider, organs: sideCallCaching === undefined ? base : { ...base, sideCallCaching }, env: {} });
    const config = organs.adversarialVerify!;
    if (!("verifier" in config)) throw new Error("Expected the default model skeptic");
    await config.verifier.verify({ task: "Fix the bound", claimedSolution: "Fixed it.", evidence: "tests passed" });
    return bodies;
  };

  it("a default side call carries a cache mark and the right-sized allowance", async () => {
    const bodies = await sideCallBodies();
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies[0])).toContain('"cache_control"');
    expect(bodies[0]!["max_tokens"]).toBe(4096);
  });

  it("sideCallCaching false sends no cache mark and the parity allowance", async () => {
    const bodies = await sideCallBodies(false);
    expect(JSON.stringify(bodies[0])).not.toContain('"cache_control"');
    expect(bodies[0]!["max_tokens"]).toBe(16384);
  });
});
