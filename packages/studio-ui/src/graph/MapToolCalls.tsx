// An agent card's tool calls on the map (map-tool-calls.ts): under the card's words, a small lane joined to the agent by a dashed
// line (the observed look: seen in the run, not declared), one small tool card per tool the step called, in the order first called:
// the tool icon, its name, ×N when called more than once, its state as icon and word, and the time its calls took. Each is a
// button that opens the step's Calls, where every call is listed with its arguments and result; its name says the tool, the
// count, the state and where it leads. The lane is a group named for the agent, so a screen reader hears whose calls they are.
// A click never also selects the card under it (the card's own click opens the step's output).

import type { MouseEvent, ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { StatusMark } from "../run/StatusMark.js";
import { TOOL_CALL_LOOK, type MapToolCall } from "./map-tool-calls.js";

export function MapToolCalls({
  agent,
  tools,
  open,
}: {
  readonly agent: string;
  readonly tools: readonly MapToolCall[];
  /** Opens the step's Calls; undefined where the map cannot (a nested graph's card): the tools are then words, not buttons. */
  readonly open: (() => void) | undefined;
}): ReactElement {
  const click = (event: MouseEvent) => {
    event.stopPropagation();
    open?.();
  };
  return (
    <div
      className="map-tools"
      role="group"
      aria-label={`Tool calls by ${agent}`}
      data-testid="map-tool-calls"
    >
      <span className="map-tools-head" aria-hidden="true">
        <Icon name="arrow" size={12} />
        Tool calls
      </span>
      <ul className="map-tools-list">
        {tools.map((tool) => {
          const look = TOOL_CALL_LOOK[tool.status];
          const count = tool.calls > 1 ? `×${tool.calls}` : undefined;
          const name = `${tool.name}, tool${tool.calls > 1 ? `, called ${tool.calls} times` : ""}, ${look.word.toLowerCase()}${tool.time === undefined ? "" : `, ${tool.time}`}`;
          const words = (
            <>
              <Icon name="tool" size={12} />
              <span className="map-tool-name">{tool.name}</span>
              {count !== undefined && <span className="map-tool-count">{count}</span>}
              <StatusMark look={look} compact />
              {tool.time !== undefined && <span className="map-tool-time">{tool.time}</span>}
            </>
          );
          return (
            <li key={tool.name} className="map-tool-item">
              {open === undefined ? (
                <span
                  className="map-tool"
                  data-testid="map-tool-call"
                  data-tool={tool.name}
                  data-status={tool.status}
                  title={`${tool.name}: ${look.word}`}
                >
                  {words}
                </span>
              ) : (
                <button
                  type="button"
                  className="map-tool nodrag nopan"
                  data-testid="map-tool-call"
                  data-tool={tool.name}
                  data-status={tool.status}
                  aria-label={`${name}. Open ${agent}'s calls`}
                  title={`${tool.name}: ${look.word}. Open ${agent}'s calls`}
                  onClick={click}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                  }}
                >
                  {words}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
