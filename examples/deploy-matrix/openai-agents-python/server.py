"""OpenAI Agents Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agents import Agent, OpenAIChatCompletionsModel, RunConfig, Runner, set_tracing_disabled
from openai import AsyncOpenAI

set_tracing_disabled(True)

FRAMEWORK = "openai-agents"
STARTER_ID = "openai-agents-python"
AGENT_INSTRUCTIONS = "You are an OpenAI Agents Python starter responding concisely via /studio/v1."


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


def runner_run(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment."
        )
    base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    input_items: list[dict[str, str]] = []
    for turn in run.get("history") or []:
        if isinstance(turn, dict):
            role = "assistant" if turn.get("role") == "assistant" else "user"
            input_items.append({"role": role, "content": extract_text(turn.get("content"))})
    input_items.append({"role": "user", "content": extract_text(run.get("input"))})

    async def _execute():
        client = AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            max_retries=0,
        )
        try:
            chat_model = OpenAIChatCompletionsModel(
                model=model,
                openai_client=client,
            )
            starter_agent = Agent(
                name="openai-agents-starter",
                instructions=AGENT_INSTRUCTIONS,
                model=chat_model,
            )
            return await Runner.run(
                starter_agent,
                input_items,
                run_config=RunConfig(tracing_disabled=True),
            )
        finally:
            await client.close()

    result = asyncio.run(_execute())
    text = str(result.final_output or "").strip()
    if not text:
        raise RuntimeError("OpenAI Agents Runner.run returned empty final_output.")

    usage = getattr(getattr(result, "context_wrapper", None), "usage", None)
    prompt_tokens = int(getattr(usage, "input_tokens", 0) or 0)
    completion_tokens = int(getattr(usage, "output_tokens", 0) or 0)
    total_tokens = int(getattr(usage, "total_tokens", prompt_tokens + completion_tokens) or 0)
    model_calls = int(getattr(usage, "requests", 1) or 1)

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "openai-agents",
        "runner": "Runner.run",
        "model": model,
        "modelCalls": model_calls,
        "providerEndpoint": f"{base_url}/chat/completions",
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
            output = runner_run(run)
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
