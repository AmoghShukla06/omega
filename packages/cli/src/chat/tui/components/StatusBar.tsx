import { Box, Text, useStdout } from "ink";
import { memo, useEffect, useState } from "react";
import stringWidth from "string-width";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DESIGNER_TUI_THEMES, type DesignerTuiTheme } from "../themes.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { CACHE_TTL_MS, useCacheExpiryClock } from "../cache-expiry-clock.js";
import { formatChatModelLabel, modelWithProvider, requestedModelName } from "../../session-model-label.js";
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
 * The model in the room the line has, longest form that fits first: the whole route, the route without its middle
 * (`gateway/…/llama-3.1-70b`), the short id, the last part of the id, and then the end of that part. `room` leaves the
 * rest of the line whole. When no form fits there, the model may take up to `limit`, which leaves the permission mode whole.
 */
function fitModelLabel(route: string, model: string, requestedName: string | undefined, room: number, limit: number): string {
  const short = modelLabel(model);
  const last = short.slice(short.lastIndexOf("/") + 1);
  const whole = route === model ? short : route;
  const parts = route.split("/");
  const forms = [
    formatChatModelLabel(whole, requestedName),
    whole,
    ...(route !== model && parts.length > 2 ? [`${parts[0]}/…/${parts.at(-1)}`] : []),
    short,
    last
  ];
  const fitting = forms.find((form) => stringWidth(form) <= room) ?? forms.find((form) => stringWidth(form) <= limit);
  if (fitting !== undefined) return fitting;
  let end = [...last];
  while (end.length > 0 && stringWidth(end.join("")) >= limit) end = end.slice(1);
  return `…${end.join("")}`;
}

/** The tag for the permission mode in force, or undefined for the default, which asks first. */
function permissionModeTag(status: Pick<TuiStatus, "mode" | "temporaryPermissionMode">): { readonly text: string; readonly danger: boolean } | undefined {
  // A task-scoped computer-use elevation is temporary, so it names the restore target too.
  const task = status.temporaryPermissionMode;
  if (task !== undefined) return { text: `⚠ ${permissionModeChipLabel(task.mode)} · this task → ${permissionModeChipLabel(task.restoreTo)}`, danger: true };
  if (status.mode === "full-access") return { text: permissionModeChipLabel(status.mode), danger: true };
  return status.mode === "plan" || status.mode === "auto-edit" ? { text: permissionModeChipLabel(status.mode), danger: false } : undefined;
}

/** Shown in the model's place while no model is connected. */
const OFFLINE_LABEL = "offline echo — /login to connect a model";

/** The narrowest a model name may get before the full-access tag goes to the front of the line instead. */
const MIN_MODEL_WIDTH = 8;

/**
 * Plain words for the permission-mode chip: "default"/"on-request" say nothing to a new user — what
 * they MEAN is that Omega asks before acting. Exported for tests. Unknown modes pass through as-is
 * (mode ids are stable API; only the display copy is translated).
 */
export function permissionModeChipLabel(mode: string): string {
  if (mode === "default" || mode === "on-request") return "asks first";
  if (mode === "full-access") return "⚠ full access"; // plain words; stays red + bold below — must not be missable
  if (mode === "plan") return "plan (read-only)"; // the word alone does not say that nothing will be changed
  return mode; // auto-edit · read-only — already plain words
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
 * workspace identity · model · (⚠ full access when on) · context%. Everything else — agents, sandbox, token
 * totals, cost, route internals, provider ids — lives behind `/status` and `/overview`, which carry the full
 * truth. The permission mode shows when it is not the default that asks first: full access as a danger tag,
 * because it silently auto-approves irreversible actions, and plan or auto-edit in the bar's own color, because
 * Shift+Tab changes them with one key.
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

  const modeTag = permissionModeTag(status);
  if (status.statusline === false) {
    if (modeTag?.danger !== true) return null;
    return (
      <Box width={statusWidth}>
        <Text wrap="truncate-end" color={theme.danger} bold {...bgProps}>{modeTag.text}</Text>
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
  const hasContext =
    status.keylessFallback !== true &&
    status.contextMax !== undefined &&
    status.contextMax > 0 &&
    status.contextUsed !== undefined;
  const pct = hasContext ? Math.round((status.contextUsed! / status.contextMax!) * 100) : 0;
  // The ledger starts with a chars/4 estimate and flips this flag after provider usage anchors it.
  // Keep the marker explicit: a bare percentage invites users to treat an estimate as exact.
  const contextPctLabel = hasContext ? `${status.contextSegments?.estimated === true ? "~" : ""}${pct}%` : "";

  const idleLabel = !showSettle && !status.busy && status.statusLabel !== undefined && status.statusLabel.length > 0 && status.statusLabel !== "ready" ? status.statusLabel : undefined;
  const account = status.gateway === undefined ? undefined
    : !status.gateway.authenticated ? "Guest · /login"
    : status.gateway.orgName
      ? `${status.gateway.userName || status.gateway.userEmail || "Account"} · ${status.gateway.orgName}`
      : (status.gateway.userName || status.gateway.userEmail || "Gateway");
  const credit = status.gateway?.authenticated === true ? formatCreditBalanceChip(status.gateway.balanceUsd, status.gateway.sessionSpendUsd) : undefined;
  const dreaming = status.dreaming === undefined ? undefined
    : status.dreaming.status === "running" ? "☾ dreaming" : status.dreaming.enabled ? "☾ dream" : "☾ dream off";
  const toolCount = formatToolCountChip(status.toolCount);
  const tools = toolCount !== undefined ? `⚡ ${toolCount}` : undefined;
  const effort = status.keylessFallback !== true ? statusEffortTag(status) : undefined;
  const fast = status.keylessFallback !== true ? statusFastTag(status) : undefined;
  const cacheUse = (status.cacheReadInputTokens ?? 0) > 0 || (status.cacheWriteInputTokens ?? 0) > 0
    ? `cache ${fmtTokens(status.cacheReadInputTokens ?? 0)}r/${fmtTokens(status.cacheWriteInputTokens ?? 0)}w${status.cacheHitRate === undefined ? "" : ` · ${Math.round(status.cacheHitRate * 100)}% hit`}${status.cacheMissNotice === undefined ? "" : " · ⚠ drop"}`
    : undefined;

  // The line is cut at its end, so the model gives way to what follows it: a long route must not push the
  // full-access tag off the screen. Each segment beside the model costs its text and one ` · `; the `…` of the cut costs one more.
  const widthOf = (...segments: readonly (string | undefined)[]): number =>
    segments.reduce((sum, text) => (text === undefined ? sum : sum + stringWidth(text) + 3), 0);
  const beforeModel = widthOf(idleLabel, account === undefined ? undefined : `● ${account}`);
  const beforeTag = widthOf(credit, dreaming, tools);
  const tagLimit = Math.max(1, Math.floor(effectiveColumns || 1)) - 1 - beforeModel - beforeTag - widthOf(modeTag?.text);
  // A signed-in account with a long name can fill the line before the model, so then the danger tag goes first.
  const modeTagFirst = modeTag?.danger === true && tagLimit < (status.keylessFallback === true ? stringWidth(OFFLINE_LABEL) : MIN_MODEL_WIDTH);
  const limit = modeTagFirst ? tagLimit + beforeTag : tagLimit;
  const room = limit - widthOf(effort, fast, cacheUse, hasContext ? `ctx ${contextPctLabel}` : undefined);
  // The compact id, then the name typed for it while that id is current: `fable-5-1 (from fable)`.
  // From 80 columns the provider goes before the id when the id does not say who serves it (`fx/gpt-4o`); narrower, the settled summary needs the room.
  const route = effectiveColumns >= 80 ? modelWithProvider(status.model, status.vendor) : status.model;
  const model = fitModelLabel(route, status.model, requestedModelName(status.model, status.requestedModel), room, limit);
  // The workspace identity gives way first: on a narrow terminal it would push the model, the permission mode, the
  // context figure and the settled summary off the clipped line, so it shows only when they still fit after it.
  const workspaceLabel = workspaceStatusLabel(status);
  const afterModel = beforeTag + widthOf(modeTag?.text, cacheWarning, effort, fast, cacheUse, hasContext ? `ctx ${contextPctLabel} ${contextUsageTail(status.contextUsed!, status.contextMax!)}` : undefined, showSettle ? settle!.text : undefined);
  const workspace = workspaceLabel !== undefined
    && stringWidth(workspaceLabel) + stringWidth(model) + WORKSPACE_TAIL_RESERVE <= effectiveColumns
    && beforeModel + widthOf(workspaceLabel) + stringWidth(status.keylessFallback === true ? OFFLINE_LABEL : model) + afterModel <= effectiveColumns
    ? workspaceLabel
    : undefined;
  const modeTagText = modeTag === undefined ? null : (
    <Text color={modeTag.danger ? theme.danger : footerTextColor} bold={modeTag.danger} {...bgProps}>{modeTag.text}</Text>
  );

  // ONE clipped line: a fixed-width Box + a single `truncate-end` Text wrapping every (Text-only) segment. This
  // GUARANTEES the HUD never wraps mid-word onto a second row. The line is essential-only, so truncation is
  // a hard safety net only (it would cut the context% tail first, never the spinner/label/model).
  return (
    <Box width={statusWidth}>
      <Text wrap="truncate-end" {...bgProps}>
      {/* CALM DEFAULT (2026-07-05): the always-on line is essential-only — status · model · context%.
          Everything else (effort, agents, branch, background, sandbox, token totals) moved to `/status`
          and `/overview`, which already carry the full truth. The permission mode stays when it is not the
          default. */}

      {/* NO spinner or "working"/"thinking" here (2026-07-05): the WorkingIndicator / StreamingAssistant /
          society line already own the ONE animated working signal — a status-bar spinner made "thinking"
          appear twice. The status line stays quiet info; only a terminal non-ready idle state
          (interrupted/error) surfaces, and that is not the animated working state. */}
      {modeTagFirst ? (
        <>
          {modeTagText}
          <Sep color={footerTextColor} backgroundColor={lightBg} />
        </>
      ) : null}
      {idleLabel !== undefined ? (
        <>
          <Text color={footerTextColor} {...bgProps}>{idleLabel}</Text>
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
            {account}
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
        <Text color={theme.warn}>{OFFLINE_LABEL}</Text>
      ) : (
        <Text color={theme.text} bold {...bgProps}>{model}</Text>
      )}

      {/* Live Gateway credit balance & real-time session spend (e.g. `$24.82 cr · -$0.014`). */}
      {credit !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text
            color={
              (status.gateway?.balanceUsd ?? 0) <= 0
                ? theme.danger
                : (status.gateway?.balanceUsd ?? 0) < 1
                  ? theme.warn
                  : theme.success
            }
            bold
          >
            {credit}
          </Text>
        </>
      ) : null}

      {/* Memory/Dreaming posture badge when populated. */}
      {status.dreaming !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={status.dreaming.status === "running" ? theme.accentBright : footerTextColor} {...bgProps}>
            {dreaming}
          </Text>
        </>
      ) : null}

      {/* Available tool count badge when populated. */}
      {tools !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{tools}</Text>
        </>
      ) : null}

      {/* A task-scoped computer-use elevation is temporary, so keep both the danger and the restore target
          visible while it runs. Full access is the danger tag: silent auto-approve of irreversible actions must be
          impossible to miss. The other modes that are not the default get a quiet tag; the default shows nothing. */}
      {modeTagText !== null && !modeTagFirst ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          {modeTagText}
        </>
      ) : null}

      {/* The cold-cache warning is long: after the permission mode, so a narrow terminal cuts the warning and not the mode. */}
      {cacheWarning !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.warn} bold {...bgProps}>{cacheWarning}</Text>
        </>
      ) : null}

      {/* Model-aware effort (only off the calm default) and the fast tier while it is on: what the next turn
          is billed and paced at. After the full-access tag, so a narrow terminal truncates these before it. */}
      {effort !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{effort}</Text>
        </>
      ) : null}
      {fast !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={theme.accentBright} bold {...bgProps}>{fast}</Text>
        </>
      ) : null}

      {/* Context — a LABELLED percentage, pressure-colored (green/amber/rose). No bar. WOW-4: the bare
          number read as "5%" of nothing on a first run; every comparable CLI names this figure
          ("context: 0%" / "ctx --"). Three extra cells buy a first-time reader the meaning. */}
      {cacheUse !== undefined ? (
        <>
          <Sep color={footerTextColor} backgroundColor={lightBg} />
          <Text color={footerTextColor} {...bgProps}>{cacheUse}</Text>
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
