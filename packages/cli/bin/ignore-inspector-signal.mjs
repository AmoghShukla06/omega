// The commands the agent runs, MCP servers, forged tools and Studio workers run as this user and can signal this process.
// SIGUSR1 would open Node's inspector on loopback and let them run code here, with every key the process holds, so the
// process takes the signal instead. `node --inspect` at launch still opens the inspector. Windows has no SIGUSR1.
if (process.platform !== "win32") process.on("SIGUSR1", () => {});
