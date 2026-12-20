---
"@omega/studio": patch
---

Fixed: `omega dev` and `omega serve` load projects that import JSON. The protected Studio worker refused every JSON module, so a workflow using `import data from "./data.json" with { type: "json" }`, a `createRequire` of a `.json` file, or a dependency that requires its own `package.json` stopped with "The json module format is not supported in the protected worker." The worker now loads a file ending `.json` when Node resolves it as JSON. The file must still be inside the admitted folders, and other non-JavaScript formats (WebAssembly, native addons) stay refused. A JSON file that does not parse is reported by its project-relative name, without its content or absolute path.
