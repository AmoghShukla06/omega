"""CrewAI Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("CREWAI_TELEMETRY_OPT_OUT", "true")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")

from crewai import Agent, Crew, LLM, Process, Task

FRAMEWORK = "crewai"
STARTER_ID = "crewai-python"
CREW_ROLE = "You are a CrewAI Python starter specialist responding concisely via /studio/v1."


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


def kickoff_crew(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment."
        )
    base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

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

    llm = LLM(
        model=f"openai/{model}",
        api_key=api_key,
        base_url=base_url,
    )
    specialist = Agent(
        role="CrewAI Starter Specialist",
        goal="Respond concisely to the user's request.",
        backstory=CREW_ROLE,
        llm=llm,
        allow_delegation=False,
        verbose=False,
    )
    task = Task(
        description=prompt,
        expected_output="A concise assistant reply.",
        agent=specialist,
    )
    crew = Crew(
        agents=[specialist],
        tasks=[task],
        process=Process.sequential,
        verbose=False,
        tracing=False,
    )
    result = crew.kickoff()
    text = (getattr(result, "raw", None) or str(result)).strip()
    if not text:
        raise RuntimeError("CrewAI kickoff returned empty output.")

    usage = getattr(result, "token_usage", None)
    prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
    completion_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
    total_tokens = int(getattr(usage, "total_tokens", prompt_tokens + completion_tokens) or 0)

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "crewai",
        "crew": "starter-crew",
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
            output = kickoff_crew(run)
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
