"""Strands Agents Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("OTEL_SDK_DISABLED", "true")

from strands import Agent
from strands.models.openai import OpenAIModel

FRAMEWORK = "strands-agents"
STARTER_ID = "strands"
SYSTEM_PROMPT = "You are a Strands Agents Python starter agent responding concisely via /studio/v1."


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


def run_strands_agent(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment."
        )
    base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    history_messages: list[dict[str, object]] = []
    for turn in run.get("history") or []:
        if isinstance(turn, dict):
            role = "assistant" if turn.get("role") == "assistant" else "user"
            history_messages.append({"role": role, "content": [{"text": extract_text(turn.get("content"))}]})
    user_input = extract_text(run.get("input"))

    openai_model = OpenAIModel(
        client_args={
            "api_key": api_key,
            "base_url": base_url,
            "max_retries": 0,
        },
        model_id=model,
    )
    starter_agent = Agent(
        model=openai_model,
        system_prompt=SYSTEM_PROMPT,
        messages=history_messages,
        callback_handler=None,
    )
    result = starter_agent(user_input)
    text = str(result).strip()
    if not text:
        raise RuntimeError("Strands Agent returned empty output.")

    metrics = getattr(result, "metrics", None)
    usage = getattr(metrics, "accumulated_usage", None) or {}
    prompt_tokens = int(usage.get("inputTokens", 0) or 0) if isinstance(usage, dict) else 0
    completion_tokens = int(usage.get("outputTokens", 0) or 0) if isinstance(usage, dict) else 0
    total_tokens = (
        int(usage.get("totalTokens", prompt_tokens + completion_tokens) or 0)
        if isinstance(usage, dict)
        else prompt_tokens + completion_tokens
    )

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "strands-agents",
        "model": model,
        "modelCalls": 1,
        "providerEndpoint": f"{base_url}/chat/completions",
        "usage": {
            "modelCalls": 1,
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
            output = run_strands_agent(run)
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
