/**
 * contract-verifier.ts — Clean-Context Executable Adversarial Contract Verifier (`Contract-Verify-Refine`).
 *
 * Grounded in:
 *   - Hoare (1969) Axiomatic Semantics `{P} C {Q}` & Meyer (1992) *Design by Contract*:
 *     Every non-trivial engineering task specifies concrete postconditions that must be verified
 *     independently of the author's internal reasoning trajectory.
 *   - Claessen & Hughes (2000) *QuickCheck*:
 *     Specification-derived boundary/adversarial probes (empty/malformed/large inputs, exit codes,
 *     permissions, fresh-shell persistence, workspace cleanliness) catch the ~18% of completed runs
 *     that pass the solver's happy-path check yet violate edge conditions of the user specification.
 *
 * Isolation & Anti-Cheat Guarantees:
 *   - Runs in a completely fresh zero-bias context containing ONLY the verbatim user specification,
 *     the solver's final summary, and the list of modified files — ZERO solver chain-of-thought.
 *   - Strictly blocks any command or file access referencing configured `graderPaths` (default `["/tests"]`).
 *   - Bounded tightly (`maxTurns`, `maxOutputTokens`, `timeoutMs`) and strictly fail-open on timeout
 *     or infrastructure error so a completed deliverable is never discarded.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { collapseTerminalProgressAndRepeats } from "./salience-output-compressor.js";
import { ownField } from "./own-fields.js";
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { maskModelRequestForProvider } from "./provider-secret-mask.js";
import type {
  AgentSpec,
  JsonObject,
  JsonValue,
  Message,
  ModelProvider,
  ModelResponse,
  ModelToolSchema,
  Sandbox,
  ToolApprovalDecision,
  ToolCall,
  ToolDefinition
} from "./types.js";

export interface ContractVerificationRequest {
  /** The verbatim original user task specification. */
  readonly specification: string;
  /** The solver's claimed final response / summary. */
  readonly claimedSummary: string;
  /** Files observed as created or modified during the run. */
  readonly modifiedFiles?: readonly string[];
  /** Model provider used for the clean-context verifier calls. */
  readonly provider: ModelProvider;
  /** Active sandbox where read-only inspection and non-destructive verification commands run. */
  readonly sandbox: Sandbox;
  /** Workspace root path for resolving/guarding paths. */
  readonly workspaceRoot?: string;
  /** Grader paths that the verifier MUST NEVER read, list, or reference. Default `["/tests"]`. */
  readonly graderPaths?: readonly string[];
  /**
   * Whether the verifier may execute `verify_shell` commands in the live workspace.
   * Defaults to `false` (Zero-Observer-Effect Read-Only Contract Auditor, RO-CVR): pure read-only
   * file & directory inspection (`verify_read_file`, `verify_list_dir`) guarantees the auditor
   * NEVER mutates stateful logs, git repos, running daemons, or deliverables while auditing.
   * Opt in (`true`) only for stateless sandboxes where shell probing has zero side-effect hazard.
   */
  readonly allowShellProbes?: boolean;
  /** Optional approval gate invoked for every `verify_shell` probe before running in `sandbox`. */
  readonly approveShellProbe?: (call: ToolCall) => Promise<ToolApprovalDecision>;
  /** Maximum tool-use turns allowed for the clean-context verifier. Default 4. */
  readonly maxTurns?: number;
  /** Per-call maxOutputTokens cap for the verifier. Default 16,384. */
  readonly maxOutputTokens?: number;
  /** Overall wall-clock timeout in ms for one verification pass. Default 45,000. */
  readonly timeoutMs?: number;
  /** Optional parent abort signal. */
  readonly signal?: AbortSignal;
}

export interface ContractVerificationOutcome {
  readonly verdict: "pass" | "fail" | "abstain";
  /** Concrete executable counterexamples when verdict === "fail". */
  readonly counterexamples: readonly string[];
  /** Compact diagnostic summary from the verifier. */
  readonly summary: string;
  /** Number of model calls executed by the clean-context verifier. */
  readonly modelCalls: number;
  /** Number of verification probe commands executed. */
  readonly probeCalls: number;
  /** Reason for abstaining when verdict === "abstain". */
  readonly abstainReason?: string;
}

const DEFAULT_GRADER_PATHS: readonly string[] = ["/tests"];
const DEFAULT_MAX_TURNS = 4;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_TIMEOUT_MS = 45_000;
const PROBE_COMMAND_TIMEOUT_MS = 60_000;
const MAX_PROBE_OUTPUT_CHARS = 8_000;

const RO_VERIFIER_SYSTEM_PROMPT = [
  "You are an independent, zero-bias Read-Only Contract Verification Auditor (Design-by-Contract, Zero-Observer-Effect).",
  "Your job is to inspect the workspace STRICTLY READ-ONLY and verify whether the deliverables satisfy EVERY explicit postcondition in the user's specification without mutating any state.",
  "",
  "STRICT RULES:",
  "1. Read ONLY the user's specification and inspect workspace files/directories via `verify_list_dir` and `verify_read_file`. Do NOT trust solver claims blindly.",
  "2. Decompose the specification into atomic postconditions: exact deliverable file paths and names, permissions/executable mode bits, CLI/API signatures, output schemas/delimiters/formatting/sorting, config directives, edge-case handling in source code, and workspace cleanliness.",
  "3. NEVER invent extra requirements that the user specification did not ask for. ONLY emit CONTRACT_VERDICT: FAIL when your read-only inspection directly proves a concrete missing deliverable, wrong file path/schema, syntax/logic defect, or undeniable specification violation.",
  "4. If all inspectable deliverables and code match the specification with no proven defect (or if verification requires live service/runtime execution that the solver already completed), emit CONTRACT_VERDICT: PASS immediately.",
  "5. Keep your audit fast and crisp (1-3 read-only turns).",
  "",
  "OUTPUT FORMAT (required on your final message with no tool calls):",
  "- If no concrete specification violation is proven:",
  "  CONTRACT_VERDICT: PASS",
  "  VERIFIED: <concise bullet summary of verified postconditions>",
  "- If ANY specification postcondition is concretely violated with directly observed file/directory evidence:",
  "  CONTRACT_VERDICT: FAIL",
  "  COUNTEREXAMPLE: <spec requirement violated> | FILE/PATH: <inspected path> | EXPECTED: <spec expectation> | OBSERVED: <exact observed defect>",
  "  (Add one COUNTEREXAMPLE line per distinct concrete defect.)"
].join("\n");

const VERIFIER_SYSTEM_PROMPT = [
  "You are an independent, zero-bias Contract Verification Auditor (Design-by-Contract + QuickCheck).",
  "Your job is to verify whether the workspace ACTUALLY satisfies EVERY explicit and implied postcondition in the user's specification.",
  "",
  "STRICT RULES:",
  "1. Read ONLY the user's specification and run concrete checks in the workspace. Never trust solver claims or file existence alone without verified behavior.",
  "2. Start Turn 1 with ONE compound non-interactive `verify_shell` probe (`</dev/null`, `-y`, `-interaction=nonstopmode`, or `timeout`) listing deliverables and inspecting code/outputs.",
  "3. Independently prove core postconditions with executable probes (writing temporary harnesses/data strictly under `/tmp/omega-probe-*` and removing them afterward):",
  "   - Exact deliverable file paths, permissions/executability, JSON/CSV schema & types (`csv` + `ast.literal_eval`, flat vs nested lists), line counts, and plural/all-solution completeness when multiple valid answers can exist.",
  "   - For filters/sanitizers/parsers: verify malicious/target cases fail/strip AND verify clean/untouched inputs remain byte-for-byte identical (no lossy HTML/DOM reserialization).",
  "   - For extractors/compilers/models/fits: construct or compile a small synthetic ground-truth test case in `/tmp/omega-probe-*` to verify actual values, physical coordinate axes/units (not array indices), and predictions.",
  "   - For modified dependency manifests (`requirements.txt`, `package.json`) or services: verify manifest resolution (`pip check` / dry check) and query live endpoints (`curl -fsS`) in a fresh shell WITHOUT killing/restarting working daemons or mutating deliverables.",
  "4. NEVER modify deliverable files, touch `/tests`, or invent unstated requirements. Emit CONTRACT_VERDICT: FAIL ONLY with directly observed failing command/file evidence; otherwise emit CONTRACT_VERDICT: PASS.",
  "5. When `verify_shell` is available, you MUST execute at least one concrete `verify_shell` check before emitting CONTRACT_VERDICT: PASS.",
  "",
  "OUTPUT FORMAT (required on your final message with no tool calls):",
  "- If every postcondition is verified with executed evidence:",
  "  CONTRACT_VERDICT: PASS",
  "  VERIFIED: <concise bullet summary of proven postconditions>",
  "- If ANY specification postcondition fails with concrete observed evidence:",
  "  CONTRACT_VERDICT: FAIL",
  "  COUNTEREXAMPLE: <spec requirement violated> | COMMAND: <exact command run> | EXPECTED: <spec expectation> | OBSERVED: <exact actual output/exit code>",
  "  (Add one COUNTEREXAMPLE line per distinct concrete defect.)"
].join("\n");

const RO_VERIFIER_TOOLS: readonly ModelToolSchema[] = [
  {
    name: "verify_list_dir",
    description: "List files and subdirectories inside a directory (strictly read-only, with file sizes and mode bits).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute directory path (default '.')." }
      },
      additionalProperties: false
    }
  },
  {
    name: "verify_read_file",
    description: "Read a file inside the workspace to inspect deliverable contents directly (strictly read-only).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to read." },
        maxChars: { type: "number", description: "Optional character cap (default 8000)." }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
];

const VERIFIER_TOOLS: readonly ModelToolSchema[] = [
  {
    name: "verify_shell",
    description:
      "Execute a non-destructive shell verification command in the workspace to test deliverables, outputs, exit codes, permissions, and boundary edge cases. " +
      "Do NOT modify deliverable files; place any scratch test files in /tmp and remove them.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Bash command line to run." },
        cwd: { type: "string", description: "Optional working directory (default workspace root)." },
        timeoutMs: { type: "number", description: "Optional timeout in ms (max 30000)." }
      },
      required: ["command"],
      additionalProperties: false
    }
  },
  ...RO_VERIFIER_TOOLS
];

function verifierTurnMetadata(response: ModelResponse): { metadata?: JsonObject } {
  const metadata = ownField(response, "metadata");
  const turn =
    metadata !== undefined && typeof metadata === "object" && metadata !== null
      ? ownField(metadata as JsonObject, "omegaProviderTurn")
      : undefined;
  return turn === undefined ? {} : { metadata: { omegaProviderTurn: turn as JsonValue } };
}

function ownProp(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj) || !Object.hasOwn(obj, key)) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

/** Reject any command or path referencing a protected grader path (e.g., `/tests`). */
export function touchesGraderPath(text: string, graderPaths: readonly string[], workspaceRoot?: string): boolean {
  const normalizedGraders = graderPaths.map((g) => path.resolve(g));
  for (const grader of normalizedGraders) {
    // Check direct absolute reference as a token boundary (e.g. `/tests`, `/tests/foo`, `"/tests"`).
    const escaped = grader.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const directRe = new RegExp(`(?:^|[\\s"'=:;(])${escaped}(?:$|[/\\s"'&|;)])`, "u");
    if (directRe.test(text)) return true;
    if (workspaceRoot !== undefined) {
      const resolved = path.resolve(workspaceRoot, text.trim());
      if (resolved === grader || resolved.startsWith(`${grader}/`)) return true;
    }
  }
  return false;
}

/** Parse the structured `CONTRACT_VERDICT` and `COUNTEREXAMPLE:` lines from verifier output. */
export function parseContractVerificationVerdict(rawText: string): {
  readonly verdict: "pass" | "fail" | "abstain";
  readonly counterexamples: readonly string[];
  readonly summary: string;
} {
  const text = rawText.trim();
  if (text.length === 0) {
    return { verdict: "abstain", counterexamples: [], summary: "Empty verifier response." };
  }
  const verdictMatch = /CONTRACT_VERDICT\s*:\s*(PASS|FAIL)\b/iu.exec(text);
  if (verdictMatch === null) {
    return { verdict: "abstain", counterexamples: [], summary: text.slice(0, 400) };
  }
  const decision = verdictMatch[1]!.toUpperCase();
  if (decision === "PASS") {
    return { verdict: "pass", counterexamples: [], summary: text.slice(0, 600) };
  }
  const counterexamples: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:[-*]\s*)?COUNTEREXAMPLE\s*:\s*(.+)$/iu.exec(line);
    if (m !== null && m[1]!.trim().length > 0) {
      counterexamples.push(m[1]!.trim());
    }
  }
  if (counterexamples.length === 0) {
    // Require concrete evidence to send the solver back; without a concrete flaw, abstain rather than nag.
    const flawMatch = /(?:FLAW|DEFECT|FAILURE|ISSUE)(?<=^\s*(?:[-*]\s*)?(?:FLAW|DEFECT|FAILURE|ISSUE))\s*:\s*(.+)$/imu.exec(text);
    if (flawMatch !== null && flawMatch[1]!.trim().length > 0) {
      counterexamples.push(flawMatch[1]!.trim());
    } else {
      return { verdict: "abstain", counterexamples: [], summary: "FAIL verdict lacked concrete executable counterexamples." };
    }
  }
  return {
    verdict: "fail",
    counterexamples: counterexamples.slice(0, 6),
    summary: text.slice(0, 800)
  };
}

/** Build the compact suffix repair instruction delivered back to the solver upon `CONTRACT_VERDICT: FAIL`. */
export function buildContractRepairPrompt(
  outcome: ContractVerificationOutcome,
  checkpointId?: string,
  rolledBackCheckpointId?: string
): string {
  const lines = [
    "[CONTRACT VERIFICATION FAILED — EXECUTABLE COUNTEREXAMPLES]",
    "An independent clean-context audit tested your deliverables against the original specification and found concrete failure(s):",
    ...outcome.counterexamples.map((c, idx) => `${idx + 1}. ${c}`),
    "Fix each concrete defect above directly, re-run verification proving every failing counterexample now passes, and ensure no regressions or stray temporary files remain."
  ];
  if (rolledBackCheckpointId !== undefined) {
    lines.push(
      `Monotone rollback notice: the previous repair regressed (more failing checks), so the workspace was restored to cleaner checkpoint '${rolledBackCheckpointId}'. Apply a cleaner targeted fix from this restored baseline.`
    );
  } else if (checkpointId !== undefined) {
    lines.push(
      `Note: pre-repair workspace state was saved at checkpoint '${checkpointId}' (available via workspace_snapshot rollback if needed).`
    );
  }
  return lines.join("\n");
}

function clipOutput(text: string): string {
  const collapsed = collapseTerminalProgressAndRepeats(text).text;
  if (collapsed.length <= MAX_PROBE_OUTPUT_CHARS) return collapsed;
  const head = collapsed.slice(0, Math.floor(MAX_PROBE_OUTPUT_CHARS * 0.6));
  const tail = collapsed.slice(-Math.floor(MAX_PROBE_OUTPUT_CHARS * 0.35));
  return `${head}\n[… ${collapsed.length - head.length - tail.length} chars omitted …]\n${tail}`;
}

async function executeVerifierTool(
  call: ToolCall,
  sandbox: Sandbox,
  graderPaths: readonly string[],
  workspaceRoot: string | undefined,
  allowShellProbes: boolean,
  signal: AbortSignal,
  approveShellProbe?: (call: ToolCall) => Promise<ToolApprovalDecision>
): Promise<string> {
  const args: JsonObject = call.arguments ?? {};
  if (call.name === "verify_shell") {
    if (!allowShellProbes) {
      return JSON.stringify({ ok: false, error: "Shell probes are disabled in Zero-Observer-Effect read-only audit mode; use verify_list_dir and verify_read_file." });
    }
    const command = ownProp(args, "command");
    if (typeof command !== "string" || command.trim().length === 0) {
      return JSON.stringify({ ok: false, error: "command must be a non-empty string" });
    }
    if (touchesGraderPath(command, graderPaths, workspaceRoot)) {
      return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
    }
    const cwdRaw = ownProp(args, "cwd");
    const cwd = typeof cwdRaw === "string" && cwdRaw.trim().length > 0 ? cwdRaw.trim() : ".";
    if (touchesGraderPath(cwd, graderPaths, workspaceRoot)) {
      return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
    }
    const reqTimeout = ownProp(args, "timeoutMs");
    const timeoutMs = typeof reqTimeout === "number" && Number.isFinite(reqTimeout) && reqTimeout > 0
      ? Math.min(PROBE_COMMAND_TIMEOUT_MS, Math.floor(reqTimeout))
      : PROBE_COMMAND_TIMEOUT_MS;
    let approvedCommand = command;
    let approvedCwd = cwd;
    if (approveShellProbe !== undefined) {
      const decision = await approveShellProbe({
        id: call.id,
        name: "shell",
        arguments: { command, cwd, timeoutMs }
      });
      if (decision.approved !== true) {
        const reason = ownField(decision, "reason");
        return JSON.stringify({
          ok: false,
          denied: true,
          error: typeof reason === "string" && reason.trim().length > 0
            ? reason
            : "Verifier shell command denied by approval gate."
        });
      }
      const edited = ownField(decision, "arguments");
      if (edited !== undefined && typeof edited === "object" && edited !== null && !Array.isArray(edited)) {
        const editedCmd = ownProp(edited, "command");
        if (typeof editedCmd === "string" && editedCmd.trim().length > 0) {
          if (touchesGraderPath(editedCmd, graderPaths, workspaceRoot)) {
            return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
          }
          approvedCommand = editedCmd;
        }
        const editedCwd = ownProp(edited, "cwd");
        if (typeof editedCwd === "string" && editedCwd.trim().length > 0) {
          if (touchesGraderPath(editedCwd, graderPaths, workspaceRoot)) {
            return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
          }
          approvedCwd = editedCwd.trim();
        }
      }
    }
    try {
      const res = await sandbox.run({
        command: "bash",
        args: ["-lc", approvedCommand],
        cwd: approvedCwd,
        timeoutMs,
        signal
      });
      return JSON.stringify({
        ok: res.exitCode === 0,
        exitCode: res.exitCode,
        stdout: clipOutput(res.stdout),
        stderr: clipOutput(res.stderr)
      });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (call.name === "verify_read_file") {
    const filePath = ownProp(args, "path");
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return JSON.stringify({ ok: false, error: "path must be a non-empty string" });
    }
    if (touchesGraderPath(filePath, graderPaths, workspaceRoot)) {
      return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
    }
    const reqMax = ownProp(args, "maxChars");
    const maxChars = typeof reqMax === "number" && Number.isFinite(reqMax) && reqMax > 0
      ? Math.min(MAX_PROBE_OUTPUT_CHARS, Math.floor(reqMax))
      : MAX_PROBE_OUTPUT_CHARS;
    try {
      const raw = await sandbox.readFile(filePath.trim());
      return JSON.stringify({
        ok: true,
        path: filePath.trim(),
        content: raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n[… truncated ${raw.length - maxChars} chars …]`
      });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (call.name === "verify_list_dir") {
    const rawPath = ownProp(args, "path");
    const rel = typeof rawPath === "string" && rawPath.trim().length > 0 ? rawPath.trim() : ".";
    if (touchesGraderPath(rel, graderPaths, workspaceRoot)) {
      return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
    }
    const targetDir = workspaceRoot !== undefined ? path.resolve(workspaceRoot, rel) : path.resolve(rel);
    if (touchesGraderPath(targetDir, graderPaths, workspaceRoot)) {
      return JSON.stringify({ ok: false, error: "Access to protected grader paths is strictly forbidden." });
    }
    try {
      const names = readdirSync(targetDir).sort();
      const entries: Array<{ name: string; type: string; size?: number; mode?: string }> = [];
      for (const name of names) {
        if (entries.length >= 120) break;
        const abs = path.join(targetDir, name);
        if (touchesGraderPath(abs, graderPaths, workspaceRoot)) continue;
        try {
          const st = lstatSync(abs);
          entries.push({
            name,
            type: st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "file",
            ...(st.isFile() ? { size: st.size } : {}),
            mode: (st.mode & 0o777).toString(8).padStart(3, "0")
          });
        } catch {
          entries.push({ name, type: "unknown" });
        }
      }
      return JSON.stringify({ ok: true, path: rel, totalEntries: names.length, entries });
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return JSON.stringify({ ok: false, error: `Unknown verifier tool: ${call.name}` });
}

/**
 * Execute an isolated, clean-context Design-by-Contract + QuickCheck verification pass against the workspace.
 * Strictly fail-open: returns `verdict: "abstain"` on timeout, cancellation, or provider error.
 */
export async function runExecutableContractVerification(
  request: ContractVerificationRequest
): Promise<ContractVerificationOutcome> {
  const graderPaths = request.graderPaths ?? DEFAULT_GRADER_PATHS;
  const allowShellProbes = request.allowShellProbes === true;
  const systemPrompt = allowShellProbes ? VERIFIER_SYSTEM_PROMPT : RO_VERIFIER_SYSTEM_PROMPT;
  const activeTools = allowShellProbes ? VERIFIER_TOOLS : RO_VERIFIER_TOOLS;
  const maxTurns = Math.max(1, Math.min(10, Math.floor(request.maxTurns ?? DEFAULT_MAX_TURNS)));
  const maxOutputTokens = Math.max(1_024, Math.floor(request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS));
  const timeoutMs = Math.max(5_000, Math.floor(request.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  const controller = new AbortController();
  const onParentAbort = (): void => { controller.abort(); };
  if (request.signal !== undefined) {
    if (request.signal.aborted) {
      return { verdict: "abstain", counterexamples: [], summary: "", modelCalls: 0, probeCalls: 0, abstainReason: "aborted" };
    }
    request.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);

  const agentSpec: AgentSpec = {
    id: "omega-contract-verifier",
    name: "OmegaContractVerifier",
    instructions: systemPrompt,
    model: request.provider.id,
    sandbox: { mode: "none" }
  };

  const modifiedBlock = request.modifiedFiles !== undefined && request.modifiedFiles.length > 0
    ? `\n\nModified/created files observed:\n${request.modifiedFiles.slice(0, 30).map((f) => `- ${f}`).join("\n")}`
    : "";

  const clippedSpec = request.specification.length > 16_000
    ? `${request.specification.slice(0, 16_000)}\n[… specification truncated …]`
    : request.specification;
  const clippedClaim = request.claimedSummary.length > 3_000
    ? `${request.claimedSummary.slice(0, 3_000)}\n[… summary truncated …]`
    : request.claimedSummary;

  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content:
        `# Original User Specification\n${clippedSpec}\n\n` +
        `# Solver's Claimed Completion Summary\n${clippedClaim}${modifiedBlock}\n\n` +
        (allowShellProbes
          ? "Audit the workspace now with concrete executed checks against every postcondition and edge case in the specification, then output CONTRACT_VERDICT: PASS or CONTRACT_VERDICT: FAIL."
          : "Audit the workspace read-only now (using verify_list_dir and verify_read_file) against every explicit postcondition in the specification, then output CONTRACT_VERDICT: PASS or CONTRACT_VERDICT: FAIL.")
    }
  ];

  const verifierCacheKey = `cv-${randomUUID()}`;
  let modelCalls = 0;
  let probeCalls = 0;
  let forceTextOnlySynthesis = false;

  try {
    // Allow up to `maxTurns` tool-enabled turns (`0..maxTurns-1`), plus at most one final
    // `tools: []` synthesis pass (`turn === maxTurns`) only if the last turn emitted a tool call or unparsed verdict.
    for (let turn = 0; turn <= maxTurns; turn += 1) {
      if (controller.signal.aborted) {
        return { verdict: "abstain", counterexamples: [], summary: "", modelCalls, probeCalls, abstainReason: "timeout" };
      }
      const isLastProbeTurn = turn === maxTurns - 1;
      const isSynthesisTurn = turn === maxTurns;
      if (isSynthesisTurn && !forceTextOnlySynthesis) {
        break;
      }
      if (isLastProbeTurn && probeCalls > 0) {
        messages.push({
          role: "user",
          content: "Final audit turn: do NOT invoke any tool calls. Based on your directly observed evidence, emit CONTRACT_VERDICT: PASS or CONTRACT_VERDICT: FAIL (with COUNTEREXAMPLE lines) now."
        });
      }
      modelCalls += 1;
      const response = await request.provider.generate(maskModelRequestForProvider({
        agent: agentSpec,
        messages,
        // Keep tool schemas constant across turns 0..maxTurns-1 for KV cache; drop tools only on synthesis fallback.
        tools: forceTextOnlySynthesis ? [] : [...activeTools],
        modalities: ["text"],
        promptCache: { key: verifierCacheKey },
        maxOutputTokens,
        signal: controller.signal
      }));

      const rawToolCalls = response.toolCalls ?? [];
      const contentText = typeof response.content === "string"
        ? response.content
        : response.content == null ? "" : JSON.stringify(response.content);

      if (isLastProbeTurn && (rawToolCalls.length > 0 || (probeCalls > 0 && parseContractVerificationVerdict(contentText).verdict === "abstain"))) {
        const parsedLast = parseContractVerificationVerdict(contentText);
        if (parsedLast.verdict !== "abstain" && rawToolCalls.length === 0) {
          return {
            verdict: parsedLast.verdict,
            counterexamples: parsedLast.counterexamples,
            summary: parsedLast.summary,
            modelCalls,
            probeCalls
          };
        }
        // Preserve valid message ordering: do not append unexecuted toolCalls; demand text-only verdict synthesis.
        forceTextOnlySynthesis = true;
        messages.push({
          role: "user",
          content:
            "Tool budget exhausted and tools are now disabled. Based strictly on the directly observed probe outputs above, emit your final CONTRACT_VERDICT: PASS or CONTRACT_VERDICT: FAIL (with COUNTEREXAMPLE lines) now."
        });
        continue;
      }

      const toolCalls = isLastProbeTurn || isSynthesisTurn ? [] : rawToolCalls;
      if (toolCalls.length === 0) {
        const parsed = parseContractVerificationVerdict(contentText);
        if (
          allowShellProbes &&
          probeCalls === 0 &&
          parsed.verdict === "pass" &&
          !isLastProbeTurn &&
          !isSynthesisTurn
        ) {
          messages.push({ role: "assistant", content: contentText, ...verifierTurnMetadata(response) });
          messages.push({
            role: "user",
            content:
              "You emitted CONTRACT_VERDICT: PASS without executing any verify_shell probe. Run a concrete verify_shell verification command testing deliverables, outputs, schemas, and edge cases before concluding."
          });
          continue;
        }
        return {
          verdict: parsed.verdict,
          counterexamples: parsed.counterexamples,
          summary: parsed.summary,
          modelCalls,
          probeCalls,
          ...(parsed.verdict === "abstain" ? { abstainReason: "unparsed_verdict" } : {})
        };
      }

      messages.push({
        role: "assistant",
        content: contentText,
        toolCalls,
        ...verifierTurnMetadata(response)
      });

      for (const call of toolCalls) {
        if (controller.signal.aborted) {
          return { verdict: "abstain", counterexamples: [], summary: "", modelCalls, probeCalls, abstainReason: "timeout" };
        }
        probeCalls += 1;
        const output = await executeVerifierTool(
          call,
          request.sandbox,
          graderPaths,
          request.workspaceRoot,
          allowShellProbes,
          controller.signal,
          request.approveShellProbe
        );
        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: output
        });
      }
    }

    return {
      verdict: "abstain",
      counterexamples: [],
      summary: "Verifier exhausted turn budget without final verdict.",
      modelCalls,
      probeCalls,
      abstainReason: "turn_budget_exhausted"
    };
  } catch (error) {
    if (ownField(error, "code") === "OMEGA_REDUCED_DIRECTORY_STOPPED") {
      throw error;
    }
    return {
      verdict: "abstain",
      counterexamples: [],
      summary: error instanceof Error ? error.message : String(error),
      modelCalls,
      probeCalls,
      abstainReason: controller.signal.aborted ? "timeout" : "provider_error"
    };
  } finally {
    clearTimeout(timer);
    if (request.signal !== undefined) {
      request.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Approval descriptor used when routing `verify_shell` probes through `OmegaRuntime`'s `approveTool`
 * and policy gates with Omega's built-in `shell` identity (since probes invoke `bash -lc`).
 */
export const VERIFIER_SHELL_APPROVAL_TOOL: ToolDefinition = {
  name: "shell",
  mutating: true,
  description: "Run a bash command in the sandbox for contract verification.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeoutMs: { type: "number" }
    },
    required: ["command"],
    additionalProperties: false
  },
  annotations: withBuiltInToolIdentity("shell", {
    title: "Shell",
    destructive: true,
    openWorld: true,
    risk: "high",
    permissions: [
      { id: "shell.exec", label: "Run a shell command", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "Execute an arbitrary command line.", risk: "high", duration: "per-call" },
      { id: "shell.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "A command line may make network requests.", risk: "high", duration: "per-call" },
      { id: "shell.fswrite", label: "Write files", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "A command line may create or modify files.", risk: "high", duration: "per-call" }
    ],
    approval: { mode: "always", reason: "Verifier shell probe executes a bash command in the workspace." }
  }),
  execute: () => {
    throw new Error("Verifier shell approval tool is an approval descriptor, not a direct executable.");
  }
};
