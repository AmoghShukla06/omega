/**
 * forge-tool — exposes the MID-TASK TOOL-FORGE organ as a TOOL the model can CALL.
 *
 * The deep forge loop (`tool-forge-loop.ts`) and its runtime glue (`runtime-tool-forge.ts`,
 * `RuntimeToolForge`) already let the agent write a helper's code, run its self-tests out-of-band,
 * diagnose+revise on failure, and ADOPT it into a live registry IFF the tests pass. What was missing
 * is a CALLABLE surface: a `ToolDefinition` the model can invoke mid-turn ("I have no tool for X —
 * forge one"). This module is that wrapper, nothing more.
 *
 * It is pure orchestration over the already-built engine:
 *   - it does NOT reimplement the loop — it calls `options.forge.forge({ capability, reason, turn })`;
 *   - it holds no model/codegen calls (those live only in the injected `IterativeCodegenPort` the
 *     engine was constructed with);
 *   - it is fail-CLOSED: an empty capability, a thrown engine error, or a forge with nothing to test
 *     (forge-failure.ts) is a structured `{ ok:false, ... }` result — `execute` NEVER throws — and
 *     every message gives the forge's own reason, never a guess.
 *
 * DEFAULT-OFF: the factory REQUIRES an injected `RuntimeToolForge`. Absent one, callers simply do not
 * build this tool, so a runtime that never wires a forge engine is byte-identical to today.
 * Deterministic: no Date.now / Math.random / I/O here; `turn:0` is passed verbatim (runtime-tool-forge.ts).
 *
 * GOVERNANCE: the tool is marked NON-readOnly with `risk:"moderate"` — forging WRITES + TESTS code,
 * so the runtime must treat it as a mutating, approval-eligible action, never as a free read.
 */

import { isForgeFailureError } from "./forge-failure.js"; import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { guardForgeNames } from "./forge-name-guard.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import type { JsonValue, ToolDefinition } from "./types.js";

export const OMEGA_FORGE_TOOL_PROTOCOL = "omega-forge-tool/v0" as const;

/** The reserved name the model uses to invoke the forge component. */
export const FORGE_TOOL_NAME = "forge_tool" as const;

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface ForgeToolOptions {
  /** The forge engine (already wired with a codegen port). REQUIRED — absent ⇒ caller does not build the tool. */
  readonly forge: RuntimeToolForge;
}

/**
 * The structured result the tool returns to the model. A discriminated, machine-readable shape so the
 * model can branch on `adopted` (the tool is now callable) vs a fail-closed `ok:false` rejection.
 */
export interface ForgeToolResult {
  /** True when the forge ran, even if it adopted nothing (a step that threw included); false when it had nothing to test (`error`) or the call was rejected (no `capability`, or `forge()` threw). */
  readonly ok: boolean;
  /** True IFF at least one test ran and all passed, the signature gate held, and the tool was registered this call. */
  readonly adopted: boolean;
  /** How many forge attempts the engine has spent this run (cost-cap visibility). */
  readonly forgesUsed: number;
  /** A ready-to-inject next-turn hint when a tool was adopted (else absent). */
  readonly hint?: string;
  /** The forge failed with nothing to test: `"ForgeCodegenUnparseableError"` or `"ForgeNoTestsError"`. */
  readonly error?: string;
  /** Human-readable summary of the outcome (always present — the model's primary read), with the forge's reason. */
  readonly message: string; /** the final tool name: registered under it when `adopted` (call it by this name), or the name refused. */ readonly name?: string; /** the forge refused the call for its name, before the writer was asked (`ToolForgeResult.refused`). */ readonly refused?: ForgeToolNameRefusalKind;
}

// Input shape (what the model passes) ----------------------------------------

interface ForgeToolInput {
  readonly capability?: unknown;
  readonly reason?: unknown;
}

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    capability: {
      type: "string",
      description:
        "The missing capability to forge a tool for — a short, parameterized verb phrase (e.g. \"parse a CSV row into fields\"). Required."
    },
    reason: {
      type: "string",
      description: "Why the existing toolbox does not cover this — feeds the codegen as context."
    }
  },
  required: ["capability"]
} as const;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Returns a `ToolDefinition` named "forge_tool" the agent can call to forge a new helper tool
 * mid-task. The tool delegates to the injected `RuntimeToolForge` and reports a structured result.
 * Never throws out of `execute` — any failure becomes `{ ok:false, message }`.
 */
export function createForgeTool(options: ForgeToolOptions): ToolDefinition {
  // Guard the unwrapped engine against its own registered names. Keep supplied forge
  // wrappers authoritative: the runtime's registry-aware guard must say "name taken"
  // when another tool holds the name, rather than our saying "already available".
  const engine = options.forge.forge === RuntimeToolForge.prototype.forge
    ? guardForgeNames(options.forge, { get: () => undefined })
    : options.forge;
  return {
    name: FORGE_TOOL_NAME,
    description:
      "Forge a NEW helper tool for a capability your current toolbox does not cover: it writes the " +
      "tool's code, runs the tool's self-tests out-of-band, revises on failure, and ADOPTS it into " +
      "your live toolset only if its tests pass. Use it when you are stuck for lack of a tool, not to " +
      "retry an existing one. If adopted, the new tool becomes callable this turn.",
    inputSchema: INPUT_SCHEMA as unknown as JsonValue as Record<string, JsonValue>,
    annotations: withBuiltInToolIdentity(FORGE_TOOL_NAME, { // Omega's own tool; never read-only
      // Forging WRITES + TESTS code — it is NOT read-only, so the runtime treats it as mutating /
      // approval-eligible (never silently fanned out as a free read). `"medium"` is the codebase's
      // canonical `ToolRiskLevel` for moderate risk (the spec's "moderate" intent — the type only
      // admits low|medium|high|critical).
      readOnly: false,
      risk: "medium",
      title: "Forge a tool"
    }),
    async execute(rawInput): Promise<JsonValue> {
      const input = (rawInput ?? {}) as ForgeToolInput;
      const capability = typeof input.capability === "string" ? input.capability.trim() : "";
      const reason = typeof input.reason === "string" ? input.reason : "";

      // FAIL-CLOSED: no capability ⇒ do not call the engine (its budget stays untouched).
      if (capability.length === 0) {
        return toJson({
          ok: false,
          adopted: false,
          forgesUsed: engine.forgesUsed,
          message: "forge_tool: 'capability' is required"
        });
      }

      let result: ForgeToolResult;
      try {
        const forged = await engine.forge({ capability, reason, turn: 0 });
        const failed = isForgeFailureError(forged.error); // nothing to test: the forge FAILED (ok:false), it did not just decline
        result = {
          ok: !failed, adopted: forged.adopted,
          forgesUsed: forged.forgesUsed,
          ...(forged.hint !== undefined ? { hint: forged.hint } : {}), ...(failed ? { error: forged.error.name } : {}), ...(forged.toolName !== undefined ? { name: forged.toolName } : {}), ...(forged.refused !== undefined ? { refused: forged.refused } : {}),
          message: forged.adopted // one outcome: adopted means registered under `name`; a clean name's message is unchanged
            ? `forge_tool: forged + adopted a tool for "${capability}"${forged.toolName !== undefined && forged.toolName !== capability ? `, registered as "${forged.toolName}"; call it by that name` : ""} (now callable this turn).`
            : `forge_tool${failed ? " failed" : `: ran for "${capability}" but did not adopt a tool`}: ${forged.reason ?? "the forge gave no reason"}.`
        };
      } catch (err) {
        // Fail-soft: forging is best-effort — an engine error must never throw out of execute().
        result = {
          ok: false,
          adopted: false,
          forgesUsed: engine.forgesUsed,
          message: `forge_tool failed: ${err instanceof Error ? err.message : String(err)}`
        };
      }
      return toJson(result);
    }
  };
}

// ---------------------------------------------------------------------------
// improve_tool — the SELF-HEAL meta-tool (repair-or-retire bad forged tools)
// ---------------------------------------------------------------------------

/** The reserved name the model uses to trigger a self-heal pass over unhealthy forged tools. */
export const IMPROVE_TOOL_NAME = "improve_tool" as const;

const IMPROVE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    reason: {
      type: "string",
      description:
        "Optional: why you are asking to improve your tools now (telemetry only — the pass acts on measured runtime health, not on this text)."
    }
  },
  required: []
} as const;

/**
 * Returns a `ToolDefinition` named "improve_tool" the agent can call to run one SELF-HEAL pass: tools that
 * have gone bad in real use (high empty/error rate) are re-forged (repaired) and, if unrepairable after the
 * configured attempts, RETIRED. Mirrors `createForgeTool`'s shape: delegates to the injected engine,
 * fail-closed, never throws out of `execute`. The repair/retire behavior is itself gated by the engine's
 * `selfHeal` flag (default-OFF) — when off, this reports the unhealthy set without modifying anything.
 */
export function createImproveTool(options: ForgeToolOptions): ToolDefinition {
  const engine = options.forge;
  return {
    name: IMPROVE_TOOL_NAME,
    description:
      "Improve your OWN forged tools: run a self-heal pass that re-forges tools which keep returning empty " +
      "or erroring in real use, and retires the ones that can't be fixed. Use it when a tool you built is " +
      "misbehaving. Acts on measured runtime health, not on a tool name you pass.",
    inputSchema: IMPROVE_INPUT_SCHEMA as unknown as JsonValue as Record<string, JsonValue>,
    annotations: withBuiltInToolIdentity(IMPROVE_TOOL_NAME, { // Omega's own tool; never read-only
      // Re-forges + retires tools — a mutating, approval-eligible action, never a free read.
      readOnly: false,
      risk: "medium",
      title: "Improve tools"
    }),
    async execute(): Promise<JsonValue> {
      try {
        const unhealthyBefore = engine.unhealthyTools().map((r) => r.name);
        const pass = await engine.runHealthPass();
        const acted = pass.repaired.length + pass.retired.length;
        const failed = (pass.failed ?? []).map((f) => `repair of ${f.name} failed: ${f.reason}`).join("; "); // each with the forge's reason
        const notTried = notRepairedNames(pass); // skipped with no repair run: no saved record, or a retired one
        return {
          ok: true, unhealthy: unhealthyBefore,
          repaired: pass.repaired, retired: pass.retired,
          skipped: pass.skipped, ...(failed.length > 0 ? { failed: pass.failed } : {}),
          message:
            acted > 0 || failed.length > 0
              ? `improve_tool: repaired [${pass.repaired.join(", ")}], retired [${pass.retired.join(", ")}]${failed.length > 0 ? `; ${failed}; a tool whose repair failed keeps its previous version` : ""}${notTried.length > 0 ? `; ${notRepairedClause(notTried)}, so no repair ran` : ""}.`
              : unhealthyBefore.length > 0
                ? `improve_tool: ${unhealthyBefore.length} unhealthy tool(s) [${unhealthyBefore.join(", ")}] — none was repaired${notTried.length > 0 ? `, because ${notRepairedClause(notTried)}` : " (self-heal is off, or the forge has no store)"}; nothing changed.`
                : "improve_tool: no unhealthy tools to improve."
        } as JsonValue;
      } catch (err) {
        return {
          ok: false,
          message: `improve_tool failed: ${err instanceof Error ? err.message : String(err)}`
        } as JsonValue;
      }
    }
  };
}

/**
 * A small helper for callers/tests: did this forge result adopt a tool? Defensive — accepts the raw
 * `JsonValue` the tool returns and reads `adopted` without assuming the full shape.
 */
export function isAdoptedForge(result: JsonValue): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    !Array.isArray(result) &&
    (result as { adopted?: unknown }).adopted === true
  );
}

// ---------------------------------------------------------------------------
// Internal — coerce the result interface into a plain JsonValue (exactOptionalPropertyTypes-safe).
// ---------------------------------------------------------------------------

function toJson(result: ForgeToolResult): JsonValue {
  return {
    ok: result.ok,
    adopted: result.adopted,
    forgesUsed: result.forgesUsed,
    ...(result.hint !== undefined ? { hint: result.hint } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    message: result.message, ...(result.name !== undefined ? { name: result.name } : {}), ...(result.refused !== undefined ? { refused: result.refused } : {})
  };
}

/** The names a health pass skipped with no repair run: each has no saved record, or a retired one. */
function notRepairedNames(pass: { readonly skipped: readonly string[]; readonly failed?: readonly { readonly name: string }[] }): string[] {
  const tried = new Set((pass.failed ?? []).map((f) => f.name));
  return pass.skipped.filter((name) => !tried.has(name));
}

/** "[a] is retired or has no saved record", for one name or several. */
function notRepairedClause(names: readonly string[]): string {
  return `[${names.join(", ")}] ${names.length === 1 ? "is retired or has" : "are retired or have"} no saved record`;
}
// the typed name refusal. At the end so that no line above it moves (the docs cite this file by line number).
import type { ForgeToolNameRefusalKind } from "./forge-tool-name.js";
