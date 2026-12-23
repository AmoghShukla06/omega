import { useRef, useSyncExternalStore } from "react";
import type { CollapsedPaste } from "./paste-collapse.js";

export interface ComposerDraft {
  readonly text: string;
  readonly held?: string | undefined;
  readonly boundary?: string | undefined;
  readonly pastes: readonly CollapsedPaste[];
}

export interface UseComposerDraftOptions {
  /**
   * When false (ChatApp default), mutations update external subscribers (Composer & OverlayStrayDraft)
   * without re-rendering the caller component on every keystroke. Defaults to true for standalone callers.
   */
  readonly subscribeToPaint?: boolean;
  readonly initialText?: string;
  readonly initialDraft?: ComposerDraft;
  readonly onDraftChange?: (draft: ComposerDraft) => void;
}

function joined(held: string | undefined, text: string): string {
  if (!held) return text;
  if (!text) return held;
  return `${held}${/\s$/.test(held) || /^\s/.test(text) ? "" : "\n"}${text}`;
}

export function useComposerDraft(options: UseComposerDraftOptions = {}) {
  const subscribeToPaint = options.subscribeToPaint !== false;
  const storeRef = useRef<{
    draft: ComposerDraft;
    listeners: Set<() => void>;
    paintedText: string;
    fullText: string;
    /** What `giveBack` put at the start of the draft, so the next text goes after it. */
    returned: string;
  }>(undefined);
  if (storeRef.current === undefined) {
    const initial = options.initialDraft ?? { text: options.initialText ?? "", pastes: [] };
    storeRef.current = {
      draft: initial,
      listeners: new Set(),
      paintedText: initial.text,
      fullText: joined(initial.held, initial.text),
      returned: "",
    };
  }
  const store = storeRef.current;

  const subscribe = (listener: () => void): (() => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  };
  const noopSubscribe = (): (() => void) => () => {};

  const write = (next: ComposerDraft): void => {
    const prevText = store.paintedText;
    const prevFull = store.fullText;
    store.draft = next;
    store.paintedText = next.text;
    store.fullText = joined(next.held, next.text);
    options.onDraftChange?.(next);
    if (prevText !== store.paintedText || prevFull !== store.fullText || next.held !== undefined) {
      for (const listener of store.listeners) {
        listener();
      }
    }
  };

  const paintedText = useSyncExternalStore(
    subscribeToPaint ? subscribe : noopSubscribe,
    () => store.paintedText,
  );

  const read = (): string => store.fullText;
  const getPaintedText = (): string => store.paintedText;
  const hasNonWhitespace = (): boolean => store.fullText.trim().length > 0;

  const edit = (next: string): void => {
    const value = store.draft;
    const boundary = value.held ?? value.boundary;
    if (boundary && next.startsWith(boundary + "/")) {
      write({ text: next.slice(boundary.length), held: boundary, pastes: value.pastes });
    } else {
      write({ ...value, text: next, boundary: value.held === undefined && next === boundary ? boundary : undefined });
    }
  };

  const replace = (next: string | ((previous: string) => string)): void => {
    const value = store.draft;
    const merged =
      typeof next === "function"
        ? next(read())
        : value.held && next.startsWith(value.held)
          ? next
          : joined(value.held, next);
    write({ text: merged, pastes: value.pastes });
  };

  const apiRef = useRef<{
    subscribe: (listener: () => void) => () => void;
    getPaintedText: () => string;
    hasNonWhitespace: () => boolean;
    read: () => string;
    snapshot: () => ComposerDraft;
    editable: () => string;
    edit: (next: string) => void;
    replace: (next: string | ((previous: string) => string)) => void;
    clear: () => void;
    capture: (chunk: string) => void;
    giveBack: (text: string) => void;
    stageCommand: (line: string) => void;
    take: (next: string) => string;
    pastes: () => readonly CollapsedPaste[];
    setPastes: (pastes: readonly CollapsedPaste[]) => void;
    retainCurrentPastes: () => void;
    restore: (draft: ComposerDraft) => void;
  }>(undefined);
  if (apiRef.current === undefined) {
    apiRef.current = {
      subscribe,
      getPaintedText,
      hasNonWhitespace,
      read,
      snapshot: (): ComposerDraft => ({ ...store.draft, pastes: [...store.draft.pastes] }),
      editable: (): string => store.draft.text,
      edit,
      replace,
      clear: (): void => write({ text: "", pastes: [] }),
      capture: (chunk: string): void => {
        const next = read() + chunk;
        write({ text: next, boundary: next, pastes: store.draft.pastes });
      },
      /**
       * Put text that was sent but did not run back, before what is typed now. Several texts keep the
       * order they are given back in. A `/command` typed right after it is still a command.
       */
      giveBack: (text: string): void => {
        const draft = read();
        const earlier = store.returned.length > 0 && draft.startsWith(store.returned) ? store.returned : "";
        const typed = draft.slice(earlier.length).replace(/^\n/, "");
        store.returned = earlier.length > 0 ? `${earlier}\n${text}` : text;
        const next = typed.length > 0 ? `${store.returned}\n${typed}` : store.returned;
        write({ text: next, boundary: next, pastes: store.draft.pastes });
      },
      stageCommand: (line: string): void => {
        const draft = read();
        const held = draft.endsWith(line) ? draft.slice(0, -line.length) : draft;
        write({ text: line, held, pastes: store.draft.pastes });
      },
      take: (next: string): string => {
        edit(next);
        const value = store.draft;
        write({ text: value.held ?? "", boundary: value.held, pastes: value.pastes });
        return value.text;
      },
      pastes: (): readonly CollapsedPaste[] => store.draft.pastes,
      setPastes: (pastes: readonly CollapsedPaste[]): void => {
        write({ ...store.draft, pastes });
      },
      retainCurrentPastes: (): void => {
        const current = read();
        write({
          ...store.draft,
          pastes: store.draft.pastes.filter((paste) => current.includes(paste.placeholder)),
        });
      },
      restore: (draft: ComposerDraft): void => write({ ...draft, pastes: [...draft.pastes] }),
    };
  }

  return {
    ...apiRef.current,
    value: paintedText,
  };
}

export type ComposerDraftController = ReturnType<typeof useComposerDraft>;
