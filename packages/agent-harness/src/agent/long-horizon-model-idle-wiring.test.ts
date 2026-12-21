// The two places the harness resolves a provider itself pass the long-horizon idle limit: createHarnessAgent (by
// profile) and createOmegaAgent (`omega agents`). resolveModelProvider is spied, not replaced, so each call still
// builds a real provider; no model call is made.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider.js")>();
  return { ...actual, resolveModelProvider: vi.fn(actual.resolveModelProvider) };
});

import { createOmegaAgent } from "../agents/create.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, longHorizonProfile } from "./profiles.js";
import { resolveModelProvider } from "./provider.js";

const resolved = vi.mocked(resolveModelProvider);
const roots: string[] = [];
afterEach(() => {
  resolved.mockClear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("long-horizon idle limit at the harness's own provider resolution", () => {
  it("createHarnessAgent on long-horizon-v1 resolves an openai: spec with timeoutMs 900,000", () => {
    createHarnessAgent({ profile: longHorizonProfile(), model: "openai:gpt-4o-mini", apiKey: "unit-fixture", env: {}, sandboxKind: "local" });
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved.mock.calls[0]![1]).toMatchObject({ timeoutMs: 900_000 });
  });

  it("createHarnessAgent on lean resolves an openai: spec with timeoutMs 900,000 (long-run default)", () => {
    createHarnessAgent({ profile: leanProfile(), model: "openai:gpt-4o-mini", apiKey: "unit-fixture", env: {}, sandboxKind: "local" });
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved.mock.calls[0]![1]).toMatchObject({ timeoutMs: 900_000 });
  });

  it("createOmegaAgent (omega agents) resolves an openai: spec with timeoutMs 900,000", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-agents-idle-"));
    roots.push(root);
    const handle = await createOmegaAgent({ model: "openai:gpt-4o-mini", env: { OPENAI_API_KEY: "unit-fixture" }, workspaceRoot: root, persistence: "ephemeral" });
    try {
      expect(resolved).toHaveBeenCalledTimes(1);
      expect(resolved.mock.calls[0]![1]).toMatchObject({ timeoutMs: 900_000 });
    } finally {
      await handle.close();
    }
  });
});
