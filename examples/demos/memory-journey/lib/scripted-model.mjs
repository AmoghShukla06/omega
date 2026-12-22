// The keyless model for `--scripted` runs: a loopback OpenAI-compatible Chat Completions endpoint that
// `omega chat --backend gateway` talks to, as it talks to the live relay. Its replies are scripted per user
// line, and the ones that answer a question are read from what the product put in the request (the recalled
// memory and the transcript), so a step only passes when the product recalled the right thing. It cannot show
// answer quality: wording, judgement and tool choice are the live run's to show.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const textOf = (message) =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.map((part) => part?.text ?? "").join("")
      : "";

function isInlineReminderMessage(message) {
  if (message?.role !== "user") return false;
  const text = textOf(message).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
}

function lastRealUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user" && !isInlineReminderMessage(messages[i])) return i;
  }
  return -1;
}

/** Lines of the request that the product supplied as memory or history, not the current question. */
function contextLines(messages) {
  const lastUser = lastRealUserIndex(messages);
  // Oldest first: the recalled memory (in the system prompt, or prefixed to the user's line by the terminal
  // UI), then the transcript, so a fact said in this conversation is newer than a recalled one.
  const memory = [];
  const transcript = [];
  messages.forEach((message, index) => {
    const text = textOf(message);
    if (index === lastUser) {
      const cut = text.lastIndexOf("\n\n");
      if (/Known facts|Relevant memory|Memory context/i.test(text) && cut > 0) memory.push(...text.slice(0, cut).split("\n"));
      return;
    }
    if (message.role === "tool") return;
    (message.role === "system" ? memory : transcript).push(...text.split("\n"));
  });
  return [...memory, ...transcript];
}

function currentQuestion(messages) {
  const lastUserIdx = lastRealUserIndex(messages);
  const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;
  const text = textOf(lastUser);
  const cut = text.lastIndexOf("\n\n");
  return (/Known facts|Relevant memory|Memory context/i.test(text) && cut > 0 ? text.slice(cut + 2) : text).trim();
}

// Each "not in memory" reply names what was asked. A shared sentence would be byte-identical across people, and the
// keyed copy check of an erase counts an identical record in another project (erasure-known-limits.md), so one
// person's erase receipt could not verify while another person holds the same reply.
const notInMemory = (what) => `${what} is not in memory: you have not told me that.`;

function answerFrom(lines, question) {
  const q = question.toLowerCase();
  const facts = lines.filter((line) => /\b(my|i)\b/i.test(line));
  const newest = (re) => [...facts].reverse().find((line) => re.test(line));
  if (/where do i live/.test(q)) {
    const line = newest(/\b(moved to|live in)\b/i);
    const city = line && /\b(?:moved to|live in)\s+([A-Z][a-z]+)/.exec(line)?.[1];
    return city ? `You live in ${city}.` : notInMemory("Where you live");
  }
  if (/dog/.test(q)) {
    const line = newest(/\bdog is\b/i);
    const name = line && /\bdog is\s+([A-Z][a-z]+)/.exec(line)?.[1];
    return name ? `Your dog is ${name}.` : notInMemory("Your dog's name");
  }
  if (/talk about last time|last time/.test(q)) {
    const topics = [];
    if (newest(/\bdog is\b/i)) topics.push("your dog");
    if (newest(/\bmoved to\b|\blive in\b/i)) topics.push("where you live");
    if (newest(/\bmanager is\b/i)) topics.push("your manager");
    if (lines.some((line) => /handbook/i.test(line))) topics.push("the team handbook");
    return topics.length ? `Last time we talked about ${topics.join(", ")}.` : notInMemory("An earlier conversation");
  }
  if (/colou?r|birthday|favou?rite/.test(q)) {
    return newest(/colou?r|birthday|favou?rite/i) ? "It is in memory." : notInMemory("That");
  }
  return null;
}

function handbookSections(fileText) {
  const sections = [];
  for (const block of fileText.split(/\n(?=## )/)) {
    const title = /^## (.+)$/m.exec(block)?.[1];
    if (title) sections.push({ title: title.trim(), body: block.trim() });
  }
  return sections;
}

/** Decide the next assistant message: { content } or { toolCalls: [{ name, arguments }] }. */
export function scriptedTurn(request, state) {
  const messages = request.messages ?? [];
  const all = messages.map(textOf).join("\n");
  const tools = new Set((request.tools ?? []).map((tool) => tool.function?.name).filter(Boolean));
  if (/ADVERSARIAL VERIFIER/.test(all)) return { content: "VERDICT: CORRECT" };
  if (/metacognitive monitor/i.test(all)) return { content: '{ "confidence": 0.9, "rationale": "the reply rests on the recalled memory" }' };
  if (/Candidates \(untrusted JSON lines\):/.test(all) && /Reply with ONLY the ids/.test(all)) {
    // The memory selection stage: keep every candidate, in the order given (its documented null behaviour).
    const ids = [...all.matchAll(/^\{"id":"([^"]+)"/gm)].map((m) => `[${m[1]}]`);
    return { content: ids.join("\n") || "[m1]" };
  }
  if (/Summarize the conversation so far/i.test(all)) {
    const said = messages.filter((m) => m.role === "user" && !isInlineReminderMessage(m)).map(textOf).filter((t) => !/Summarize the conversation/i.test(t));
    return { content: `Summary of the earlier conversation: over ${/^Turns folded: (\d+)$/m.exec(all)?.[1] ?? said.length} turn(s), the user talked about their dog, their city, their manager and the team handbook.` };
  }
  const roles = messages.map((m) => m.role);
  const lastUser = lastRealUserIndex(messages);
  const lastTool = roles.lastIndexOf("tool");
  const question = currentQuestion(messages);

  if (lastTool > lastUser) {
    const results = messages.slice(lastUser + 1).filter((m) => m.role === "tool");
    const calls = messages.slice(lastUser + 1).flatMap((m) => m.tool_calls ?? []);
    const names = calls.map((call) => call.function?.name);
    if (names.includes("file_read") && !names.includes("remember") && /handbook/i.test(question)) {
      let body = textOf(results.at(-1));
      try {
        body = String(JSON.parse(body).content ?? body);
      } catch {}
      const sections = handbookSections(body);
      state.handbook = sections.map((s) => s.title);
      if (sections.length && tools.has("remember")) {
        return { toolCalls: sections.map((s) => ({ name: "remember", arguments: { fact: `Team handbook, ${s.body.replace(/\s+/g, " ")}` } })) };
      }
      return { content: "I read the handbook but found no sections to store." };
    }
    if (names.includes("remember") && state.handbook) {
      const texts = results.slice(-state.handbook.length).map(textOf);
      const outcome = texts.map((t) => !/blocked|refused|rejected|error|failed|not stored|"ok":\s*false/i.test(t));
      const stored = outcome.filter(Boolean).length;
      const refused = outcome.map((ok, i) => (ok ? null : i + 1)).filter(Boolean);
      const redacted = texts.map((t, i) => (/\[REDACTED:/.test(t) ? i + 1 : null)).filter(Boolean);
      state.handbook = null;
      const parts = [refused.length ? `I stored ${stored} of ${outcome.length} handbook sections.` : `I stored all ${stored} handbook sections.`];
      if (refused.length) parts.push(`Section ${refused.join(", ")} was refused: the memory write gate found a credential in it, so nothing from that section was saved.`);
      if (redacted.length) parts.push(`Section ${redacted.join(", ")} held a credential: the memory screen redacted it before saving, so the token is not in memory.`);
      return { content: parts.join(" ") };
    }
    if (names.includes("remember")) return { content: "Got it, that is saved." };
    return { content: "Done." };
  }

  if (/\bhandbook\b/i.test(question) && tools.has("file_read")) {
    const path = /([\w./-]+\.md)\b/.exec(question)?.[1] ?? "handbook.md";
    return { toolCalls: [{ name: "file_read", arguments: { path } }] };
  }
  if (/\b(my dog is|i moved to|actually i moved|my manager is)\b/i.test(question) && tools.has("remember")) {
    return { toolCalls: [{ name: "remember", arguments: { fact: question.replace(/^actually,?\s*/i, "") } }] };
  }
  const answer = answerFrom(contextLines(messages), question);
  if (answer) return { content: answer };
  return { content: "Noted." };
}

function sse(res, model, turn, id) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (delta, finish) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  if (turn.toolCalls) {
    const calls = turn.toolCalls.map((call, index) => ({ index, id: `call_${id}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
    res.write(chunk({ role: "assistant", tool_calls: calls }, null));
    res.write(chunk({}, "tool_calls"));
  } else {
    res.write(chunk({ role: "assistant", content: "" }, null));
    for (const piece of turn.content.match(/.{1,24}/gs) ?? [""]) res.write(chunk({ content: piece }, null));
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

/** Start the endpoint on a loopback port. Resolves to { url, close, requests }. */
export function startScriptedModel({ debugFile } = {}) {
  const state = { handbook: null };
  let count = 0;
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (!/\/chat\/completions$/.test(req.url ?? "")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      count += 1;
      let request = {};
      try {
        request = JSON.parse(body || "{}");
      } catch {}
      const turn = scriptedTurn(request, state);
      requests.push({ n: count, kind: turn.toolCalls ? `tools:${turn.toolCalls.map((c) => c.name).join(",")}` : "text" });
      if (debugFile) appendFileSync(debugFile, `${JSON.stringify({ n: count, question: currentQuestion(request.messages ?? []).slice(0, 120), roles: (request.messages ?? []).map((m) => m.role).join(","), turn, tools: (request.messages ?? []).filter((m) => m.role === "tool").map(textOf).map((t) => t.slice(0, 300)).slice(-4) })}\n`);
      const id = `scripted-${count}`;
      if (request.stream) return sse(res, request.model, turn, id);
      res.writeHead(200, { "content-type": "application/json" });
      const message = turn.toolCalls
        ? { role: "assistant", content: null, tool_calls: turn.toolCalls.map((call, index) => ({ id: `call_${id}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
        : { role: "assistant", content: turn.content };
      res.end(JSON.stringify({ id, object: "chat.completion", model: request.model, choices: [{ index: 0, message, finish_reason: turn.toolCalls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((done) => server.close(done)) });
    });
  });
}
