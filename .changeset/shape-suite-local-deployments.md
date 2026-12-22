---
"@omega/studio-protocol": patch
---

Fixed: on `omega serve`, the Studio shape conformance suite (`runStudioShapeSuite`) now exercises the local deployments reads: `GET /studio/v1/deployments` and its 400 for an unknown source, the 404 for an unknown name on `/studio/v1/deployments/{name}` and on its events, and the events page's 400; when the project has a local Docker deployment, it also reads the first one and its events. Before, the suite never called these routes, so a run against any `omega serve` reported seven statuses as not exercised and failed. On a project with no local deployment, the two reads of one deployment are reported as not applicable.
