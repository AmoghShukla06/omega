import { Box, Text, useStdout } from "ink";
import { memo, useEffect, useState } from "react";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DESIGNER_TUI_THEMES, type DesignerTuiTheme } from "../themes.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { CACHE_TTL_MS, useCacheExpiryClock } from "../cache-expiry-clock.js";
import { formatChatModelLabel, requestedModelName } from "../../session-model-label.js";
import { formatCreditBalanceChip, formatToolCountChip } from "./GatewayStatusHeader.js";
import type { TuiStatus, WithTheme } from "../types.js";

/**
 * The effort tag beside the model: the level in use, shown only when the model takes levels and the level is
 * not the calm default (`medium`) — the line stays essential-only. Exported for tests.
 */
export function statusEffortTag(status: Pick<TuiStatus, "effort" | "effortLevels" | "effortModelDecides">): string | undefined {
  if (status.effortLevels === undefined || status.effortLevels.length === 0 || status.effortModelDecides === true) return undefined;
  const effort = (status.effort ?? "").trim().toLowerCase();
  if (effort.length === 0 || effort === "medium" || !status.effortLevels.includes(effort)) return undefined;
  return effort;
}

/**
 * The fast-tier tag: `» fast` while the route's fast tier is on. Words, not colour alone, so it reads under
 * NO_COLOR and in a monochrome skin. Exported for tests.
 */
export function statusFastTag(status: Pick<TuiStatus, "fast">): string | undefined {
  return status.fast?.on === true ? "» fast" : undefined;
}

/** Spinner cadence (ms). Fast enough to read as motion, slow enough to spare re-renders. */
const SPINNER_TICK_MS = 90;

/** Humanize a token count for the HUD: `840` · `1.5k` · `21k` · `1.2M` — premium/compact, not `tok=21360` debug noise. */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Format a session cost for display: `$0.00` · `<$0.01` (sub-cent) · `$0.21` — 2 decimals, no 4-place over-precision. */
export function fmtCost(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}


/**
 * Warn only when the current route's prompt-cache lifetime has elapsed. The warning is deliberately
 * derived from the last request and the context estimate, so it disappears while a new request is
 * running and never claims a cold-cache cost when the route does not declare a TTL.
 */
export function cacheExpiryWarning(
  status: Pick<TuiStatus, "busy" | "cacheWriteTtl" | "cacheWriteTracking" | "lastRequestAtMs" | "contextUsed">,
  nowMs = Date.now(),
): string | undefined {
  if (
    status.busy ||
    status.cacheWriteTracking === false ||
    status.cacheWriteTtl === undefined ||
    status.lastRequestAtMs === undefined ||
    status.lastRequestAtMs < 0 ||
    !Number.isFinite(status.lastRequestAtMs) ||
    status.contextUsed === undefined ||
    !Number.isFinite(status.contextUsed) ||
    status.contextUsed <= 0
  ) {
    return undefined;
  }
  const expiresAt = status.lastRequestAtMs + CACHE_TTL_MS[status.cacheWriteTtl];
  if (nowMs < expiresAt) return undefined;
  return `⚠ next turn will re-send ~${fmtTokens(status.contextUsed)} uncached tokens; /compact first?`;
}

/**
 * Compact model label: drop the `claude-` prefix. The `@providerId` suffix is operator plumbing
 * (it made the model read as a machine id, e.g. `gemini-3.5-flash@vertex`) — it now lives only in
 * `/overview` and `/status`, never in the always-on HUD.
 */
function modelLabel(model: string): string {
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  return bare.replace(/^claude[-_]/, "");
}

/** Keep workspace identity readable without letting an absolute home path consume the HUD. */
export function shortWorkspacePath(workspacePath: string, home = process.env.HOME): string {
  const normalized = workspacePath.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const shortened = home !== undefined && home.length > 0 && (normalized === home || normalized.startsWith(`${home}/`))
    ? `~${normalized.slice(home.length)}`
    : normalized;
  return shortened.length <= 28 ? shortened : `…${shortened.slice(-27)}`;
}

/** Columns kept free after the workspace identity and the model: separators, context, full-access tag, settled summary. */
const WORKSPACE_TAIL_RESERVE = 36;

/** The compact workspace/worktree identity shown before the model in the always-on HUD. */
export function workspaceStatusLabel(status: Pick<TuiStatus, "workspacePath" | "branch" | "backgroundWorktrees">): string | undefined {
  if (status.workspacePath === undefined && status.branch === undefined && (status.backgroundWorktrees ?? 0) === 0) return undefined;
  const workspace = status.workspacePath === undefined ? undefined : `⌂ ${shortWorkspacePath(status.workspacePath)}`;
  const branch = status.branch === undefined ? undefined : `⑂ ${status.branch}`;
  const worktree = status.branch?.startsWith("omega/worktree/") === true
    ? `wt:${status.branch.slice("omega/worktree/".length)}`
    : undefined;
  const identity = [workspace, branch, worktree].filter((part): part is string => part !== undefined).join(" ");
  const elsewhere = (status.backgroundWorktrees ?? 0) > 0
    ? `+${status.backgroundWorktrees} lane${status.backgroundWorktrees === 1 ? "" : "s"} elsewhere`
    : undefined;
  return [identity, elsewhere].filter((part): part is string => part !== undefined).join(" · ");
}

/**
 * Plain words for the permission-mode chip: "default"/"on-request" say nothing to a new user — what
 * they MEAN is that Omega asks before acting. Exported for tests. Unknown modes pass through as-is
 * (mode ids are stable API; only the display copy is translated).
 */
export function permissionModeChipLabel(mode: string): string {
  if (mode === "default" || mode === "on-request") return "asks first";
  if (mode === "full-access") return "⚠ full access"; // plain words; stays red + bold below — must not be missable
  return mode; // auto-edit · read-only · plan — already plain words
}

/** Context-fill color by pressure, using only the three theme context tones. */
function ctxColor(pct: number, theme: WithTheme["theme"]): string {
  if (pct >= 95) {
    return theme.ctxBad;
  }
  if (pct >= 80) {
    return theme.ctxWarn;
  }
  return theme.ctxGood;
}

/** Animated spinner; cycles the given frame set (default braille) while `busy`, clears on unmount/idle. */
function Spinner({ color, frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL }: { color: string; frames?: readonly string[]; motion?: MotionLevel }) {
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  const [index, setIndex] = useState(0);
  // Motion-routed (W2-12): motion.ts owns the timer; `off` holds frame 0 (static), `reduced` slows it.
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: SPINNER_TICK_MS, onTick: () => setIndex((n) => (n + 1) % cels.length) }),
    [motion, cels.length],
  );
  return <Text color={color}>{cels[index % cels.length] ?? cels[0]}</Text>;
}

/** A muted ` · ` segment divider. */
function Sep({ color, backgroundColor }: { color: string; backgroundColor?: string | undefined }) {
  return <Text color={color} {...(backgroundColor !== undefined ? { backgroundColor } : {})}>{" · "}</Text>;
}

/**
 * The bottom status row for the chat TUI — ONE dim line, essential-only (CALM DEFAULT, 2026-07-05):
 * workspace identity · model · (⚠ full access when on) · context%. Everything else — effort, agents,
 * sandbox, token totals, cost, route internals, provider ids — lives behind `/status` and `/overview`,
 * which carry the full truth. The ONE posture kept always-on
 * is the full-access danger tag: it silently auto-approves irreversible actions, so it must scream.
 *
 * `society`/`societyCounts`/`costBudgetUsd`/`frames` remain in the prop type so App.tsx's call site is
 * untouched; only `frames`/`motion` drive rendering now (the rest are intentionally not consumed).
 */
export const StatusBar = memo(function StatusBar({ theme, status, columns, frames, motion = DEFAULT_MOTION_LEVEL, keys, settle }: WithTheme & { status: TuiStatus; columns: number; keys?: string; frames?: readonly string[]; society?: boolean; societyCounts?: { readonly agents: number; readonly tools: number }; costBudgetUsd?: number; motion?: MotionLevel; settle?: StatusBarSettle }) {
  const { stdout } = useStdout();
  const effectiveColumns = stdout?.isTTY && (stdout.columns ?? 0) > 0 ? Math.min(columns, stdout.columns) : columns;
  const statusWidth = stdout?.isTTY === true && stdout.columns === effectiveColumns ? ("100%" as const) : Math.max(1, Math.floor(effectiveColumns || 1));
  // `/statusline off` hides the HUD. The receipt used to say `statusline=off` while the bar stayed on
  // screen, because nothing downstream of `state.statusline` ever read the flag (OMEGA-QA-020).
  // The ONE exception is the full-access danger tag: it is a safety posture, not HUD information.
  // Hiding it with the rest left nothing on screen to say every action was being auto-approved.
  const { backgroundColor: lightBg, footerTextColor } = resolveStatusBarSurface(theme);
  const bgProps = lightBg !== undefined ? { backgroundColor: lightBg } : {};
  const cacheClockMs = useCacheExpiryClock(status);
  const cacheWarning = cacheExpiryWarning(status, cacheClockMs);

  if (status.statusline === false) {
    if (status.mode !== "full-access" && status.temporaryPermissionMode === undefined) return null;
    const label = status.temporaryPermissionMode === undefined
      ? permissionModeChipLabel("full-access")
      : `⚠ ${permissionModeChipLabel(status.temporaryPermissionMode.mode)} · this task → ${permissionModeChipLabel(status.temporaryPermissionMode.restoreTo)}`;
    return (
      <Box width={statusWidth}>
        <Text wrap="truncate-end" color={theme.danger} bold {...bgProps}>{label}</Text>
      </Box>
    );
  }
  // A card that owns the keyboard shows its own keys here, in place of the model and context.
  if (keys !== undefined) {
    return (
      <Box width={statusWidth}>
        <Text wrap="wrap" color={footerTextColor} {...bgProps}>{keys}</Text>
      </Box>
    );
  }
  const label = status.statusLabel || (status.busy ? "working" : "ready");
  // The settled summary goes LAST: the line truncates from the right, so on a narrow terminal it gives
  // way before the model, the full-access tag or the context figure.
  const showSettle = !status.busy && settle !== undefined && SETTLE_SHOWN_OVER.has(status.statusLabel ?? "");
  // The compact id, then the name typed for it while that id is current: `fable-5-1 (from fable)`.
  const model = formatChatModelLabel(modelLabel(status.model), requestedModelName(status.model, status.requestedModel));
  // The workspace identity gives way first: on a narrow terminal it would push the model, the context
  // figure and the settled summary off the clipped line, so it shows only when they still fit after it.
  const workspaceLabel = workspaceStatusLabel(status);
  const workspace = workspaceLabel !== undefined
    && workspaceLabel.length + model.length + WORKSPACE_TAIL_RESERVE <= effectiveColumns
    ? workspaceLabel
    : undefined;

  const hasContext =
    status.keylessFallback !== true &&
    status.contextMax !== undefined &&
    status.contextMax > 0 &&
    status.contextUsed !== undefined;
  const pct = hasContext ? Math.round((status.contextUsed! / status.contextMax!) * 100) : 0;
  // The ledger starts with a chars/4 estimate and flips this flag after provider usage anchors it.
  // Keep the marker explicit: a bare percentage invites users to treat an estimate as exact.
  const contextPctLabel = hasContext ? `${status.contextSegments?.estimated === true ? "~" : ""}${pct}%` : "";

  // ONE clipped line: a fixed-width Box + a single `truncate-end` Text wrapping every (Text-only) segment. This
  // GUARANTEES the HUD never wraps mid-word onto a second row. The line is essential-only, so truncation is
  // a hard safety net only (it would cut the context% tail first, never the spinner/label/model).
  return (
    <Box width={statusWidth}>
      <Text wrap="truncate-end" {...bgProps}>
      {/* CALM DEFAULT (2026-07-05): the always-on line is essential-only — status · model · context%.
          Everything else (effort, agents, branch, background, sandbox, token totals) moved to `/status`
          and `/overview`, which already carry the full truth. The ONE exception that stays always-on is
          the full-access danger tag: it silently auto-approves irreversible actions, so it must scream. */}

      {/* NO spinner or "working"/"thinking" here (2026-07-05): the WorkingIndicator / StreamingAssistant /
          society line already own the ONE animated working signal — a status-bar spinner made "thinking"
          appear twice. The status line stays quiet info; only a terminal non-ready idle state
          (interrupted/error) surfaces, and that is not the animated working state. */}
      {showSettle ? null : !status.busy && status.statusLabel !== undefined && status.statusLabel.length > 0 && status.statusLabel !== "ready" ? (
        <>
          <Text color={footerTextColor} {...bgProps}>{status.statusLabel}</Text>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
        </>
      ) : null}

      {/* Live Gateway user/org badge when Gateway status is populated on TuiStatus. */}
      {status.gateway !== undefined ? (
        <>
          <Text color={status.gateway.authenticated ? theme.success : theme.warn} bold>
            {status.gateway.authenticated ? "● " : "○ "}
          </Text>
          <Text color={status.gateway.authenticated ? theme.text : theme.warn}>
            {status.gateway.authenticated
              ? (status.gateway.orgName
                  ? `${status.gateway.userName || status.gateway.userEmail || "Account"} · ${status.gateway.orgName}`
                  : (status.gateway.userName || status.gateway.userEmail || "Gateway"))
              : "Guest · /login"}
          </Text>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
        </>
      ) : null}

      {/* Workspace identity stays visible after launch: path + branch, with a count when lanes edit elsewhere. */}
      {workspace !== undefined ? (
        <>
          <Text color={footerTextColor} {...bgProps}>{workspace}</Text>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
        </>
      ) : null}

      {/* Model — compact name only. With no model bound (the keyless fallback) it says how to connect one. */}
      {status.keylessFallback === true ? (
        <Text color={theme.warn}>{"offline echo — /login to connect a model"}</Text>
      ) : (
        <Text color={theme.text} bold {...bgProps}>{model}</Text>
      )}
      {cacheWarning !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.warn} bold {...bgProps}>{cacheWarning}</Text>
        </>
      ) : null}

      {/* Live Gateway credit balance & real-time session spend (e.g. `$24.82 cr · -$0.014`). */}
      {status.gateway?.authenticated === true && formatCreditBalanceChip(status.gateway.balanceUsd, status.gateway.sessionSpendUsd) !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text
            color={
              (status.gateway.balanceUsd ?? 0) <= 0
                ? theme.danger
                : (status.gateway.balanceUsd ?? 0) < 1
                  ? theme.warn
                  : theme.success
            }
            bold
          >
            {formatCreditBalanceChip(status.gateway.balanceUsd, status.gateway.sessionSpendUsd)}
          </Text>
        </>
      ) : null}

      {/* Memory/Dreaming posture badge when populated. */}
      {status.dreaming !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={status.dreaming.status === "running" ? theme.accentBright : footerTextColor} {...bgProps}>
            {status.dreaming.status === "running"
              ? "☾ dreaming"
              : status.dreaming.enabled
                ? "☾ dream"
                : "☾ dream off"}
          </Text>
        </>
      ) : null}

      {/* Available tool count badge when populated. */}
      {formatToolCountChip(status.toolCount) !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{`⚡ ${formatToolCountChip(status.toolCount)}`}</Text>
        </>
      ) : null}

      {/* A task-scoped computer-use elevation is temporary, so keep both the danger and the restore target
          visible while it runs. */}
      {status.temporaryPermissionMode !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.danger} bold {...bgProps}>{`⚠ ${permissionModeChipLabel(status.temporaryPermissionMode.mode)} · this task → ${permissionModeChipLabel(status.temporaryPermissionMode.restoreTo)}`}</Text>
        </>
      ) : status.mode === "full-access" ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.danger} bold {...bgProps}>{permissionModeChipLabel(status.mode)}</Text>
        </>
      ) : null}

      {/* Model-aware effort (only off the calm default) and the fast tier while it is on: what the next turn
          is billed and paced at. After the full-access tag, so a narrow terminal truncates these before it. */}
      {status.keylessFallback !== true && statusEffortTag(status) !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{statusEffortTag(status)}</Text>
        </>
      ) : null}
      {status.keylessFallback !== true && statusFastTag(status) !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.accentBright} bold {...bgProps}>{statusFastTag(status)}</Text>
        </>
      ) : null}

      {/* Context — a LABELLED percentage, pressure-colored (green/amber/rose). No bar. WOW-4: the bare
          number read as "5%" of nothing on a first run; every comparable CLI names this figure
          ("context: 0%" / "ctx --"). Three extra cells buy a first-time reader the meaning. */}
      {(status.cacheReadInputTokens ?? 0) > 0 || (status.cacheWriteInputTokens ?? 0) > 0 ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>
            {`cache ${fmtTokens(status.cacheReadInputTokens ?? 0)}r/${fmtTokens(status.cacheWriteInputTokens ?? 0)}w${status.cacheHitRate === undefined ? "" : ` · ${Math.round(status.cacheHitRate * 100)}% hit`}${status.cacheMissNotice === undefined ? "" : " · ⚠ drop"}`}
          </Text>
        </>
      ) : null}

      {hasContext ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{"ctx "}</Text>
          <Text color={ctxColor(pct, theme)} {...bgProps}>{contextPctLabel}</Text>
          {/* Usage against the window the model really has (its catalog or model-registry-overlay size); the tail is
              what a narrow terminal truncates first. */}
          <Text color={footerTextColor} {...bgProps}>{` ${contextUsageTail(status.contextUsed!, status.contextMax!)}`}</Text>
        </>
      ) : null}
      {showSettle ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={settle!.outcome === "done" ? theme.success : settle!.outcome === "failed" ? theme.danger : footerTextColor} {...bgProps}>{settle!.text}</Text>
        </>
      ) : null}
      </Text>
    </Box>
  );
});

/** `(42k / 200k)`: the context the next call carries against the model's window, as the status bar shows it. */
export function contextUsageTail(used: number, max: number): string {
  return `(${fmtTokens(used)} / ${fmtTokens(max)})`;
}

/**
 * How the last busy period ended, shown at the left of the idle status line until the next one
 * starts: `✓ done in 12s · 3 tools · ~1.2k tokens`, `✗ failed after 4s — rate limited`,
 * `■ interrupted after 9s` (use-live-activity.ts). It replaces only the plain closing labels; any
 * other idle label (a login hint, `no backend`) is the more useful thing to show and stays.
 */
export interface StatusBarSettle {
  readonly text: string;
  readonly outcome: "done" | "failed" | "interrupted";
}

const SETTLE_SHOWN_OVER: ReadonlySet<string> = new Set(["", "ready", "interrupted", "failed", "error"]);

/**
 * Resolves whether the active theme is a light theme that requires an explicit light surface
 * background canvas behind the footer and key hints so dark text stays readable on dark terminals.
 */
export function resolveStatusBarSurface(theme: WithTheme["theme"]): {
  readonly isLightTheme: boolean;
  readonly backgroundColor: string | undefined;
  readonly footerTextColor: string;
} {
  const maybeDesigner = theme as Partial<DesignerTuiTheme>;
  if (maybeDesigner.appearance === "light") {
    return {
      isLightTheme: true,
      backgroundColor: Object.hasOwn(maybeDesigner, "surface") ? (maybeDesigner.surface ?? theme.panel) : theme.panel,
      footerTextColor: theme.text
    };
  }
  const designerTheme = Object.values(DESIGNER_TUI_THEMES).find(
    (candidate) => candidate.text === theme.text && candidate.muted === theme.muted
  );
  const isLightTheme = designerTheme?.appearance === "light";
  return {
    isLightTheme,
    backgroundColor: isLightTheme ? designerTheme?.surface : undefined,
    footerTextColor: isLightTheme ? theme.text : theme.muted
  };
}
