#!/usr/bin/env node
// A scripted OpenAI-compatible model on 127.0.0.1 for the core journey walk.
// Usage: node fake-model.mjs <url-file> [request-log]
// A request with no tool result after the user's last message asks for `file_read` on notes.txt.
// A request that carries the tool's result gets the final answer. It calls no provider.
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const testingEntry = path.resolve(here, "../../../packages/core/dist/testing.js");
const { startFakeOpenAIServer } = await import(pathToFileURL(testingEntry).href);

const [urlFile, requestLog] = process.argv.slice(2);
if (!urlFile) {
  console.error("usage: node fake-model.mjs <url-file> [request-log]");
  process.exit(2);
}

function answer(body, n) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name) : [];
  const isInlineReminder = (m) => {
    if (m?.role !== "user") return false;
    const text = typeof m.content === "string" ? m.content.trim() : "";
    return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
  };
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user" && !isInlineReminder(messages[i])) {
      lastUser = i;
      break;
    }
  }
  const toolResult = messages.slice(lastUser + 1).findLast((m) => m.role === "tool");
  if (requestLog) {
    appendFileSync(requestLog, `${JSON.stringify({ n, tools, roles: messages.map((m) => m.role) })}\n`);
  }
  if (toolResult) {
    const text = typeof toolResult.content === "string" ? toolResult.content : JSON.stringify(toolResult.content);
    const said = text.includes("hello") ? "hello" : text.slice(0, 80);
    return { content: `notes.txt says: ${said}` };
  }
  if (lastUser >= 0 && tools.includes("file_read")) {
    return { toolCalls: [{ id: `call_read_${n}`, name: "file_read", arguments: { path: "notes.txt" } }] };
  }
  return { content: "ok" };
}

const server = await startFakeOpenAIServer({ fallback: answer });
writeFileSync(urlFile, server.baseUrl);
console.log(`fake model listening at ${server.baseUrl}`);
const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
