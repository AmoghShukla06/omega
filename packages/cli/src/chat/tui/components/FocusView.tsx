import { Box, Text } from "ink";
import { memo, type ReactElement } from "react";
import { MessageLine } from "./MessageLine.js";
import { buildFocusItems, type FocusItem } from "../focus-view.js";
import type { TuiMessage, WithTheme } from "../types.js";

export interface FocusViewProps extends WithTheme {
  readonly messages: readonly TuiMessage[];
  readonly columns?: number;
  readonly outputMax?: number;
  readonly plain?: boolean;
  readonly progressGrouping?: boolean;
}

/** A live, answer-first projection for long sessions. Ctrl-T remains the unfiltered transcript. */
export const FocusView = memo(function FocusView({
  theme,
  messages,
  columns,
  outputMax,
  plain = false,
  progressGrouping = true,
}: FocusViewProps) {
  const items = buildFocusItems(messages);
  return (
    <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
      <Box
        borderStyle="round"
        borderColor={theme.glow}
        backgroundColor={theme.panel}
        paddingX={1}
        flexDirection="column"
        flexShrink={0}
      >
        <Text color={theme.accent} bold>
          focus · latest turn
        </Text>
        <Text color={theme.dim}>
          Earlier turns are collapsed · failures and edits stay visible · /focus off restores the
          full transcript
        </Text>
      </Box>
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        overflow="hidden"
        justifyContent="flex-end"
      >
        {items.length === 0 ? (
          <Text color={theme.muted}>nothing here yet — say something first.</Text>
        ) : (
          items.map((item) => (
            <FocusItemView
              key={item.kind === "message" ? item.message.id : item.id}
              item={item}
              theme={theme}
              {...(columns !== undefined ? { columns } : {})}
              {...(outputMax !== undefined ? { outputMax } : {})}
              {...(plain ? { plain: true } : {})}
              {...(!progressGrouping ? { progressGrouping: false } : {})}
            />
          ))
        )}
      </Box>
    </Box>
  );
});

function FocusItemView({
  item,
  ...props
}: { readonly item: FocusItem } & Omit<FocusViewProps, "messages">): ReactElement {
  if (item.kind === "collapsed") {
    return (
      <Box paddingLeft={2} flexShrink={0}>
        <Text color={props.theme.muted} wrap="truncate-end">{`› ${item.text}`}</Text>
      </Box>
    );
  }
  if (item.kind === "files") {
    return (
      <Box
        borderStyle="round"
        borderColor={props.theme.glow}
        paddingX={1}
        marginTop={1}
        flexDirection="column"
        flexShrink={0}
      >
        <Text color={props.theme.accent} bold>
          files edited
        </Text>
        {item.files.map((file) => (
          <Text key={file} color={props.theme.muted} wrap="truncate-end">{`• ${file}`}</Text>
        ))}
      </Box>
    );
  }
  return (
    <MessageLine
      theme={props.theme}
      message={item.message}
      {...(props.columns !== undefined ? { columns: props.columns } : {})}
      {...(props.outputMax !== undefined ? { outputMax: props.outputMax } : {})}
      {...(props.plain ? { plain: true } : {})}
      {...(!props.progressGrouping ? { progressGrouping: false } : {})}
    />
  );
}
