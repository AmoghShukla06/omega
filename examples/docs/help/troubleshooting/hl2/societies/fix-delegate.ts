// Fix for "defaultDepth must be an integer from 0 to 3": build the delegation tool with values in
// range. maxConcurrentSubtasks takes any whole number of at least 1.
import { createDelegateSocietyTool, createProviderFromModel } from "@omega/core";

export function main() {
  const delegate = createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    defaultDepth: 1, // (1)
    maxConcurrentSubtasks: 4
  });
  return delegate.name;
}
