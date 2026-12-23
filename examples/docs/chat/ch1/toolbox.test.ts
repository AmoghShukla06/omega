// chat/index "What the agent is built from": `/tools` lists the built-in tools and `/forge` reports
// the opt-in tool forge, both offline with no model turn. The printed block leaves the browser tools
// out, so it is the same with and without a browser installed; their count is checked on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserToolSchemaTemplates } from "@omega/browser-tools-provider";
import { main } from "./toolbox.ts";

test("the toolbox and the forge, as the page prints them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, tools, offered, browser, total, forge } = await main();
  assert.deepEqual(lines, [
    '$ echo "/tools" | omega chat --backend echo --json',
    "  55 built-in tools, 30 of them read-only, plus the browser tools when a browser is installed",
    "  memory      4  remember, recall, forget, memory_status",
    "  status      9  tooling_status, society_status, workflow_status, framework_status, harness_status, organism_status, realtime_status, safety_status, component_status",
    "  teams      17  plan_task_tree, wide_research, delegate_to_society, start_background_task, request_background_merge, dispatch_task_tree, run_task_tree, task_tree_receipts, inspect_task_tree, drive_task_tree, continue_task_tree, advance_task_tree, run_task_tree_society, run_task_tree_direct, run_task_tree_elastic, inspect_background_tasks, continue_background_task",
    "  web         4  fetch_url, web_search, web_fetch, web_fetch_many",
    "  shell       2  terminal_exec, shell",
    "  discovery   1  tool_search",
    "  files      18  file_list, file_read, extract_pdf, extract_spreadsheet, file_write, file_delete, file_move, grep, find_files, edit_file, shell_output, shell_kill, file_search, create_visualization, workspace_search, search_connectors, video_transcript, workspace_snapshot",
    '$ echo "/forge" | omega chat --backend echo --json --forge-tools',
    "  enabled=true  tools: forge_tool, improve_tool",
    "  adoption: test-gated: a forged tool is adopted only if its self-tests pass, then it is callable the same session",
    "  safety: forged tools run as node subprocesses without the chat process's environment (--forge-tools-in-process runs plain JavaScript tools in-process); they can still read files and reach the network, so use with trusted models/tasks"
  ]);
  assert.equal(log.mock.callCount(), lines.length);
  // Every tool but the browser's is in exactly one group, and the groups add up to the printed count.
  const counted = lines.slice(2, 9).reduce((sum, line) => sum + Number(line.slice(13, 15)), 0);
  assert.equal(counted, offered.length);
  assert.equal(offered.length + browser.length, tools.length);
  assert.equal(total, tools.length);
  // The browser tools: none without a browser, else the ones the browser package builds, with the same ones
  // read-only, and the download tool, which the package adds because the chat saves downloads.
  const label = (name: string, readOnly: boolean): string => `${name}${readOnly ? " (read-only)" : ""}`;
  const packaged = createBrowserToolSchemaTemplates().map((tool) => label(tool.name, tool.annotations?.readOnly === true));
  if (browser.length > 0) {
    assert.deepEqual(
      browser.map((tool) => label(tool.name, tool.readOnly)).sort(),
      [...packaged, "browser_wait_for_download"].sort()
    );
  }
  assert.equal(forge.modelTurn, false);
});
