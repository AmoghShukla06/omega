import { useEffect, useRef } from "react";
import { CLAUDE_CODE_CHAT_ONLY_NOTE } from "../claude-code-chat-only.js";

/**
 * The welcome box is rendered once in scrollback mode, so it cannot change after a later model switch. Say that
 * claude-code is chat-only exactly once when a session moves onto that route after the box was drawn.
 */
export function useChatOnlyNote(
  chatOnly: boolean,
  dispatch: (action: { readonly type: "system"; readonly text: string }) => void,
): void {
  const welcomeSaidIt = useRef(chatOnly);
  const said = useRef(false);

  useEffect(() => {
    if (!chatOnly || welcomeSaidIt.current || said.current) return;
    said.current = true;
    dispatch({ type: "system", text: CLAUDE_CODE_CHAT_ONLY_NOTE });
  }, [chatOnly, dispatch]);
}
