import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentSpec, DurableRunRecord, DurableRunStore, Message } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatControlReceipt } from "./operator-state.js";
import {
  chatSessionSummaries,
  countTurns,
  createForkedSession,
  formatForkReceipt,
  adoptLoadedTranscript,
  loadedSessionRoute,
  loadSessionTranscript,
  orderedChatSessionIds,
  persistSessionTitle,
  persistTranscript,
  updateSessionMetadata,
  chatFailedTurnOf,
  failedTurnCard,
  type ChatFailedTurnRecord,
  type ChatSessionSummary
} from "./session-controls.js";
import {
  searchChatSessions,
  SESSION_SEARCH_MAX_MATCHES_PER_SESSION,
  SESSION_SEARCH_MAX_SESSIONS,
  type SessionSearchResult
} from "./session-search.js";
import {
  bindLiveChatSession,
  liveChatSessionRef,
  switchLiveChatSession
} from "./session-switch.js";
import {
  buildSessionHandoffTranscriptDigest,
  fileSessionHandoffStore,
  resolveSessionHandoffRepository,
  sessionHandoffReturnReview,
  type SessionHandoffHostedProvider,
  type SessionHandoffRecord,
  type SessionHandoffStore,
  type SessionHandoffTarget
} from "./session-handoff.js";
import { isScheduleDaemonAlive, readScheduleDaemonHeartbeat, resolveScheduleDaemonHeartbeatPath } from "../schedule-daemon.js";
import type { ChatCommandIo } from "./types.js"; import { COMPACT_SUMMARY_HEADER, readableCompactSummary } from "./auto-compaction.js"; import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js"; import { countTranscriptTurns, isCompactionSummaryMessage, opensTranscriptTurn, summarizedTurnsFields, summarizedTurnsSuffix, transcriptRowTurns, type TranscriptRowTurn, type TranscriptTurnCount } from "./transcript-turns.js"; import { isRuntimeSteeringText } from "./tui/resumed-transcript.js";
import { sessionOpenElsewhereNote } from "./live-sessions.js";
import { sessionRouteChangeNote, type ChatSessionRoute } from "./session-route.js";
import { answerCaveatOf } from "./answer-caveat.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary, formatWorkflowCockpitSummaryForUser,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatTaskTreeReceiptRecord } from "./task-tree-receipts-tool.js";

export interface SessionLifecycleSlashCommandInput {
  readonly io: ChatCommandIo;
  /** The provider and model the next message goes to; `/resume` says when the session last used another one. */
  readonly getRoute?: () => ChatSessionRoute; /** Line mode: `/model` cannot change the provider (session-route.ts `SessionRouteRelaunch`). */ readonly routeNeedsRelaunch?: boolean;
  readonly json: boolean;
  readonly sessionStore: DurableRunStore;
  readonly agent: AgentSpec;
  readonly sessionId: string;
  readonly projectId: string; /** The chat's user: sessions listed, searched and resumed are that user's. */ readonly userId?: string;
  readonly workspaceRoot: string;
  readonly sessionRecordId: string;
  readonly getChatUsageAccounting?: (() => import("./session-controls.js").ChatUsageAccounting | undefined) | undefined;
  readonly resetChatUsageAccounting?: (() => void) | undefined;
  readonly restoreChatUsageAccounting?: ((usage: import("./session-controls.js").ChatUsageAccounting | undefined) => void) | undefined;
  readonly recordFileUndo?: (delta: { readonly path: string; readonly before: string | null; readonly after: string }) => void;
  readonly history: Message[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly afterArchive: (archivedAt: string) => Promise<void>;
  readonly afterDelete: () => Promise<void>;
  readonly afterResume: (turns: number) => Promise<void>;
  readonly afterFork?: (turns: number) => Promise<void> | void;
  /**
   * Merge the loaded session's durable task-tree receipts into the live session (returns how many were
   * new), so parked organism work stays continuable via `/task-tree drive` after `/resume`.
   */
  readonly restoreTaskTreeReceipts?: (receipts: readonly ChatTaskTreeReceiptRecord[]) => Promise<number> | number;
  /** Restore held TUI follow-ups after switching to a saved session. */
  readonly restoreActiveTurnQueue?: (value: unknown) => number;
  /**
   * Apply the resumed session's persisted `/title` to the live operator state (QA #9) — wire this to
   * `operatorState.title = title`. Called with `undefined` when the loaded session has no title.
   */
  readonly applySessionTitle?: (title: string | undefined) => void | Promise<void>;
  /**
   * W3-12: the durable handoff queue `/offload` writes and the schedule daemon drains. Defaults to
   * the workspace file store; tests inject a memory store to stay off disk/network.
   */
  readonly handoffStore?: SessionHandoffStore;
  /**
   * Whether a personal-service runner (`omega personal`'s schedule daemon, which drains the `/offload`
   * queue) is alive right now. Defaults to the workspace heartbeat the "⏰ daemon armed" chip reads;
   * tests inject it. `/offload review|list` use it so a pending run is never called "running".
   */
  readonly runnerArmed?: () => boolean;
}

export function createSessionLifecycleSlashCommands<Ctx>(input: SessionLifecycleSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  // W1-12: register THIS session as the live identity for its store, so `/resume`/`/fork` can
  // switch it for real (session-controls persistence redirects stale record ids to the live one).
  bindLiveChatSession(input.sessionStore, { sessionId: input.sessionId, recordId: input.sessionRecordId });
  return [
    createForkSlashCommand(input),
    createArchiveSlashCommand(input),
    createDeleteSlashCommand(input),
    createResumeSlashCommand(input),
    createHistorySlashCommand(input),
    createExportSlashCommand(input),
    createOffloadSlashCommand(input)
  ];
}

function createForkSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/fork",
    summary: "fork this transcript into a new session and switch to it (lineage recorded) - /fork [session-id] [turn]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/fork",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json);
      if (parsed.values.length > 2) {
        writeOut(input.io, formatLifecycleArgumentError("/fork", parsed, "/fork [session-id] [turn] --json"));
        return;
      }
      const shorthandTurn = parsed.values.length === 1 && /^\d+$/u.test(parsed.values[0] ?? "")
        ? parseForkTurn(parsed.values[0]!)
        : undefined;
      const requestedTurn = parsed.values[1] === undefined ? shorthandTurn : parseForkTurn(parsed.values[1]);
      if ((parsed.values[1] !== undefined && requestedTurn === undefined) ||
        (shorthandTurn === undefined && parsed.values.length === 1 && /^\d+$/u.test(parsed.values[0] ?? ""))) {
        writeOut(input.io, formatLifecycleArgumentError("/fork", parsed, "/fork [session-id] [turn] --json"));
        return;
      }
      const requestedSessionId = parsed.values.length === 1 && shorthandTurn !== undefined ? "" : parsed.values[0] ?? "";
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      // Fork FROM the live session (post-switch truth), not the startup id.
      const base = liveChatSessionRef(input.sessionStore) ?? { sessionId: input.sessionId, recordId: input.sessionRecordId };
      const forkHistory = requestedTurn === undefined
        ? input.history
        : historyThroughForkTurn(input.history, requestedTurn);
      if (forkHistory === undefined) {
        writeOut(input.io, formatLifecycleArgumentError("/fork", parsed, "/fork [session-id] [turn] --json"));
        return;
      }
      const fork = await createForkedSession(
        input.sessionStore,
        input.agent,
        base.sessionId,
        input.projectId,
        forkHistory,
        requestedSessionId, input.userId, input.getChatUsageAccounting?.()
      );
      // W1-12: a successful fork SWITCHES the live session into the fork — new turns save there,
      // with `forkedFrom` lineage recorded on the new record's metadata.
      const switched = fork.ok && fork.durableRunId !== undefined;
      if (switched) {
        switchLiveChatSession(input.sessionStore, { sessionId: fork.sessionId, recordId: fork.durableRunId! });
        if (requestedTurn !== undefined) {
          input.history.splice(0, input.history.length, ...forkHistory);
          await input.afterFork?.(countTurns(forkHistory));
        }
      }
      writeOut(input.io, formatForkReceipt(fork, parsed.json, {
        ...(workflow !== undefined ? { workflow } : {}),
        ...(switched ? { switched: true } : {})
      }));
    }
  };
}

function createArchiveSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/archive",
    summary: "archive/checkpoint this session transcript",
    source: "builtin",
    match: (line) => slashToken(line) === "/archive",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json);
      if (parsed.values.length > 0) {
        writeOut(input.io, formatLifecycleArgumentError("/archive", parsed, "/archive --json"));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      const archivedAt = new Date().toISOString();
      const targetRecordId = liveSessionRecordId(input);
      await input.afterArchive(archivedAt);
      await persistTranscript(input.sessionStore, targetRecordId, input.history);
      await updateSessionMetadata(input.sessionStore, targetRecordId, { archivedAt });
      writeOut(input.io, formatArchiveReceipt({
        json: parsed.json,
        archivedAt,
        turns: countTurns(input.history),
        ...(workflow !== undefined ? { workflow } : {})
      }));
    }
  };
}

function createDeleteSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/delete",
    summary: "clear this session transcript - requires /delete confirm",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/delete",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json);
      if (parsed.values.length === 0) {
        writeOut(input.io, formatLifecycleMissingArgumentError("/delete", parsed, {
          detail: "missing confirmation",
          valid: ["/delete confirm", "/delete confirm --json"],
          examples: ["/delete confirm --json"]
        }));
        return;
      }
      if (parsed.values.length !== 1 || parsed.values[0] !== "confirm") {
        writeOut(input.io, formatLifecycleArgumentError("/delete", parsed, "/delete confirm --json"));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      // OMEGA-QA-045 — count BEFORE clearing: a deletion receipt that cannot say what it removed is
      // the same unverifiable claim the privacy screen used to make about `/clear`.
      const targetRecordId = liveSessionRecordId(input);
      const activeSessionId = liveSessionId(input);
      const removedMessages = input.history.length;
      input.history.length = 0;
      await input.afterDelete();
      await persistTranscript(input.sessionStore, targetRecordId, input.history, input.getChatUsageAccounting?.(), { replace: true });
      await updateSessionMetadata(input.sessionStore, targetRecordId, { deletedAt: new Date().toISOString() });
      writeOut(input.io, formatDeleteReceipt({
        json: parsed.json,
        removedMessages,
        sessionId: activeSessionId,
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }));
    }
  };
}

function createResumeSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/resume",
    aliases: ["/continue"],
    summary: "switch to a saved session by number (from /sessions, newest first) or id — new turns save there - /resume <n|session-id>",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/resume", "/continue"].includes(slashToken(line)),
    run: async (line) => {
      const token = slashToken(line) || "/resume";
      const parsed = parseLifecycleArgs(line, input.json);
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      if (parsed.values.length === 0) {
        let records: readonly DurableRunRecord[] = [];
        try {
          records = await input.sessionStore.list();
        } catch {
          records = [];
        }
        const live = liveChatSessionRef(input.sessionStore);
        writeOut(input.io, formatResumePicker({
          json: parsed.json,
          token,
          parsed,
          exampleSessionId: live?.sessionId ?? input.sessionId,
          sessions: chatSessionSummaries(records, input.projectId, live?.sessionId ?? input.sessionId, input.userId),
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      if (parsed.values.length > 1) {
        writeOut(input.io, formatLifecycleArgumentError(token, parsed, "/resume <session-id> --json"));
        return;
      }
      const requested = parsed.values[0] ?? "";
      // Session picker: a bare positive integer resolves to the 1-based position in the newest-first
      // /sessions list (so `/resume 1` = most recent), in addition to an explicit session id.
      let target = requested;
      if (/^\d+$/.test(requested)) {
        const index = Number.parseInt(requested, 10);
        let ids: readonly string[] = [];
        try {
          ids = orderedChatSessionIds(await input.sessionStore.list(), input.projectId, input.userId);
        } catch {
          ids = [];
        }
        const picked = index >= 1 && index <= ids.length ? ids[index - 1] : undefined;
        if (picked === undefined) {
          writeOut(input.io, formatResumeReceipt({
            json: parsed.json,
            ok: false,
            reason: "index_out_of_range",
            requestedIndex: index,
            available: ids.length,
            ...(workflow !== undefined ? { workflow } : {})
          }));
          return;
        }
        target = picked;
      }
      const loaded = await loadSessionTranscript(input.sessionStore, target, undefined, input.userId);
      if (!loaded.ok) {
        writeOut(input.io, formatResumeReceipt({
          json: parsed.json,
          ok: false,
          reason: "not_found",
          sessionId: target,
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      // W1-12: `/resume` SWITCHES the live session identity to the target — the transcript is
      // restored AND subsequent turns persist under the RESUMED id/record (the silent identity
      // fork, where continued turns saved under the old id, is dead).
      const previous = liveChatSessionRef(input.sessionStore) ?? { sessionId: input.sessionId, recordId: input.sessionRecordId };
      const switched = previous.sessionId !== target;
      switchLiveChatSession(input.sessionStore, { sessionId: target, recordId: loaded.recordId });
      input.history.length = 0;
      input.history.push(...loaded.history);
      adoptLoadedTranscript(input.sessionStore, loaded);
      const turnCount = countTranscriptTurns(input.history); const turns = turnCount.live; // a `/compact` summary row is not a turn
      input.restoreChatUsageAccounting?.(loaded.usage);
      const restoredQueueItems = input.restoreActiveTurnQueue?.(loaded.tuiTurnQueue) ?? 0;
      await input.afterResume(turnCount.live + turnCount.summarized);
      if (restoredQueueItems > 0) {
        writeOut(input.io, `\n  ↺ restored ${restoredQueueItems} queued prompt${restoredQueueItems === 1 ? "" : "s"} for this session, held — review with /queue; /queue move <id> 1 or /queue edit <id> <text> sends one.\n`);
      }
      await persistTranscript(input.sessionStore, loaded.recordId, input.history, input.getChatUsageAccounting?.());
      // QA #9: adopt the resumed session's persisted /title (or clear it, when it has none) so the
      // live operator state matches the session new turns now save to.
      await input.applySessionTitle?.(loaded.title);
      await persistSessionTitle(input.sessionStore, loaded.recordId, loaded.title);
      let restoredTaskTreeReceipts = 0;
      if (input.restoreTaskTreeReceipts !== undefined && loaded.taskTreeReceipts.length > 0) {
        restoredTaskTreeReceipts = await input.restoreTaskTreeReceipts(loaded.taskTreeReceipts);
      }
      writeOut(input.io, formatResumeReceipt({
        json: parsed.json,
        ok: true,
        switched,
        sessionId: target,
        previousSessionId: previous.sessionId,
        turns, ...(turnCount.summaries > 0 ? { turnCount } : {}),
        ...(loaded.title !== undefined ? { title: loaded.title } : {}),
        ...(restoredTaskTreeReceipts > 0 ? { taskTreeReceipts: restoredTaskTreeReceipts } : {}),
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }));
      const current = parsed.json ? undefined : input.getRoute?.();
      const routeNote = current === undefined ? undefined : sessionRouteChangeNote(loadedSessionRoute(loaded), current, input.routeNeedsRelaunch === true ? { sessionId: target } : undefined);
      if (routeNote !== undefined) writeOut(input.io, `${routeNote}\n`);
      const openElsewhere = switched && !parsed.json ? sessionOpenElsewhereNote(target, input.io.env ?? process.env) : undefined;
      if (openElsewhere !== undefined) writeOut(input.io, `${openElsewhere}\n`);
    }
  };
}

function createHistorySlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/history",
    aliases: ["/transcript", "/search", "/find"],
    summary: "search or inspect this transcript - /history [query] · /history --all <query> searches every session",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/history", "/transcript", "/search", "/find"].includes(slashToken(line)),
    run: async (line) => {
      const token = slashToken(line) || "/history";
      const parsed = parseHistoryArgs(line, input.json);
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      // W2-09: `--all` searches EVERY saved session in the store (id/title/content, with snippets),
      // not just the live transcript. The current session id is the post-switch truth (finding 31).
      if (parsed.all) {
        if (parsed.query === undefined) {
          writeOut(input.io, formatLifecycleMissingArgumentError(token, { args: parsed.args, values: [], json: parsed.json }, {
            detail: "missing search query for --all",
            valid: ["/history --all <query>", "/history --all <query> --json"],
            examples: ["/history --all parser fix --json"]
          }));
          return;
        }
        let result: SessionSearchResult;
        try {
          result = searchChatSessions(await input.sessionStore.list(), parsed.query, {
            currentSessionId: liveSessionId(input), ...(input.userId !== undefined ? { userId: input.userId } : {}),
            maxSessions: SESSION_SEARCH_MAX_SESSIONS,
            maxMatchesPerSession: SESSION_SEARCH_MAX_MATCHES_PER_SESSION
          });
        } catch {
          // Store unreadable — report an honest zero-session search rather than failing the command.
          result = { query: parsed.query, sessionsSearched: 0, sessionsMatched: 0, hits: [], truncated: false };
        }
        writeOut(input.io, formatAllSessionsHistoryReceipt({
          invokedAs: token,
          json: parsed.json,
          currentSessionId: liveSessionId(input),
          projectId: input.projectId,
          result,
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      writeOut(input.io, formatHistoryReceipt({
        invokedAs: token,
        json: parsed.json,
        sessionId: liveSessionId(input),
        projectId: input.projectId,
        history: input.history,
        ...(workflow !== undefined ? { workflow } : {}),
        ...(parsed.query !== undefined ? { query: parsed.query } : {})
      }));
    }
  };
}

function createExportSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/export",
    summary: "export the current transcript - /export [file]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/export",
    run: async (line) => {
      const parsed = parseExportArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatExportArgumentError(line, parsed.args, parsed.json, parsed.reason));
        return;
      }
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      // Finding 31 — the exported provenance names the LIVE session (post-`/resume`/`/fork`
      // switch truth), matching the switch receipt, not the frozen startup id.
      const sessionId = liveSessionId(input);
      // SC-012 — filter internal harness guardrail prompts (`[tool convergence guard]`, etc.) so
      // exported Markdown contains only genuine user/assistant turns, matching resumed transcripts.
      const exportHistory = filterExportableTranscriptHistory(input.history);
      const content = formatTranscriptMarkdown({
        sessionId,
        projectId: input.projectId,
        history: exportHistory
      });
      if (parsed.path === undefined) {
        writeOut(input.io, formatExportReceipt({
          json: parsed.json,
          ok: exportHistory.length > 0,
          target: "stdout",
          sessionId,
          projectId: input.projectId,
          turns: countTurns(exportHistory),
          messages: exportHistory.length,
          chars: content.length,
          content,
          ...(workflow !== undefined ? { workflow } : {}),
          ...(exportHistory.length === 0 ? { reason: "empty_transcript" } : {})
        }));
        return;
      }
      const target = resolveWorkspaceExportPath(input.workspaceRoot, parsed.path);
      if (target === undefined) {
        writeOut(input.io, formatExportArgumentError(line, parsed.path, parsed.json, "path-outside-workspace"));
        return;
      }
      if (exportHistory.length === 0) {
        writeOut(input.io, formatExportReceipt({
          json: parsed.json,
          ok: false,
          target: "workspace-file",
          sessionId,
          projectId: input.projectId,
          turns: 0,
          messages: 0,
          chars: 0,
          path: target.relativePath,
          absolutePath: target.absolutePath,
          ...(workflow !== undefined ? { workflow } : {}),
          reason: "empty_transcript"
        }));
        return;
      }
      let writeAttempted = false;
      let previousContent: string | undefined;
      if (parsed.force === true) {
        const existingIsFile = await lstat(target.absolutePath).then((st) => st.isFile()).catch(() => false);
        if (existingIsFile) {
          previousContent = await readFile(target.absolutePath, "utf8").catch(() => undefined);
        }
      }
      try {
        await mkdir(path.dirname(target.absolutePath), { recursive: true });
        writeAttempted = true;
        await writeFile(target.absolutePath, content, { encoding: "utf8", mode: 0o600, flag: parsed.force === true ? "w" : "wx" });
      } catch (error) {
        const rawCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        // Ordinary filesystem refusals stay local; unexpected runtime failures still propagate.
        if (typeof rawCode !== "string" || !["EISDIR", "EACCES", "EPERM", "ENOTDIR", "EEXIST", "ENOENT", "EROFS", "ENAMETOOLONG", "ELOOP", "ENOSPC", "EDQUOT"].includes(rawCode)) throw error;
        const isDirConflict = rawCode === "EEXIST" && await lstat(target.absolutePath).then((st) => st.isDirectory()).catch(() => false);
        const code = isDirConflict ? "EISDIR" : rawCode;
        const diagnostic = isDirConflict
          ? `EISDIR: illegal operation on a directory, open '${target.absolutePath}'`
          : error instanceof Error ? error.message : undefined;
        writeOut(input.io, formatExportReceipt({
          json: parsed.json,
          ok: false,
          target: "workspace-file",
          sessionId,
          projectId: input.projectId,
          turns: countTurns(exportHistory),
          messages: exportHistory.length,
          chars: content.length,
          path: target.relativePath,
          absolutePath: target.absolutePath,
          reason: code,
          ...(diagnostic !== undefined ? { diagnostic } : {}),
          // A failed capacity-limited write can truncate or partially update an existing file.
          // Do not claim that no write happened; mkdir failures never attempt the file write.
          writeState: writeAttempted && (code === "ENOSPC" || code === "EDQUOT") ? "unknown" : "not-started",
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      if (previousContent !== undefined) {
        input.recordFileUndo?.({ path: target.relativePath, before: previousContent, after: content });
      }
      writeOut(input.io, formatExportReceipt({
        json: parsed.json,
        ok: true,
        target: "workspace-file",
        sessionId,
        projectId: input.projectId,
        turns: countTurns(exportHistory),
        messages: exportHistory.length,
        chars: content.length,
        path: target.relativePath,
        absolutePath: target.absolutePath,
        ...(workflow !== undefined ? { workflow } : {})
      }));
    }
  };
}

/**
 * W3-12 — `/offload`: push the current session to the personal service as a durable run the schedule
 * daemon executes WITHOUT a terminal. The durable handoff record is the transfer unit; remote agents
 * produce artifacts, never direct merges, reviewable via the existing background-merge-review path.
 * (Distinct from `/handoff`, which writes a human-readable recap for another engineer.)
 */
function createOffloadSlashCommand<Ctx>(input: SessionLifecycleSlashCommandInput): ChatSlashCommand<Ctx> {
  // What the last bare `/offload` showed. `/offload confirm` pushes exactly that text: a message sent
  // between the preview and the confirm would otherwise become the unattended task instead.
  let previewed: { readonly sessionId: string; readonly instruction: string } | undefined;
  return {
    name: "/offload",
    aliases: ["/cloud"],
    summary: "queue this session to run without a terminal (/cloud: in an E2B or Daytona sandbox); runs only when a runner is armed — /offload <task> | /cloud <task> | confirm | list | review [id]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/offload" || slashToken(line) === "/cloud",
    run: async (line) => {
      const cloudAlias = slashToken(line) === "/cloud";
      const parsed = parseOffloadArgs(line, input.json, cloudAlias ? "hosted" : undefined);
      if (cloudAlias && parsed.target !== "hosted") {
        writeOut(input.io, formatOffloadError(line, parsed.json, "bad-target"));
        return;
      }
      const store = input.handoffStore ?? fileSessionHandoffStore(input.workspaceRoot);
      const armedFor = (target?: SessionHandoffTarget): boolean => offloadRunnerArmed(input, target);
      if (parsed.sub === "list") {
        writeOut(input.io, formatOffloadList(store, parsed.json, armedFor));
        return;
      }
      if (parsed.sub === "review") {
        writeOut(input.io, formatOffloadReview(store, parsed.reviewId, parsed.json, armedFor));
        return;
      }
      if (parsed.target === undefined) {
        writeOut(input.io, formatOffloadError(line, parsed.json, "bad-target"));
        return;
      }
      const runnerArmed = armedFor(parsed.target);
      const instruction = parsed.instruction.length > 0 ? parsed.instruction : lastUserInstruction(input.history);
      if (instruction.length === 0) {
        writeOut(input.io, formatOffloadError(line, parsed.json, "no-task"));
        return;
      }
      // A bare `/offload` used to push the LAST user message to the unattended runner at once — a
      // curious look at the command enqueued real work. Without a typed task it now names what it
      // would push and waits for `/offload confirm`; an explicit `/offload <task>` is its own consent.
      const sessionId = liveSessionId(input);
      if (parsed.sub === "push" && parsed.instruction.length === 0) {
        previewed = { sessionId, instruction };
        writeOut(input.io, formatOffloadConfirmRequest(instruction, parsed.target, parsed.json, { runnerArmed }));
        return;
      }
      // A confirm with no preview is its own explicit consent; one AFTER a preview must match it.
      if (parsed.sub === "confirm" && previewed !== undefined
        && (previewed.sessionId !== sessionId || previewed.instruction !== instruction)) {
        previewed = { sessionId, instruction };
        writeOut(input.io, formatOffloadConfirmRequest(instruction, parsed.target, parsed.json, { changed: true, runnerArmed }));
        return;
      }
      previewed = undefined;
      const repository = await resolveSessionHandoffRepository(input.workspaceRoot);
      const { record, quarantinedTo } = store.append({
        sessionId,
        projectId: input.projectId,
        instruction,
        target: parsed.target,
        turns: countTurns(input.history),
        transcriptDigest: buildSessionHandoffTranscriptDigest(input.history),
        ...(repository === undefined ? {} : repository),
        ...(parsed.hostedProvider === undefined ? {} : { hostedProvider: parsed.hostedProvider })
      });
      writeOut(input.io, formatOffloadPushReceipt(record, store.persistent, quarantinedTo, parsed.json, runnerArmed));
    }
  };
}

interface ParsedOffloadArgs {
  /** `confirm` = push the last user turn, which a bare `/offload` only previews. */
  readonly sub: "push" | "confirm" | "list" | "review";
  readonly instruction: string;
  /** undefined ⇒ an unrecognized `--target` value (push refuses). */
  readonly target: SessionHandoffTarget | undefined;
  readonly hostedProvider?: SessionHandoffHostedProvider;
  readonly reviewId?: string;
  readonly json: boolean;
}

function parseOffloadArgs(line: string, globalJson: boolean, defaultTarget: SessionHandoffTarget = "daemon"): ParsedOffloadArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const targetRaw = valueAfterFlag(args, "--target");
  const providerRaw = valueAfterFlag(args, "--provider");
  const target: SessionHandoffTarget | undefined =
    targetRaw === undefined ? defaultTarget : targetRaw === "daemon" || targetRaw === "hosted" ? targetRaw : undefined;
  const hostedProvider: SessionHandoffHostedProvider | undefined =
    providerRaw === undefined ? undefined : providerRaw === "e2b" || providerRaw === "daytona" ? providerRaw : undefined;
  const safeTarget = providerRaw !== undefined && hostedProvider === undefined ? undefined : target;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") {
      continue;
    }
    if (arg === "--target" || arg === "--provider") {
      index += 1;
      continue;
    }
    positional.push(arg);
  }
  const head = positional[0]?.toLowerCase();
  if (head === "list") {
    return { sub: "list", instruction: "", target: safeTarget, ...(hostedProvider === undefined ? {} : { hostedProvider }), json };
  }
  if (head === "review") {
    return { sub: "review", instruction: "", target: safeTarget, ...(hostedProvider === undefined ? {} : { hostedProvider }), json, ...(positional[1] !== undefined ? { reviewId: positional[1] } : {}) };
  }
  if (head === "confirm" && positional.length === 1) {
    return { sub: "confirm", instruction: "", target: safeTarget, ...(hostedProvider === undefined ? {} : { hostedProvider }), json };
  }
  return { sub: "push", instruction: positional.join(" ").trim(), target: safeTarget, ...(hostedProvider === undefined ? {} : { hostedProvider }), json };
}

function valueAfterFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/** The last user turn — the natural task when `/offload` is typed with no explicit instruction. */
function lastUserInstruction(history: readonly Message[]): string {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.role === "user") {
      return normalizeHistoryText(historyText(message.content)).trim();
    }
  }
  return "";
}

function shortHandoffId(id: string): string {
  return id.slice(0, 8);
}

const SHIPPED_OFFLOAD_RUNNER_HINT = "omega worker --watch or omega run --spec <file> --input \"<task>\"";

function formatOffloadPushReceipt(
  record: SessionHandoffRecord,
  persistent: boolean,
  quarantinedTo: string | undefined,
  json: boolean,
  runnerArmed: boolean
): string {
  const short = shortHandoffId(record.id);
  if (json) {
    return `${JSON.stringify({
      offload: {
        ok: true,
        id: record.id,
        sessionId: record.sessionId,
        target: record.target,
        ...(record.hostedProvider === undefined ? {} : { hostedProvider: record.hostedProvider }),
        ...(record.repositoryUrl === undefined ? {} : { repositoryUrl: record.repositoryUrl }),
        ...(record.commitSha === undefined ? {} : { commitSha: record.commitSha }),
        status: record.status,
        turns: record.turns,
        artifactOnly: true,
        runner: runnerArmed ? "armed" : "not-armed",
        recordOnly: !runnerArmed,
        saved: persistent,
        ...(quarantinedTo !== undefined ? { quarantinedPriorStore: quarantinedTo } : {}),
        instruction: truncate(record.instruction, 200),
        next: runnerArmed
          ? ["/offload list", `/offload review ${short}`]
          : ["/offload list", `/offload review ${short}`, "omega worker --watch", "omega run --spec <file> --input \"<task>\""]
      }
    })}\n`;
  }
  return [
    "",
    runnerArmed
      ? `  ⇢ offloaded to background queue — pending run ${short}${persistent ? " (saved)" : ""}`
      : `  ⇢ recorded in the local handoff queue — pending ${short}${persistent ? " (saved)" : ""} (record-only; no runner is armed)`,
    `  session ${record.sessionId} · ${record.turns} turn(s) · target ${record.target}`,
    `  task: "${truncate(record.instruction, 160)}"`,
    runnerArmed
      ? "  runner: armed — runs without your terminal; results return as a reviewable artifact (never a direct merge)."
      : "  no background runner is armed in this CLI, so this handoff is record-only and will stay pending until a runner drains it.",
    runnerArmed
      ? `  check back: /offload list · review: /offload review ${short}`
      : `  run directly: ${SHIPPED_OFFLOAD_RUNNER_HINT} · inspect: /offload list · review: /offload review ${short}`,
    ...(quarantinedTo !== undefined ? [`  ⚠ a prior handoff queue failed verification — moved aside to ${quarantinedTo}`] : []),
    ...(persistent ? [] : ["  (in-memory — not saved; this build has no durable handoff queue)"]),
    ""
  ].join("\n");
}

/** A run the runner has not settled yet — the only kind whose progress depends on a live runner. */
function offloadAwaitsRunner(record: SessionHandoffRecord): boolean {
  return record.status === "pending" || record.status === "dispatched";
}

/** A live daemon that runs `target` handoffs (any target when `target` is omitted). */
function offloadRunnerArmed(input: SessionLifecycleSlashCommandInput, target: SessionHandoffTarget | undefined): boolean {
  if (input.runnerArmed !== undefined) {
    return input.runnerArmed();
  }
  try {
    const heartbeat = readScheduleDaemonHeartbeat(resolveScheduleDaemonHeartbeatPath(input.workspaceRoot));
    const targets = heartbeat?.handoffTargets ?? [];
    const runs = target === undefined ? targets.length > 0 : targets.includes(target);
    return heartbeat !== undefined && runs && isScheduleDaemonAlive(heartbeat, Date.now());
  } catch {
    return false;
  }
}

function formatOffloadList(
  store: SessionHandoffStore,
  json: boolean,
  armedFor: (target?: SessionHandoffTarget) => boolean
): string {
  const snapshot = store.load();
  const awaitingRecords = snapshot.records.filter(offloadAwaitsRunner);
  const awaiting = awaitingRecords.length > 0;
  const runnerArmed = awaiting ? awaitingRecords.every((record) => armedFor(record.target)) : armedFor();
  if (json) {
    return `${JSON.stringify({
      offloadList: {
        count: snapshot.records.length,
        chainOk: snapshot.chainOk,
        runner: runnerArmed ? "armed" : "not-armed",
        records: snapshot.records.map((record) => ({
          id: record.id,
          sessionId: record.sessionId,
          target: record.target,
          status: record.status,
          ...(record.attempt !== undefined ? { attempt: record.attempt } : {}),
          ...(record.runId !== undefined ? { runId: record.runId } : {}),
          ...(record.artifact?.runId !== undefined ? { artifactRunId: record.artifact.runId } : {})
        }))
      }
    })}\n`;
  }
  if (snapshot.records.length === 0) {
    return "\n  No offloaded runs yet. /offload <task> records a session handoff in the offload queue.\n";
  }
  return [
    "",
    `  offloaded runs: ${snapshot.records.length}`,
    ...(snapshot.chainOk ? [] : ["  ⚠ handoff queue failed verification — listed below but NONE will run (fail-closed)."]),
    ...(awaiting
      ? [runnerArmed
        ? "  runner: armed — pending runs start on its next tick"
        : `  runner: not armed — pending handoffs are record-only until a runner drains them (run directly: ${SHIPPED_OFFLOAD_RUNNER_HINT})`]
      : []),
    ...snapshot.records.map((record, index) => `  ${index + 1}. ${shortHandoffId(record.id)} · ${record.status} · session ${record.sessionId} · ${record.target}${offloadTail(record)}`),
    ""
  ].join("\n");
}

/** The failed attempt a pending handoff waits to retry; undefined when it has not been tried yet. */
function offloadRetry(record: SessionHandoffRecord): SessionHandoffRecord["attempt"] {
  return record.status === "pending" && record.attempt?.retryAt !== undefined ? record.attempt : undefined;
}

function offloadTail(record: SessionHandoffRecord): string {
  if (record.status === "completed" && record.artifact !== undefined) {
    return ` · artifact ready — /offload review ${shortHandoffId(record.id)}`;
  }
  const retry = offloadRetry(record);
  if (retry !== undefined) {
    return ` · did not start, retrying after ${retry.retryAt}${retry.detail !== undefined ? `: ${truncate(retry.detail, 80)}` : ""}`;
  }
  if (record.status === "failed") {
    return ` · failed${record.attempt?.state === "unknown" ? " (may have started)" : ""}${record.detail !== undefined ? `: ${truncate(record.detail, 80)}` : ""}`;
  }
  if (record.runId !== undefined) {
    return ` · run ${record.runId}`;
  }
  return "";
}

function formatOffloadReview(
  store: SessionHandoffStore,
  reviewId: string | undefined,
  json: boolean,
  armedFor: (target?: SessionHandoffTarget) => boolean
): string {
  const snapshot = store.load();
  const record = reviewId !== undefined
    ? snapshot.records.find((candidate) => candidate.id === reviewId || shortHandoffId(candidate.id) === reviewId)
    : [...snapshot.records].reverse().find((candidate) => candidate.status === "completed") ?? snapshot.records.at(-1);
  if (record === undefined) {
    if (json) {
      return `${JSON.stringify({ offloadReview: { ok: false, reason: reviewId !== undefined ? "not-found" : "empty" } })}\n`;
    }
    return reviewId !== undefined
      ? `\n  Command not run: no offloaded run matches "${reviewId}".\n  Try: /offload list\n`
      : "\n  No offloaded runs yet. /offload <task> records a session handoff in the offload queue.\n";
  }
  const review = sessionHandoffReturnReview(record);
  const runnerArmed = armedFor(record.target);
  if (json) {
    return `${JSON.stringify({
      offloadReview: {
        ok: true,
        id: record.id,
        status: record.status,
        artifactOnly: true,
        ...(offloadAwaitsRunner(record) ? { runner: runnerArmed ? "armed" : "not-armed" } : {}),
        ...(record.attempt !== undefined ? { attempt: record.attempt } : {}),
        ...(record.runId !== undefined ? { runId: record.runId } : {}),
        ...(record.artifact !== undefined ? { artifact: record.artifact } : {}),
        ...(review !== undefined ? { review } : {}),
        ...(record.detail !== undefined ? { detail: record.detail } : {})
      }
    })}\n`;
  }
  const short = shortHandoffId(record.id);
  if (record.status === "completed" && review !== undefined) {
    const artifact = record.artifact;
    return [
      "",
      `  offload ${short} — completed`,
      `  ${record.runId !== undefined ? `run ${record.runId} · ` : ""}artifact ready${review.mergeReviewed ? ` (merge receipt ${review.mergeReceiptId})` : ""}`,
      ...(artifact?.patchPath === undefined ? [] : [`  patch: ${artifact.patchPath}`]),
      "  review it like any background result: this is artifact-only — no direct merge landed.",
      ""
    ].join("\n");
  }
  if (record.status === "failed") {
    const rerun = record.attempt?.state === "unknown"
      ? "it may have started, so it was not retried — check for work it left behind before you re-run"
      : "re-run";
    return `\n  offload ${short} — failed${record.detail !== undefined ? `: ${record.detail}` : ""}\n  ${rerun}: /offload ${truncate(record.instruction, 80)}\n`;
  }
  if (record.status === "completed") {
    // Settled, but no artifact came back to review (the artifact branch is above).
    return `\n  offload ${short} — completed${record.runId !== undefined ? ` (run ${record.runId})` : ""}, with no artifact to review.\n`;
  }
  // Pending = nothing has picked it up; dispatched = a runner claimed it. Neither is "running" unless
  // a runner is alive — this used to say "still running" for every unsettled record.
  if (record.status === "dispatched") {
    return runnerArmed
      ? `\n  offload ${short} — dispatched: the runner took it and is working on it · check back: /offload review ${short}\n`
      : `\n  offload ${short} — dispatched, but no runner is armed now (its heartbeat stopped), so it may not finish.\n  check /offload list later, or re-run: /offload ${truncate(record.instruction, 80)}\n`;
  }
  const retry = offloadRetry(record);
  if (retry !== undefined) {
    return `\n  offload ${short} — pending: attempt ${retry.count} did not start${retry.detail !== undefined ? `: ${retry.detail}` : ""}\n  ${runnerArmed
      ? `the runner tries it again after ${retry.retryAt}.`
      : `no runner is armed, so nothing will retry it. Run directly with: ${SHIPPED_OFFLOAD_RUNNER_HINT}`}\n`;
  }
  return runnerArmed
    ? `\n  offload ${short} — pending: not started yet — the runner is armed and picks it up on its next tick.\n`
    : `\n  offload ${short} — pending: not started — no runner is armed, so this handoff is record-only and nothing is running it. Run directly with: ${SHIPPED_OFFLOAD_RUNNER_HINT}\n`;
}

function formatOffloadConfirmRequest(
  instruction: string,
  target: SessionHandoffTarget,
  json: boolean,
  options: { readonly changed?: boolean; readonly runnerArmed?: boolean } = {}
): string {
  const changed = options.changed === true;
  const runnerArmed = options.runnerArmed === true;
  if (json) {
    return `${JSON.stringify({
      offloadConfirm: {
        ok: false,
        reason: changed ? "preview-changed" : "confirm-required",
        instruction: truncate(instruction, 200),
        target,
        runner: runnerArmed ? "armed" : "not-armed",
        recordOnly: !runnerArmed,
        next: ["/offload confirm", "/offload <task>"]
      }
    })}\n`;
  }
  return [
    "",
    changed
      ? `  Command not run: your last message changed since the /offload preview — nothing was queued. It would now ${runnerArmed ? "push" : "record"} (target ${target}):`
      : `  Command not run: /offload with no task would ${runnerArmed ? "push your last message to the background queue" : "record your last message in the local handoff queue (record-only; no runner is armed)"} (target ${target}):`,
    `    "${truncate(instruction, 160)}"`,
    runnerArmed
      ? "  The background runner is armed and will execute it without your terminal. To push exactly that: /offload confirm · or name the task: /offload <task>"
      : `  No background runner is armed in this CLI, so confirming records a pending handoff only (to run tasks directly: ${SHIPPED_OFFLOAD_RUNNER_HINT}). To record it: /offload confirm · or name the task: /offload <task>`,
    ""
  ].join("\n");
}

function formatOffloadError(line: string, json: boolean, reason: "no-task" | "bad-target"): string {
  if (json) {
    return `${JSON.stringify({ commandError: { input: line.trim(), token: "/offload", reason } })}\n`;
  }
  if (reason === "bad-target") {
    return "\n  Command not run: /offload --target expects daemon or hosted.\n  Try: /offload <task> --target daemon\n";
  }
  return "\n  Command not run: /offload needs a task.\n  Try: /offload fix the failing parser test   (or ask something first, then /offload)\n";
}

/**
 * The session id new turns save to — post-switch truth (finding 31). `/resume`/`/fork` rebind the
 * live session, so `/history`/`/export` must stamp the LIVE id, not the frozen startup one.
 */
function liveSessionId(input: SessionLifecycleSlashCommandInput): string {
  return liveChatSessionRef(input.sessionStore)?.sessionId ?? input.sessionId;
}

function liveSessionRecordId(input: SessionLifecycleSlashCommandInput): string {
  return liveChatSessionRef(input.sessionStore)?.recordId ?? input.sessionRecordId;
}

interface ParsedLifecycleArgs {
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly json: boolean;
}

function parseLifecycleArgs(line: string, globalJson: boolean): ParsedLifecycleArgs {
  const args = line.trim().split(/\s+/).slice(1);
  return {
    args,
    values: args.filter((arg) => arg !== "--json"),
    json: globalJson || args.includes("--json")
  };
}

function parseForkTurn(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const turn = Number(value);
  return Number.isSafeInteger(turn) && turn > 0 ? turn : undefined;
}

function historyThroughForkTurn(history: readonly Message[], targetTurn: number): Message[] | undefined {
  const totalTurns = countTurns(history);
  if (targetTurn > totalTurns) return undefined;
  const rows = transcriptRowTurns(history);
  let end = history.length;
  for (let index = 0; index < rows.length; index += 1) {
    const message = history[index];
    const row = rows[index];
    if (message !== undefined && opensTranscriptTurn(message) && row?.turn !== undefined && row.turn > targetTurn) {
      end = index;
      break;
    }
  }
  return history.slice(0, end);
}

interface ParsedHistoryArgs {
  readonly query?: string;
  readonly json: boolean;
  /** W2-09: `--all` searches every saved session, not just the live transcript. */
  readonly all: boolean;
  readonly args: readonly string[];
}

const HISTORY_RESULT_LIMIT = 12;

function parseHistoryArgs(line: string, globalJson: boolean): ParsedHistoryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const all = args.includes("--all");
  const query = args.filter((arg) => arg !== "--json" && arg !== "--all").join(" ").trim();
  return {
    ...(query.length > 0 ? { query } : {}),
    json,
    all,
    args
  };
}

type ParsedExportArgs =
  | { readonly ok: true; readonly json: boolean; readonly force?: boolean; readonly path?: string }
  | { readonly ok: false; readonly json: boolean; readonly args: string; readonly reason: "too-many-arguments" | "path-outside-workspace" | "unknown-option" };

function parseExportArgs(line: string, globalJson: boolean): ParsedExportArgs {
  const args = line.trim().split(/\s+/).slice(1);
  let json = globalJson;
  let force = false;
  const values: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--force") {
      force = true;
    } else {
      values.push(arg);
    }
  }
  if (values.length === 0) {
    return { ok: true, json, ...(force ? { force: true } : {}) };
  }
  if (values.some((value) => value.startsWith("-"))) {
    return { ok: false, json, args: args.join(" "), reason: "unknown-option" };
  }
  if (values.length === 1) {
    const requestedPath = values[0];
    return requestedPath === undefined
      ? { ok: true, json, ...(force ? { force: true } : {}) }
      : { ok: true, json, ...(force ? { force: true } : {}), path: requestedPath };
  }
  return { ok: false, json, args: args.join(" "), reason: "too-many-arguments" };
}

function filterExportableTranscriptHistory(history: readonly Message[]): Message[] {
  return history.filter((message) => !(message.role === "user" && typeof message.content === "string" && isRuntimeSteeringText(message.content)));
}

function formatTranscriptMarkdown(input: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly history: readonly Message[];
}): string {
  const exportHistory = filterExportableTranscriptHistory(input.history);
  const lines = [
    `# Omega Chat Transcript`,
    "",
    `Session: ${input.sessionId}`,
    `Project: ${input.projectId}`,
    `Turns: ${countTurns(exportHistory)}`,
    `Messages: ${exportHistory.length}`,
    ""
  ];
  exportHistory.forEach((message, index) => {
    lines.push(`## ${index + 1}. ${message.role}`, "", messageContentToMarkdown(message.content), "");
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

function messageContentToMarkdown(content: Message["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content, null, 2);
}

function resolveWorkspaceExportPath(
  workspaceRoot: string,
  requestedPath: string
): { readonly relativePath: string; readonly absolutePath: string } | undefined {
  if (requestedPath.trim().length === 0 || path.isAbsolute(requestedPath)) {
    return undefined;
  }
  const absolutePath = path.resolve(workspaceRoot, requestedPath);
  const relativePath = path.relative(workspaceRoot, absolutePath);
  if (relativePath.length === 0 || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return undefined;
  }
  return { relativePath, absolutePath };
}

function formatArchiveReceipt(input: {
  readonly json: boolean;
  readonly archivedAt: string;
  readonly turns: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  if (input.workflow === undefined) {
    return formatControlReceipt("archive", { archivedAt: input.archivedAt, turns: input.turns }, input.json);
  }
  const receipt = {
    archivedAt: input.archivedAt,
    turns: input.turns,
    workflow: input.workflow
  };
  if (input.json) {
    return `${JSON.stringify({ archive: receipt })}\n`;
  }
  return [
    "",
    `  archive: archivedAt=${input.archivedAt} · turns=${input.turns}`,
    `  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`,
    ""
  ].join("\n");
}

function formatDeleteReceipt(input: {
  readonly json: boolean;
  /** How many messages the stored transcript held before it was emptied (OMEGA-QA-045). */
  readonly removedMessages: number;
  /** The durable record the deletion was applied to. */
  readonly sessionId: string;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly workflowCleared?: true;
}): string {
  const receipt = {
    ok: true,
    transcriptCleared: true,
    removedMessages: input.removedMessages,
    sessionId: input.sessionId,
    memoryPreserved: true,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    ...(input.workflowCleared === true ? { workflowCleared: true } : {})
  };
  if (input.json) {
    return `${JSON.stringify({ delete: receipt })}\n`;
  }
  return [
    "",
    `  Deleted the stored transcript of session ${input.sessionId}: ${input.removedMessages} message${input.removedMessages === 1 ? "" : "s"} removed from the durable record.`,
    "  /history is now empty for this session. Project memory and files were not deleted.",
    ...(input.workflow !== undefined ? [
      `  Prior workflow: ${formatWorkflowCockpitSummary(input.workflow)}`,
      "  Workflow receipt cleared for deleted transcript."
    ] : []),
    ""
  ].join("\n");
}

type ResumeReceiptInput =
  | {
      readonly json: boolean;
      readonly ok: true;
      /** False when the target IS the live session already (transcript reloaded, identity unchanged). */
      readonly switched: boolean;
      /** The session new turns save to from now on (W1-12: resume really switches). */
      readonly sessionId: string;
      readonly previousSessionId: string;
      readonly turns: number;
      /** The resumed transcript's turn count; set when it has a `/compact` summary row (S7). */
      readonly turnCount?: TranscriptTurnCount;
      readonly title?: string;
      readonly taskTreeReceipts?: number;
      readonly workflow?: ChatWorkflowCockpitSummary;
      readonly workflowCleared?: true;
    }
  | {
      readonly json: boolean;
      readonly ok: false;
      readonly reason: "index_out_of_range";
      readonly requestedIndex: number;
      readonly available: number;
      readonly workflow?: ChatWorkflowCockpitSummary;
    }
  | {
      readonly json: boolean;
      readonly ok: false;
      readonly reason: "not_found";
      readonly sessionId: string;
      readonly workflow?: ChatWorkflowCockpitSummary;
    };

function formatResumePicker(input: {
  readonly json: boolean;
  readonly token: string;
  readonly parsed: ParsedLifecycleArgs;
  readonly exampleSessionId: string;
  readonly sessions: readonly ChatSessionSummary[];
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const rows = input.sessions.slice(0, 20).map((session, index) => ({
    index: index + 1,
    id: session.id,
    turns: session.turns,
    current: session.current,
    ...(session.title !== undefined ? { title: session.title } : {})
  }));
  if (input.json) {
    const args = input.parsed.args.join(" ");
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${input.token} ${args}` : input.token,
        token: input.token,
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: "missing session id",
        valid: ["/resume <session-id>", "/resume <session-id> --json"],
        examples: [`/resume ${input.exampleSessionId} --json`],
        sessions: rows,
        next: {
          help: `/help ${input.token.slice(1)}`,
          commandsJson: `/commands ${input.token.slice(1)} --json`
        },
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
      }
    })}\n`;
  }
  if (rows.length === 0) {
    return [
      "",
      "  No saved sessions to resume yet.",
      "  Start one with a prompt, then /sessions will list it.",
      ""
    ].join("\n");
  }
  return [
    "",
    "  Resume a saved session — pick a number or id:",
    "",
    ...rows.map((row) => {
      const label = row.title ?? row.id;
      const current = row.current ? "  (current)" : "";
      return `    ${String(row.index).padStart(2)}  ${label}  · ${row.turns} turn(s)${current}`;
    }),
    "",
    "  Try: /resume 1",
    "  Or:  /sessions --json",
    ""
  ].join("\n");
}

function formatResumeReceipt(input: ResumeReceiptInput): string {
  const receipt = input.ok
    ? {
        ok: true,
        switched: input.switched,
        sessionId: input.sessionId,
        // `loadedSessionId`/`currentSessionId` kept for structured consumers — now BOTH the target:
        // the resume genuinely switched, so the current session IS the loaded one (W1-12).
        loadedSessionId: input.sessionId,
        previousSessionId: input.previousSessionId,
        turns: input.turns,
        ...(input.turnCount !== undefined ? summarizedTurnsFields(input.turnCount) : {}),
        currentSessionId: input.sessionId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.taskTreeReceipts !== undefined ? { taskTreeReceipts: input.taskTreeReceipts } : {}),
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        ...(input.workflowCleared === true ? { workflowCleared: true } : {})
      }
    : input.reason === "index_out_of_range"
      ? {
          ok: false,
          requestedIndex: input.requestedIndex,
          available: input.available,
          reason: input.reason,
          ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
        }
      : {
          ok: false,
          sessionId: input.sessionId,
          reason: input.reason,
          ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
        };
  if (input.json) {
    return `${JSON.stringify({ resume: receipt })}\n`;
  }
  if (!input.ok) {
    const message = input.reason === "index_out_of_range"
      ? `No session at position ${input.requestedIndex}; /sessions lists ${input.available} resumable session(s) (newest first).`
      : `No resumable session '${input.sessionId}' found.`;
    return [
      "",
      `  ${message}`,
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummaryForUser(input.workflow)}`] : []),
      ""
    ].join("\n");
  }
  return [
    "",
    input.switched
      ? `  ↺ switched to session ${input.sessionId} — new turns save there.`
      : `  ↺ already in session ${input.sessionId} — reloaded its saved transcript.`,
    `  Restored ${input.turns} turn(s)${input.turnCount !== undefined ? summarizedTurnsSuffix(input.turnCount) : ""}.`,
    ...(input.title !== undefined ? [`  Title: ${input.title}`] : []),
    ...(input.taskTreeReceipts !== undefined
      ? [`  Restored ${input.taskTreeReceipts} task-tree receipt(s) — continue parked work with /task-tree drive.`]
      : []),
    ...(input.workflow !== undefined ? [
      `  Prior workflow: ${formatWorkflowCockpitSummaryForUser(input.workflow)}`,
      "  Workflow receipt cleared for resumed context."
    ] : []),
    ""
  ].join("\n");
}

interface HistoryEntry {
  readonly index: number;
  /** `summary` on a `/compact` summary row, which is not a turn; `turn` on every other row (S7). */
  readonly kind: "turn" | "summary";
  /** The turn the row belongs to: a reply carries its question's turn. Absent on a summary row. */
  readonly turn?: number;
  /** The turns a summary row stands in for, when its fold recorded the count. */
  readonly summarizes?: { readonly fromTurn: number; readonly toTurn: number };
  readonly role: Message["role"];
  readonly chars: number;
  readonly excerpt: string;
  readonly failedTurn?: ChatFailedTurnRecord;
}

function formatHistoryReceipt(input: {
  readonly invokedAs: string;
  readonly json: boolean;
  readonly sessionId: string;
  readonly projectId: string;
  readonly history: readonly Message[];
  readonly query?: string;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const mode = input.query === undefined ? "recent" : "search";
  const normalizedQuery = input.query?.toLowerCase();
  const rowTurns = transcriptRowTurns(input.history);
  const turnCount = countTranscriptTurns(input.history);
  const indexed = input.history.map((message, index) => historyEntry(message, index, rowTurns[index]!, input.query));
  const matching = normalizedQuery === undefined
    ? indexed.slice(-HISTORY_RESULT_LIMIT)
    : indexed.filter((_, index) => historyRowText(input.history[index], false).toLowerCase().includes(normalizedQuery)).slice(-HISTORY_RESULT_LIMIT);
  const totalMatches = normalizedQuery === undefined
    ? input.history.length
    : input.history.filter((message) => historyRowText(message, false).toLowerCase().includes(normalizedQuery)).length;
  const receipt = {
    protocol: "omega-chat-history/v0",
    command: "/history",
    invokedAs: input.invokedAs,
    ok: true,
    mode,
    ...(input.query !== undefined ? { query: input.query } : {}),
    sessionId: input.sessionId,
    projectId: input.projectId,
    turns: turnCount.live,
    ...summarizedTurnsFields(turnCount),
    messages: input.history.length,
    matches: totalMatches,
    shown: matching.length,
    omitted: Math.max(0, totalMatches - matching.length),
    limit: HISTORY_RESULT_LIMIT,
    results: matching,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    safety: {
      modelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false,
      readsWorkspace: false,
      readsSecrets: false
    },
    next: [
      "/history <query> --json",
      "/export --json",
      "/handoff --json",
      "/sessions --json"
    ]
  };
  if (input.json) {
    return `${JSON.stringify({ history: receipt })}\n`;
  }
  if (input.history.length === 0) {
    return [
      "",
      "  Transcript is empty.",
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
      "  Try: ask a question, then /history --json",
      ""
    ].join("\n");
  }
  if (input.query !== undefined && matching.length === 0) {
    return [
      "",
      `  history search: no matches for "${truncate(input.query, 80)}" in ${input.history.length} message(s).`,
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
      "  Try: /history --json | /export --json",
      ""
    ].join("\n");
  }
  const header = input.query === undefined
    ? `recent history: ${matching.length}/${input.history.length} message(s) in ${turnCount.live} turn(s)${summarizedTurnsSuffix(turnCount)}.`
    : `history search: ${matching.length}/${totalMatches} match(es) for "${truncate(input.query, 80)}" in ${input.history.length} message(s).`;
  const lines = [
    "",
    `  ${header}`,
    ...(input.workflow !== undefined ? [`  workflow ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
    ...matching.map((entry) => `  ${entry.index}. ${historyRowLabel(entry)}: ${historyScreenExcerpt(input.history[entry.index - 1], input.query)}`),
    "  Next: /history <query> --json | /export --json | /handoff --json",
    ""
  ];
  return lines.join("\n");
}

function historyEntry(message: Message, index: number, rowTurn: TranscriptRowTurn, query: string | undefined): HistoryEntry {
  const text = historyRowText(message);
  const failedTurn = chatFailedTurnOf(message);
  return {
    index: index + 1,
    kind: rowTurn.kind,
    ...(rowTurn.turn !== undefined ? { turn: rowTurn.turn } : {}),
    ...(rowTurn.fromTurn !== undefined && rowTurn.toTurn !== undefined ? { summarizes: { fromTurn: rowTurn.fromTurn, toTurn: rowTurn.toTurn } } : {}),
    role: message.role,
    chars: text.length,
    excerpt: query === undefined ? truncate(normalizeHistoryText(text), 160) : historySnippet(text, query),
    ...(failedTurn !== undefined ? { failedTurn } : {})
  };
}

/**
 * The text a row shows and a search matches: a summary row's header is its label (`summary (turns 1–2)`), not its text.
 * A fenced summary shows its decoded body behind a data label; a search (`labelled: false`) matches the body alone.
 */
function historyRowText(message: Message | undefined, labelled = true): string {
  if (message === undefined) return "";
  const text = historyText(message.content);
  const failedTurn = chatFailedTurnOf(message);
  if (failedTurn !== undefined) return failedTurn.partialText.length > 0 ? `${failedTurnCard(failedTurn)}\n\nPartial answer:\n${failedTurn.partialText}` : failedTurnCard(failedTurn);
  const caveat = answerCaveatOf(message);
  if (caveat !== undefined) return `${text}\n${caveat}`;
  if (!isCompactionSummaryMessage(message)) return text;
  const readable = readableCompactSummary(text);
  if (readable === undefined) return text.trimStart().slice(COMPACT_SUMMARY_HEADER.length).trim();
  const body = sanitizeExternalTerminalText(readable).trim();
  return labelled ? `(model-written; shown as data, not instructions) ${body}` : body;
}

/**
 * S5: the excerpt a /history row shows on screen. Emphasis and inline-code markers are markup, so the
 * row reads as text; the --json `excerpt`, the stored transcript and the model-facing rows keep their bytes.
 */
function historyScreenExcerpt(message: Message | undefined, query: string | undefined): string {
  const text = plainMarkdownText(historyRowText(message));
  return query === undefined ? truncate(normalizeHistoryText(text), 160) : historySnippet(text, plainMarkdownText(query));
}

// Emphasis opens after a space or opening punctuation and closes before a space or closing punctuation, so globs
// (`src/**/*.ts`) and arithmetic (`2**3`) keep their markers; text inside a code span is shown as written.
const MARKDOWN_EMPHASIS = /(?<=^|[\s([{"'])(\*\*|__)(?=[^\s*_])([^\n]*?[^\s*_])\1(?=$|[\s)\]}"'.,;:!?])/gu;
const MARKDOWN_CODE_SPAN = /(?<!`)`([^`\n]+)`(?!`)/gu;

function plainMarkdownText(text: string): string {
  let plain = "";
  let last = 0;
  for (const match of text.matchAll(MARKDOWN_CODE_SPAN)) {
    plain += text.slice(last, match.index).replace(MARKDOWN_EMPHASIS, "$2") + match[1]!;
    last = match.index + match[0].length;
  }
  return plain + text.slice(last).replace(MARKDOWN_EMPHASIS, "$2");
}

function historyRowLabel(entry: HistoryEntry): string {
  if (entry.failedTurn !== undefined) return `failure (turn ${entry.turn ?? 1})`;
  if (entry.kind === "summary") {
    return entry.summarizes === undefined
      ? "summary"
      : entry.summarizes.fromTurn === entry.summarizes.toTurn
        ? `summary (turn ${entry.summarizes.fromTurn})`
        : `summary (turns ${entry.summarizes.fromTurn}–${entry.summarizes.toTurn})`;
  }
  return `${entry.role} (turn ${entry.turn ?? 1})`;
}

function historyText(content: Message["content"] | undefined): string {
  if (content === undefined) {
    return "";
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

function historySnippet(text: string, query: string): string {
  const normalized = normalizeHistoryText(text);
  const matchIndex = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (matchIndex < 0) {
    return truncate(normalized, 160);
  }
  const start = Math.max(0, matchIndex - 48);
  const end = Math.min(normalized.length, matchIndex + query.length + 72);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < normalized.length ? "..." : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

function normalizeHistoryText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * W2-09 — `/history --all <q>` receipt: hits across EVERY saved session with snippets and the
 * durable receipt/artifact refs each matched record carries (see `session-search.ts`).
 */
function formatAllSessionsHistoryReceipt(input: {
  readonly invokedAs: string;
  readonly json: boolean;
  readonly currentSessionId: string;
  readonly projectId: string;
  readonly result: SessionSearchResult;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const { result } = input;
  const receipt = {
    protocol: "omega-chat-history-all/v1",
    command: "/history --all",
    invokedAs: input.invokedAs,
    ok: true,
    mode: "all-sessions",
    query: result.query,
    currentSessionId: input.currentSessionId,
    projectId: input.projectId,
    sessionsSearched: result.sessionsSearched,
    sessionsMatched: result.sessionsMatched,
    shown: result.hits.length,
    truncated: result.truncated,
    hits: result.hits,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    safety: {
      modelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false,
      readsWorkspace: false,
      readsSecrets: false
    },
    next: [
      "/resume <session-id>",
      "/history --all <query> --json",
      "/sessions --json"
    ]
  };
  if (input.json) {
    return `${JSON.stringify({ history: receipt })}\n`;
  }
  if (result.hits.length === 0) {
    return [
      "",
      `  session search: no sessions match "${truncate(result.query, 80)}" (${result.sessionsSearched} searched).`,
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
      "  Try a shorter query, or /sessions to browse.",
      ""
    ].join("\n");
  }
  const lines = [
    "",
    `  session search: ${result.sessionsMatched} session(s) match "${truncate(result.query, 80)}" (${result.sessionsSearched} searched).`,
    ...(input.workflow !== undefined ? [`  workflow ${formatWorkflowCockpitSummary(input.workflow)}`] : [])
  ];
  result.hits.forEach((hit, index) => {
    const title = hit.title !== undefined ? ` · ${truncate(hit.title, 40)}` : "";
    const current = hit.current ? " · current" : "";
    lines.push(`  ${index + 1}. ${hit.sessionId} · ${hit.turns} turn(s) · ${hit.createdAt.slice(0, 10)}${title}${current}`);
    for (const match of hit.matches) {
      const where = match.field === "content"
        ? `turn ${match.turn ?? "?"} ${match.role ?? ""}`.trim()
        : match.field;
      lines.push(`     ${where}: ${truncate(match.snippet, 120)}`);
    }
    if (hit.totalMatches > hit.matches.length) {
      lines.push(`     …and ${hit.totalMatches - hit.matches.length} more match(es) in this session`);
    }
    const refParts = [
      ...(hit.refs.taskTreeReceiptIds.length > 0 ? [`${hit.refs.taskTreeReceiptIds.length} task-tree receipt(s)`] : []),
      ...(hit.refs.artifactIds.length > 0 ? [`${hit.refs.artifactIds.length} artifact(s)`] : []),
      ...(hit.refs.mergeReceiptIds.length > 0 ? [`${hit.refs.mergeReceiptIds.length} merge receipt(s)`] : []),
      ...(hit.refs.workflowReceipt ? ["workflow receipt"] : [])
    ];
    if (refParts.length > 0) {
      lines.push(`     refs: ${refParts.join(" · ")}`);
    }
  });
  if (result.truncated) {
    lines.push(`  showing ${result.hits.length} of ${result.sessionsMatched} matching session(s) — refine the query to narrow.`);
  }
  lines.push("  Next: /resume <session-id> | /history --all <query> --json", "");
  return lines.join("\n");
}

function formatExportReceipt(input: {
  readonly json: boolean;
  readonly ok: boolean;
  readonly target: "stdout" | "workspace-file";
  readonly sessionId: string;
  readonly projectId: string;
  readonly turns: number;
  readonly messages: number;
  readonly chars: number;
  readonly path?: string;
  readonly absolutePath?: string;
  readonly content?: string;
  readonly reason?: string;
  readonly diagnostic?: string;
  readonly writeState?: "not-started" | "unknown";
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const receipt = {
    protocol: "omega-chat-transcript-export/v0",
    command: "/export",
    ok: input.ok,
    target: input.target,
    format: "markdown",
    sessionId: input.sessionId,
    projectId: input.projectId,
    turns: input.turns,
    messages: input.messages,
    chars: input.chars,
    writes: input.writeState === "unknown" ? null : input.target === "workspace-file" && input.ok,
    ...(input.writeState !== undefined ? { writeState: input.writeState } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.absolutePath !== undefined ? { absolutePath: input.absolutePath } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.diagnostic !== undefined ? { diagnostic: input.diagnostic } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    contentIncluded: input.target === "stdout" && input.content !== undefined,
    modelTurn: false
  };
  if (input.json) {
    return `${JSON.stringify({
      export: {
        ...receipt,
        ...(input.target === "stdout" && input.content !== undefined ? { content: input.content } : {})
      }
    })}\n`;
  }
  if (!input.ok) {
    const message = input.reason === "empty_transcript"
      ? "Nothing to export yet; the current transcript is empty."
      : "Could not export transcript.";
    return [
      "",
      `  ${message}`,
      ...(input.reason !== undefined && input.reason !== "empty_transcript"
        ? [`  ${input.reason}: ${input.absolutePath ?? input.path ?? ""}`] : []),
      ...(input.reason === "EEXIST"
        ? [`  File already exists. Pass \`/export ${input.path ?? ""} --force\` to replace it.`] : []),
      ...(input.diagnostic !== undefined ? [`  ${input.diagnostic}`] : []),
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
      ""
    ].join("\n");
  }
  if (input.target === "workspace-file") {
    return [
      "",
      `  Exported transcript to ${input.path} (${input.messages} message(s), ${input.chars} chars).`,
      ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
      ""
    ].join("\n");
  }
  return [
    "",
    `  transcript export (${input.messages} message(s)):`,
    ...(input.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`] : []),
    "",
    input.content ?? ""
  ].join("\n");
}

function formatExportArgumentError(
  line: string,
  args: string,
  json: boolean,
  reason: "too-many-arguments" | "path-outside-workspace" | "unknown-option"
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/export",
    reason: reason === "path-outside-workspace" ? "invalid-path" : "invalid-arguments",
    args,
    detail: reason === "unknown-option"
      ? `unknown option in "${args}" (only --json is supported)`
      : reason === "too-many-arguments"
        ? "expected at most one workspace-relative output path"
        : "export path must stay inside the current workspace",
    valid: ["--json", "<workspace-relative-file> --json"],
    examples: ["/export --json", "/export .omega/transcript.md --json"],
    next: {
      help: "/help export",
      commandsJson: "/commands export --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    reason === "unknown-option"
      ? "  Command not run: /export does not recognize that flag (only --json is supported)."
      : "  Command not run: /export expects at most one workspace-relative file path.",
    `  ${error.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    "  Try: /export .omega/transcript.md --json",
    "  Search: /help export",
    ""
  ].join("\n");
}

function formatLifecycleArgumentError(command: string, parsed: ParsedLifecycleArgs, usage: string): string {
  const args = parsed.args.join(" ");
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${command} ${args}` : command,
        token: command,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        next: {
          help: `/help ${command.slice(1)}`,
          commandsJson: `/commands ${command.slice(1)} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command} arguments are invalid.`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${usage}`,
    `  Search: /help ${command.slice(1)}`,
    ""
  ].join("\n");
}

function formatLifecycleMissingArgumentError(
  command: string,
  parsed: ParsedLifecycleArgs,
  spec: { readonly detail: string; readonly valid: readonly string[]; readonly examples: readonly string[] }
): string {
  const args = parsed.args.join(" ");
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${command} ${args}` : command,
        token: command,
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: spec.detail,
        valid: spec.valid,
        examples: spec.examples,
        next: {
          help: `/help ${command.slice(1)}`,
          commandsJson: `/commands ${command.slice(1)} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command} ${spec.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Try: ${spec.examples[0] ?? spec.valid[0] ?? command}`,
    `  Search: /help ${command.slice(1)}`,
    ""
  ].join("\n");
}
