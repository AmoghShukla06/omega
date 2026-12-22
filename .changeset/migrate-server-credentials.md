---
"@omega/cli": patch
---

Fixed: `omega migrate` replaces the credentials it finds in an MCP server's command, arguments and URL with a `${NAME}`, and no longer prints them or copies them into `.omega/mcp.json`. It finds them by the name of a flag, variable, header or JSON field, or by the shape of a key. The value of `-p` or `-k`, the password in `-u name:password` or `--user name:password`, and a URL password that holds an `@` or a `/` count too; a plain number after `-p`, such as a port, stays. The rest of the entry stays as it was. Omega does not fill in a `${NAME}`: the preview lists each one that you replace by hand with the value from the source file. Before, only the values under `env` were replaced. Credentials inside hook commands and permission rules are masked too, and `.omega/mcp.json` is readable by its owner only.
