"""Pydantic AI Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from openai import AsyncOpenAI
from pydantic_ai import Agent
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

FRAMEWORK = "pydantic-ai"
STARTER_ID = "pydantic-ai"
SYSTEM_PROMPT = "You are a Pydantic AI starter agent responding concisely via /studio/v1."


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


def run_pydantic_agent(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment."
        )
    base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model_name = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    history: list[ModelRequest | ModelResponse] = []
    for turn in run.get("history") or []:
        if isinstance(turn, dict):
            content = extract_text(turn.get("content"))
            if turn.get("role") == "assistant":
                history.append(ModelResponse(parts=[TextPart(content=content)]))
            else:
                history.append(ModelRequest(parts=[UserPromptPart(content=content)]))
    user_input = extract_text(run.get("input"))

    async def _execute():
        client = AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            max_retries=0,
        )
        try:
            chat_model = OpenAIChatModel(
                model_name,
                provider=OpenAIProvider(openai_client=client),
            )
            starter_agent = Agent(
                model=chat_model,
                instructions=SYSTEM_PROMPT,
            )
            return await starter_agent.run(user_input, message_history=history)
        finally:
            await client.close()

    result = asyncio.run(_execute())
    text = str(result.output or "").strip()
    if not text:
        raise RuntimeError("Pydantic AI Agent.run returned empty output.")

    usage = result.usage() if callable(result.usage) else result.usage
    prompt_tokens = int(getattr(usage, "input_tokens", None) or getattr(usage, "request_tokens", 0) or 0)
    completion_tokens = int(
        getattr(usage, "output_tokens", None) or getattr(usage, "response_tokens", 0) or 0
    )
    total_tokens = int(getattr(usage, "total_tokens", 0) or (prompt_tokens + completion_tokens))
    model_calls = int(getattr(usage, "requests", 1) or 1)

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "pydantic-ai",
        "model": model_name,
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
            output = run_pydantic_agent(run)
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
