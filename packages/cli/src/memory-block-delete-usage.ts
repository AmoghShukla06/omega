/** The usage line of `omega memory block delete`, in its own import-free module so the help and the inventory read it without loading the command. */
export const MEMORY_BLOCK_DELETE_USAGE = `omega memory block delete <blockId> | --label <label> [--workspace-id ws | --scope s] [--store <path>] [--receipt-out receipt.json] [--json]`;
/** The help note under the usage line. */
export const MEMORY_BLOCK_DELETE_HELP_NOTE = `      Erases the block and its log text and reads the store back; prints one receipt line; exit 3 when the receipt reads verified=false.`;
