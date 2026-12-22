---
"@omega/core": minor
---

Changed: automatic memory recall leaves out a procedural playbook its recorded outcomes demoted or archived. The record stays in the store, and a direct search of the store still returns it.
Fixed: `listLearnedStandingRules` and the `includeLearnedRules` section leave out a rule that another visible record replaces, so a corrected rule does not come back beside its replacement.
Upgrade: nothing to change. To offer a retired playbook again, set its status back to `candidate`, `verified` or `promoted`.
