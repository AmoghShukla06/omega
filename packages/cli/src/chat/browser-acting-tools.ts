// Apart from browser-driver-status.ts, which loads @omega/core: the first chat screen quotes this list before the app is loaded.
/**
 * The browser tools that CHANGE the page — the provider annotates each `readOnly:false` /
 * `destructive:true` (`browser-tools-provider/src/index.ts:3439..3878`). Exported since GATE-CMP-003 so
 * the approval posture's wording (`browser-approval-posture.ts`) quotes THIS list instead of a second
 * copy of the same names.
 */
export const BROWSER_ACTING_TOOLS = [
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_select",
  "browser_drag",
  "browser_close_tab",
  "browser_upload_file",
  "browser_navigate",
  "browser_read_record",
] as const;
