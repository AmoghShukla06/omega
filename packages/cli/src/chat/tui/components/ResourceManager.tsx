import { Box, Text, useInput, useStdout } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { truncateText } from "../../utils.js";
import { boundedOverlayWidth } from "./overlay-width.js";
import { ownField } from "../../../own-fields.js";

/** The shared manager's five durable resource surfaces. */
export type ResourceManagerTabId = "agents" | "skills" | "memory" | "schedules" | "sessions";

export interface ResourceManagerItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly status?: string;
  /** False keeps this row out of the tab's delete gesture (for example a session that is not the open one). */
  readonly canDelete?: boolean;
}

export interface ResourceManagerTab {
  readonly id: ResourceManagerTabId;
  readonly label: string;
  readonly items: readonly ResourceManagerItem[];
  readonly loading?: boolean;
  readonly emptyLabel?: string;
  /** The common CRUD keys are available on every tab; these flags control destructive affordances. */
  readonly canCreate?: boolean;
  readonly canEdit?: boolean;
  readonly canDelete?: boolean;
  /** What confirming a delete does on this tab, shown in the confirm hint ("cancel this schedule"). */
  readonly deleteLabel?: string;
}

export type ResourceManagerAction = "open" | "create" | "edit" | "delete";

export interface ResourceManagerProps extends WithTheme {
  readonly tabs: readonly ResourceManagerTab[];
  readonly columns?: number;
  readonly rows?: number;
  readonly onAction: (
    tab: ResourceManagerTabId,
    item: ResourceManagerItem,
    action: ResourceManagerAction,
  ) => void;
  readonly onClose: () => void;
}

/** Filter manager rows by the same human-visible fields the list renders (pure, testable). */
export function filterResourceManagerItems(
  items: readonly ResourceManagerItem[],
  query: string,
): readonly ResourceManagerItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  return items.filter(
    (item) =>
      item.id.toLowerCase().includes(needle) ||
      item.label.toLowerCase().includes(needle) ||
      (item.detail?.toLowerCase().includes(needle) ?? false) ||
      (ownField(item, "status")?.toLowerCase().includes(needle) ?? false),
  );
}

/** The non-text actions owned by the manager (pure, shared by the component tests). */
export type ResourceManagerKey = {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
};

export type ResourceManagerKeyAction =
  | { readonly kind: "cancel" }
  | { readonly kind: "open" }
  | { readonly kind: "create" }
  | { readonly kind: "edit" }
  | { readonly kind: "delete" }
  | { readonly kind: "move"; readonly delta: number }
  | { readonly kind: "tab"; readonly delta: number }
  | { readonly kind: "noop" };

export function resourceManagerKeyAction(
  input: string,
  key: ResourceManagerKey,
): ResourceManagerKeyAction {
  if (key.escape || (key.ctrl && input === "c") || input === "q") return { kind: "cancel" };
  if (key.return || input === "o") return { kind: "open" };
  if (input === "c") return { kind: "create" };
  if (input === "e") return { kind: "edit" };
  if (input === "d") return { kind: "delete" };
  if (key.upArrow || input === "k") return { kind: "move", delta: -1 };
  if (key.downArrow || input === "j") return { kind: "move", delta: 1 };
  if (key.leftArrow || (key.tab && key.shift)) return { kind: "tab", delta: -1 };
  if (key.rightArrow || key.tab) return { kind: "tab", delta: 1 };
  return { kind: "noop" };
}

function canDeleteRow(tab: ResourceManagerTab, item: ResourceManagerItem): boolean {
  return tab.canDelete === true && item.canDelete !== false;
}

const MAX_VISIBLE_ROWS = 12;
const MANAGER_MAX_WIDTH = 112;

/**
 * A common, keyboard-first browser for the resources that previously each had their own surface.
 * It deliberately delegates mutations to the host: the manager owns navigation, filtering and the
 * confirmation gesture, while the existing slash/controller commands remain the source of truth.
 */
export function ResourceManager({
  theme,
  tabs,
  columns,
  rows,
  onAction,
  onClose,
}: ResourceManagerProps) {
  const { stdout } = useStdout();
  const [tabIndex, setTabIndex] = useState(0);
  const [query, setQuery] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [selection, setSelection] = useState(0);
  const [confirmId, setConfirmId] = useState<string | undefined>(undefined);
  const live = useRef({
    tabIndex: 0,
    query: "",
    filtering: false,
    selection: 0,
    confirmId: undefined as string | undefined,
  });
  const sync = (patch: Partial<typeof live.current>): void => {
    live.current = { ...live.current, ...patch };
    if (patch.tabIndex !== undefined) setTabIndex(patch.tabIndex);
    if (patch.query !== undefined) setQuery(patch.query);
    if (patch.filtering !== undefined) setFiltering(patch.filtering);
    if (patch.selection !== undefined) setSelection(patch.selection);
    if (patch.confirmId !== undefined || Object.hasOwn(patch, "confirmId"))
      setConfirmId(patch.confirmId);
  };

  const safeTabIndex = Math.min(Math.max(0, tabIndex), Math.max(0, tabs.length - 1));
  const activeTab = tabs[safeTabIndex];
  const filtered =
    activeTab === undefined ? [] : filterResourceManagerItems(activeTab.items, query);
  const safeSelection = Math.min(Math.max(0, selection), Math.max(0, filtered.length - 1));
  const selected = filtered[safeSelection];
  const width = boundedOverlayWidth(columns ?? stdout?.columns, MANAGER_MAX_WIDTH);
  const innerWidth = width === undefined ? undefined : Math.max(20, width - 4);
  const clip = (text: string, reserve = 0): string =>
    innerWidth === undefined ? text : truncateText(text, Math.max(1, innerWidth - reserve));
  const visibleRows =
    rows !== undefined ? Math.max(3, Math.min(MAX_VISIBLE_ROWS, rows - 10)) : MAX_VISIBLE_ROWS;
  const start = Math.min(
    Math.max(0, filtered.length - visibleRows),
    Math.max(0, safeSelection - visibleRows + 1),
  );
  const visible = filtered.slice(start, start + visibleRows);
  const above = start;
  const below = Math.max(0, filtered.length - start - visible.length);

  useInput((input, key) => {
    const currentTabIndex = live.current.tabIndex;
    const currentTab = tabs[currentTabIndex];
    if (currentTab === undefined) {
      onClose();
      return;
    }
    if (live.current.filtering) {
      if (key.escape) {
        sync({ filtering: false, query: "", selection: 0, confirmId: undefined });
        return;
      }
      if (key.backspace || key.delete) {
        const next = Array.from(live.current.query).slice(0, -1).join("");
        sync({ query: next, selection: 0, confirmId: undefined });
        return;
      }
      if (!key.ctrl && !key.meta && !key.return && input.length > 0 && !/[\r\n\t]/u.test(input)) {
        sync({ query: live.current.query + input, selection: 0, confirmId: undefined });
      }
      return;
    }
    // A held key repeats, so the confirming step is Enter and never `d` again: `d` arms the row and
    // any other key disarms it without acting.
    const armed = live.current.confirmId;
    if (armed !== undefined) {
      sync({ confirmId: undefined });
      const item = currentTab.items.find((candidate) => candidate.id === armed);
      if (key.return && item !== undefined) onAction(currentTab.id, item, "delete");
      return;
    }

    const action = resourceManagerKeyAction(input, key);
    if (action.kind === "cancel") {
      onClose();
      return;
    }
    if (action.kind === "tab") {
      if (tabs.length === 0) return;
      const next = (currentTabIndex + action.delta + tabs.length) % tabs.length;
      sync({ tabIndex: next, selection: 0, query: "", confirmId: undefined });
      return;
    }
    if (action.kind === "move") {
      sync({
        selection: Math.min(
          Math.max(0, live.current.selection + action.delta),
          Math.max(0, filtered.length - 1),
        ),
        confirmId: undefined,
      });
      return;
    }
    if (input === "/") {
      sync({ filtering: true, query: "", selection: 0, confirmId: undefined });
      return;
    }
    const currentFiltered = filterResourceManagerItems(currentTab.items, live.current.query);
    const currentSelection = Math.min(
      Math.max(0, live.current.selection),
      Math.max(0, currentFiltered.length - 1),
    );
    const currentSelected = currentFiltered[currentSelection];
    if (action.kind === "create") {
      onAction(currentTab.id, currentSelected ?? { id: "new", label: "new" }, "create");
      return;
    }
    if (action.kind === "edit" && currentSelected !== undefined) {
      onAction(currentTab.id, currentSelected, "edit");
      return;
    }
    if (action.kind === "open" && currentSelected !== undefined) {
      onAction(currentTab.id, currentSelected, "open");
      return;
    }
    if (
      action.kind === "delete" &&
      currentSelected !== undefined &&
      canDeleteRow(currentTab, currentSelected)
    ) {
      sync({ confirmId: currentSelected.id });
    }
  });

  return (
    <Box
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Text bold color={theme.accent}>
        {"manage your Omega"}
      </Text>
      <Text color={theme.muted} wrap="truncate-end">
        {clip("one place to browse the things you use — the same keys work in every tab")}
      </Text>
      <Box marginTop={1}>
        {tabs.map((tab, index) => (
          <Text
            key={tab.id}
            color={index === safeTabIndex ? theme.accentBright : theme.muted}
            bold={index === safeTabIndex}
          >
            {`${index > 0 ? "  " : ""}${index === safeTabIndex ? `[${tab.label}]` : tab.label}`}
          </Text>
        ))}
      </Box>
      {filtering ? (
        <Text color={theme.muted} wrap="truncate-end">
          {clip(`filter: ${query || "type to filter"}`)}
        </Text>
      ) : query.length > 0 ? (
        <Text color={theme.muted} wrap="truncate-end">
          {clip(`${filtered.length} match${filtered.length === 1 ? "" : "es"} for ${query}`)}
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {activeTab?.loading ? <Text color={theme.muted}>{"loading…"}</Text> : null}
        {!activeTab?.loading && filtered.length === 0 ? (
          <Text color={theme.muted}>{activeTab?.emptyLabel ?? "nothing here yet"}</Text>
        ) : null}
        {above > 0 ? <Text color={theme.dim}>{`  ↑ ${above} more above`}</Text> : null}
        {visible.map((item, offset) => {
          const index = start + offset;
          const active = index === safeSelection;
          const pendingDelete = item.id === confirmId;
          const status = ownField(item, "status");
          const suffix = status !== undefined ? ` · ${status}` : "";
          const detail = item.detail !== undefined ? ` — ${item.detail}` : "";
          const label = `${item.label}${detail}${suffix}`;
          return (
            <Text key={item.id} wrap="truncate-end">
              <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
              <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>
                {clip(label, 2)}
              </Text>
              {pendingDelete ? (
                <Text
                  color={theme.warn}
                >{`  enter to ${activeTab?.deleteLabel ?? "delete"} · any other key keeps it`}</Text>
              ) : null}
            </Text>
          );
        })}
        {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more below`}</Text> : null}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">
          {clip(
            `c create · e edit · ${activeTab !== undefined && selected !== undefined && canDeleteRow(activeTab, selected) ? "d delete · " : ""}↑/↓ select · ←/→ tabs · / filter · enter view · esc close`,
          )}
        </Text>
      </Box>
    </Box>
  );
}
