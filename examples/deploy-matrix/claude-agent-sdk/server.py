"""Claude Agent SDK Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from claude_agent_sdk import AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, ResultMessage, TextBlock

FRAMEWORK = "claude-agent-sdk"
STARTER_ID = "claude-agent-sdk"
SYSTEM_PROMPT = (
    "You are a Claude Agent SDK Python starter agent responding concisely via /studio/v1."
)


def extract_text(value: object) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        messages = value.get("messages")
        if isinstance(messages, list) and messages:
            last = messages[-1]
            if isinstance(last, dict) and isinstance(last.get("content"), str):
                return last["content"]
        if isinstance(value.get("message"), str):
            return value["message"]
    return json.dumps(value)


def normalize_anthropic_base_url(raw: str) -> str:
    cleaned = raw.strip().rstrip("/")
    if cleaned.endswith("/v1"):
        cleaned = cleaned[:-3]
    return cleaned or "https://api.anthropic.com"


def run_claude_agent(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "ANTHROPIC_API_KEY is required; forward it with --secret ANTHROPIC_API_KEY or set ANTHROPIC_API_KEY in the runtime environment."
        )
    base_url = normalize_anthropic_base_url(
        os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
    )
    model = os.environ.get("ANTHROPIC_MODEL", "claude-haiku-4-5").strip() or "claude-haiku-4-5"

    transcript_lines: list[str] = []
    for turn in run.get("history") or []:
        if isinstance(turn, dict):
            role = "assistant" if turn.get("role") == "assistant" else "user"
            transcript_lines.append(f"{role}: {extract_text(turn.get('content'))}")
    user_input = extract_text(run.get("input"))
    if transcript_lines:
        prompt = (
            "Conversation history:\n"
            + "\n".join(transcript_lines)
            + f"\n\nLatest user message:\n{user_input}"
        )
    else:
        prompt = user_input

    async def _execute() -> tuple[str, int, int, int, int]:
        with tempfile.TemporaryDirectory(prefix="claude-sdk-starter-") as tmpdir:
            home_dir = Path(tmpdir) / "home"
            config_dir = Path(tmpdir) / "config"
            home_dir.mkdir(mode=0o700, exist_ok=True)
            config_dir.mkdir(mode=0o700, exist_ok=True)
            options = ClaudeAgentOptions(
                model=model,
                tools=[],
                setting_sources=[],
                max_turns=1,
                system_prompt=SYSTEM_PROMPT,
                env={
                    "ANTHROPIC_API_KEY": api_key,
                    "ANTHROPIC_BASE_URL": base_url,
                    "HOME": str(home_dir),
                    "CLAUDE_CONFIG_DIR": str(config_dir),
                    "XDG_CONFIG_HOME": str(config_dir),
                },
            )
            client = ClaudeSDKClient(options=options)
            text_parts: list[str] = []
            terminal: ResultMessage | None = None
            await client.connect()
            try:
                await client.query(prompt)
                async for message in client.receive_response():
                    if isinstance(message, AssistantMessage):
                        for block in message.content:
                            if isinstance(block, TextBlock) and block.text:
                                text_parts.append(block.text)
                    elif isinstance(message, ResultMessage):
                        terminal = message
            finally:
                await client.disconnect()

            if terminal is None or terminal.is_error:
                raise RuntimeError("Claude Agent SDK did not finish successfully.")
            text = "".join(text_parts).strip() or str(terminal.result or "").strip()
            usage = getattr(terminal, "usage", None) or {}
            prompt_tokens = int(usage.get("input_tokens", 0) or 0) if isinstance(usage, dict) else 0
            completion_tokens = (
                int(usage.get("output_tokens", 0) or 0) if isinstance(usage, dict) else 0
            )
            total_tokens = prompt_tokens + completion_tokens
            model_calls = max(1, int(getattr(terminal, "num_turns", 1) or 1))
            return text, model_calls, prompt_tokens, completion_tokens, total_tokens

    text, model_calls, prompt_tokens, completion_tokens, total_tokens = asyncio.run(_execute())
    if not text:
        raise RuntimeError("Claude Agent SDK returned empty output.")

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "claude-agent-sdk",
        "model": model,
        "modelCalls": model_calls,
        "providerEndpoint": f"{base_url}/v1/messages",
        "usage": {
            "modelCalls": model_calls,
            "promptTokens": prompt_tokens,
            "completionTokens": completion_tokens,
            "totalTokens": total_tokens,
        },
    }


class Bridge(BaseHTTPRequestHandler):
    def reply(self, status: int, body: dict[str, object]) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(raw)

    def authorized(self) -> bool:
        expected = "Bearer " + os.environ.get("OMEGA_BRIDGE_TOKEN", "")
        if self.headers.get("authorization") == expected:
            return True
        self.reply(401, {})
        return False

    def do_GET(self) -> None:
        if not self.authorized():
            return
        if self.path == "/omega-bridge/v1/health":
            self.reply(200, {})
            return
        if self.path == "/omega-bridge/v1/describe":
            self.reply(
                200,
                {
                    "protocol": "omega-bridge/1",
                    "agent": {"language": "python", "version": sys.version.split()[0]},
                    "entries": [
                        {
                            "id": "agent",
                            "framework": FRAMEWORK,
                            "state": "replay",
                            "streams": ["message"],
                        }
                    ],
                },
            )
            return
        self.reply(404, {})

    def do_POST(self) -> None:
        if not self.authorized():
            return
        length = int(self.headers.get("content-length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        run = json.loads(raw.decode("utf-8"))
        if self.path != "/omega-bridge/v1/runs":
            self.reply(200, {})
            return
        try:
            output = run_claude_agent(run)
            frames = [("message", {"text": output["text"]}), ("final", {"output": output})]
        except Exception as exc:
            frames = [("error", {"message": str(exc)})]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        try:
            for kind, data in frames:
                self.wfile.write(f"event: {kind}\ndata: {json.dumps(data)}\n\n".encode("utf-8"))
                self.wfile.flush()
        except OSError:
            pass

    def log_message(self, *args: object) -> None:
        return


threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()
ThreadingHTTPServer(("127.0.0.1", int(os.environ["OMEGA_BRIDGE_PORT"])), Bridge).serve_forever()
