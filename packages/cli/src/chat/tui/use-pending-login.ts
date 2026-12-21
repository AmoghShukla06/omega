import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PendingLoginInfo, PendingLoginView } from "./pending-login.js";

/**
 * The chat App's handle on a waiting browser or device login (see `pending-login.ts`). The App calls
 * {@link PendingLoginControl.begin} from the controller's `onWaiting` hook, {@link PendingLoginControl.end}
 * when `loginOAuth` settles, and {@link PendingLoginControl.cancel} for Esc and `/login cancel`.
 */
export interface PendingLoginControl {
  /** The waiting login the status line shows, if any. */
  readonly view: PendingLoginView | undefined;
  /** The waiting step started: show the status line. Returns the id `end` takes. */
  begin(info: PendingLoginInfo): number;
  /** The login settled (signed in, failed, timed out or cancelled): hide the line if it is still this login's. */
  end(id: number | undefined): void;
  /**
   * Ask the controller to stop the waiting login. True when one was waiting; the controller's `loginOAuth`
   * then settles as cancelled and the App says so. False when nothing was waiting.
   */
  cancel(): boolean;
}

/** What the hook needs from the controller: the cancel call (absent on controllers without browser logins). */
export type CancelOAuthLogin = (() => { readonly cancelled: boolean }) | undefined;

export function usePendingLogin(
  cancelOAuthLogin: CancelOAuthLogin,
  now: () => number = Date.now,
): PendingLoginControl {
  const [view, setView] = useState<PendingLoginView | undefined>(undefined);
  const nextId = useRef(0);
  const currentId = useRef<number | undefined>(undefined);
  const cancelRef = useRef(cancelOAuthLogin);
  cancelRef.current = cancelOAuthLogin;
  const begin = useCallback(
    (info: PendingLoginInfo): number => {
      nextId.current += 1;
      const id = nextId.current;
      currentId.current = id;
      setView({ ...info, id, startedAtMs: now() });
      return id;
    },
    [now],
  );
  const end = useCallback((id: number | undefined): void => {
    if (id === undefined || currentId.current !== id) return;
    currentId.current = undefined;
    setView(undefined);
  }, []);
  const cancel = useCallback((): boolean => {
    try {
      return cancelRef.current?.()?.cancelled === true;
    } catch {
      return false;
    }
  }, []);
  return useMemo(() => ({ view, begin, end, cancel }), [view, begin, end, cancel]);
}

/**
 * Open the login menu once, the first time `active` turns true (first run, no model, no saved login, the
 * model list received, the setup guide up and the directory-trust card answered — see `first-run-login.ts`).
 * A layout effect, so the menu opens in the same commit that made `active` true rather than a frame later.
 */
export function useFirstRunLoginMenu(active: boolean, open: () => void): void {
  const opened = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  useLayoutEffect(() => {
    if (!active || opened.current) return;
    opened.current = true;
    openRef.current();
  }, [active]);
}
