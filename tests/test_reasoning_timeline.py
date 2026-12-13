"""Reasoning timeline persistence: per-step reasoning metadata and Responses fallback."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

from host.agent_orchestrator import ActiveRunState, AgentOrchestrator
from host.llm_gateway import NormalizedLLMResponse, NormalizedToolCall, UnifiedLLMGateway


def _make_orchestrator(tmp_path: Path, llm_gw: Any) -> tuple[AgentOrchestrator, list[dict[str, Any]]]:
    broadcasts: list[dict[str, Any]] = []

    class _Store:
        def __init__(self) -> None:
            self.data_dir = tmp_path / "data"
            self.data_dir.mkdir(parents=True, exist_ok=True)

        def get_provider(self, *_a: Any, **_k: Any) -> dict[str, Any]:
            return {"id": "p1", "model": "deepseek-v4.1-flash", "protocol": "openai_chat"}

        def get_settings(self) -> dict[str, Any]:
            return {}

        def save_agent_run(self, *_a: Any, **_k: Any) -> None:
            pass

    orch = AgentOrchestrator(
        store=_Store(),  # type: ignore[arg-type]
        docker_mgr=AsyncMock(),
        mail_gw=AsyncMock(),
        llm_gw=llm_gw,
        event_broadcaster=lambda ev, data: broadcasts.append({"event": ev, "data": data}),
    )
    return orch, broadcasts


def test_agent_loop_persists_per_step_reasoning_and_duration(tmp_path: Path) -> None:
    calls = 0

    class _FakeGateway:
        async def stream_complete(
            self,
            provider: dict[str, Any],
            *,
            system_prompt: str,
            messages: list[dict[str, Any]],
            tools: list[dict[str, Any]] | None = None,
            on_text_delta: Any = None,
            on_reasoning_delta: Any = None,
            **_kwargs: Any,
        ) -> NormalizedLLMResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                if on_reasoning_delta:
                    on_reasoning_delta("Need to search vault first.")
                if on_text_delta:
                    on_text_delta("先检索保险库记录。")
                return NormalizedLLMResponse(
                    content="先检索保险库记录。",
                    reasoning="Need to search vault first.",
                    tool_calls=[NormalizedToolCall(id="tc_1", name="vault_search", arguments={})],
                )
            if on_reasoning_delta:
                on_reasoning_delta("Summarize empty result.")
            if on_text_delta:
                on_text_delta("已完成检索。")
            return NormalizedLLMResponse(
                content="已完成检索。",
                reasoning="Summarize empty result.",
                tool_calls=[],
            )

    orch, _broadcasts = _make_orchestrator(tmp_path, _FakeGateway())
    orch.store.list_vault_entries = lambda **_k: []  # type: ignore[attr-defined]
    run = ActiveRunState(
        run_id="run_reason01",
        title="t",
        provider_id="p1",
        status="running",
        messages=[{"role": "user", "content": "查一下保险库", "ts": 1700000000.0}],
    )
    orch.active_runs[run.run_id] = run

    asyncio.run(orch._agent_loop(run, max_steps=4))

    asst_msgs = [m for m in run.messages if m.get("role") == "assistant"]
    assert len(asst_msgs) == 2
    assert asst_msgs[0]["reasoning"] == "Need to search vault first."
    assert asst_msgs[0]["step"] == 1
    assert asst_msgs[0]["msg_id"].startswith("msg_")
    assert asst_msgs[0]["ts"] > 0
    assert asst_msgs[0]["reasoning_ms"] >= 1
    assert asst_msgs[1]["reasoning"] == "Summarize empty result."
    assert asst_msgs[1]["step"] == 2
    assert asst_msgs[1]["content"] == "已完成检索。"

    reasoning_events = [e for e in run.events if e.get("kind") == "reasoning"]
    assert len(reasoning_events) == 2
    assert reasoning_events[0]["msg_id"] == asst_msgs[0]["msg_id"]
    assert reasoning_events[0]["duration_ms"] >= 1
    assert reasoning_events[1]["text"] == "Summarize empty result."


def test_openai_responses_stream_preserves_reasoning_when_completed_omits_it() -> None:
    gw = UnifiedLLMGateway()
    parsed = gw._parse_openai_responses_json(
        {"output": [{"type": "message", "content": [{"type": "output_text", "text": "done"}]}]},
        "o3-mini",
    )
    assert parsed.content == "done"
    assert parsed.reasoning == ""
