"""LangGraph Python runnable deploy starter over omega-bridge/1."""
from __future__ import annotations

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, StateGraph

FRAMEWORK = "langgraph"
STARTER_ID = "langgraph-python"
SYSTEM_PROMPT = "You are a LangGraph Python starter agent responding concisely via /studio/v1."


class GraphState(TypedDict):
    messages: list[BaseMessage]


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
        if isinstance(value.get("changeme"), str):
            return value["changeme"]
    return json.dumps(value)


def invoke_graph(run: dict[str, object]) -> dict[str, object]:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment."
        )
    base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    llm = ChatOpenAI(
        model=model,
        api_key=api_key,
        base_url=base_url,
        max_retries=0,
    )

    def call_model(state: GraphState) -> GraphState:
        reply = llm.invoke(state["messages"])
        return {"messages": [*state["messages"], reply]}

    builder: StateGraph = StateGraph(GraphState)
    builder.add_node("call_model", call_model)
    builder.add_edge(START, "call_model")
    builder.add_edge("call_model", END)
    graph = builder.compile()

    messages: list[BaseMessage] = [SystemMessage(content=SYSTEM_PROMPT)]
    for turn in run.get("history") or []:
        if isinstance(turn, dict):
            content = extract_text(turn.get("content"))
            if turn.get("role") == "assistant":
                messages.append(AIMessage(content=content))
            else:
                messages.append(HumanMessage(content=content))
    messages.append(HumanMessage(content=extract_text(run.get("input"))))

    result_state = graph.invoke({"messages": messages})
    reply = result_state["messages"][-1]
    text = reply.content if isinstance(reply.content, str) else json.dumps(reply.content)
    if not text:
        raise RuntimeError("LangGraph ChatOpenAI node returned empty content.")
    usage = getattr(reply, "usage_metadata", None) or {}
    prompt_tokens = int(usage.get("input_tokens", 0) or 0)
    completion_tokens = int(usage.get("output_tokens", 0) or 0)
    total_tokens = int(usage.get("total_tokens", prompt_tokens + completion_tokens) or 0)

    return {
        "text": text,
        "framework": FRAMEWORK,
        "starter": STARTER_ID,
        "runtime": "langgraph",
        "node": "call_model",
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
            output = invoke_graph(run)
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
