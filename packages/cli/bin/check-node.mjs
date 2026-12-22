import { applyLeadingEnvFileFlags } from "./env-file.mjs";
import { reexecWithEnvProxy } from "./launcher-proxy.mjs";

// Shared by the source installer and package bin, before acquisition or runtime imports.
// The floor is 22.18.0: node:sqlite needs no flag and Node strips TypeScript types by default from there.
const [major, minor] = process.versions.node.split(".").map(Number);
if (!(major > 22 || (major === 22 && minor >= 18))) {
  console.error(`Omega requires Node.js 22.18.0 or later (found ${process.versions.node}). The runtime uses node:sqlite and runs TypeScript with Node's type stripping.`);
  process.exit(1);
}

applyLeadingEnvFileFlags();
await reexecWithEnvProxy();
