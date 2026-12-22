// Workspace actions use the same chunks and loading frames as the drawer registry.
export { EvaluatorsSheet as LazyEvaluatorsSheet } from "../evaluators/evaluators-menu.js";
export { KeyedStoreSheet as LazyKeyedStoreSheet } from "../memory/memory-menu.js";
// the Deploy sheet's Deployments… (its frame and chunk are out of the page's first load).
export { DeploymentsSheet as LazyDeploymentsSheet } from "../deployments/deployments-menu.js";
