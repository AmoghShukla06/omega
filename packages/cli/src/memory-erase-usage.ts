/** The usage line of `omega memory erase`, in its own import-free module so the help and the inventory read it without loading the command. */
export const MEMORY_ERASE_USAGE = `omega memory erase [--user <id>] [--workspace-id <id>] [--sessions a,b] [--org-id <org>] [--store .omega/chat-memory.json] [--receipt-dir .omega/erase-receipts] [--reason "..."] [--requested-by who] [--blocks] [--transcripts] [--session-store .omega/chat-sessions.json] [--dry-run] [--verbose] [--verify-receipts] [--json]`;
/** The help note under the usage line: what each selector matches. */
export const MEMORY_ERASE_HELP_NOTE = `      Erases every matching record as one request, one receipt per record; exit 3 when a receipt reads verified=false.
      --user matches ownerId only: an omega chat project is --workspace-id <project> (with --store .omega/chat-memory.json).
      --blocks also erases the memory blocks the user owns or the workspace holds, one receipt per block.
      --transcripts also erases the saved omega chat sessions of the user (--user), the chat project (--workspace-id) or the named sessions, one receipt per session.
      --verify-receipts re-checks every receipt in --receipt-dir against --store and erases nothing; exit 3 when one fails.`;
