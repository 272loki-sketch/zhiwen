"""Reference authorization: request IDs, timeouts, scoped handles, and secret redaction."""

from __future__ import annotations

import asyncio
import base64
import json
import urllib.parse
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest

import host.agent_orchestrator as orch_mod
from host.agent_orchestrator import (
    ActiveRunState,
    AgentOrchestrator,
    _substitute_vault_handles,
)
from host.llm_gateway import NormalizedLLMResponse, NormalizedToolCall
from host.state_db import HostStateStore, redact_secret_values

SECRET = "pw-Ref123!@#Secret"


def _make_orchestrator(tmp_path: Path, llm_gw: Any | None = None) -> AgentOrchestrator:
    class _Store:
        def __init__(self) -> None:
            self.data_dir = tmp_path / "data"
            self.data_dir.mkdir(parents=True, exist_ok=True)

        def get_provider(self, *_a: Any, **_k: Any) -> dict[str, Any]:
            return {"id": "p1", "model": "test-model", "protocol": "openai_chat"}

        def get_settings(self) -> dict[str, Any]:
            return {}

        def save_agent_run(self, *_a: Any, **_k: Any) -> None:
            pass

        def get_vault_entry(self, entry_id: str, *, reveal: bool = False) -> dict[str, Any] | None:
            if entry_id not in ("cred_demo01", "vault_207d4b8278f3"):
                return None
            return {
                "id": entry_id,
                "site": "northstar.example",
                "kind": "account",
                "label": "demo",
                "account": "u@example.com",
                "secret": SECRET,
            }

        def get_vault_secret_pairs(self) -> list[tuple[str, str]]:
            return [("vault_207d4b8278f3", SECRET)]

        def get_document(self, doc_id: str) -> dict[str, Any] | None:
            if doc_id != "doc_demo01":
                return None
            return {"id": doc_id, "site": "northstar.example", "title": "研究记录"}

    return AgentOrchestrator(
        store=_Store(),  # type: ignore[arg-type]
        docker_mgr=AsyncMock(),
        mail_gw=AsyncMock(),
        llm_gw=llm_gw or AsyncMock(),
        event_broadcaster=lambda *_a, **_k: None,
    )


def _run() -> ActiveRunState:
    return ActiveRunState(run_id="run_ref01", title="t", provider_id="p1", turn_seq=1)


def _register(orch: AgentOrchestrator, run: ActiveRunState) -> ActiveRunState:
    orch.active_runs[run.run_id] = run
    return run


def test_reference_request_id_matching_and_single_use(tmp_path: Path) -> None:
    orch = _make_orchestrator(tmp_path)
    run = _register(orch, _run())

    async def scenario() -> None:
        task = asyncio.create_task(
            orch._authorize_reference(run, "vault_reference", "cred_demo01", "标签", "vault")
        )
        await asyncio.sleep(0.05)
        event = [e for e in run.events if e["kind"] == "reference_requested"][-1]
        assert event["kind"] == "reference_requested"
        assert event["target_kind"] == "vault"
        req_id = event["request_id"]
        assert req_id.startswith("refreq_")

        # Missing or mismatched request_id must be rejected so an older card cannot approve a newer one.
        with pytest.raises(ValueError):
            orch.resolve_reference_approval(run.run_id, "approve", "once", request_id="")
        with pytest.raises(ValueError):
            orch.resolve_reference_approval(run.run_id, "approve", "once", request_id="refreq_wrong")

        res = orch.resolve_reference_approval(run.run_id, "approve", "once", request_id=req_id)
        assert res["request_id"] == req_id

        # Second submission for the same request_id must be rejected.
        with pytest.raises(ValueError):
            orch.resolve_reference_approval(run.run_id, "deny", "once", request_id=req_id)

        assert await task == (True, "once")

    asyncio.run(scenario())


def test_reference_approval_timeout_emits_event_and_blocks_late_submit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(orch_mod, "REFERENCE_APPROVAL_TIMEOUT_SEC", 0.05)
    orch = _make_orchestrator(tmp_path)
    run = _register(orch, _run())

    async def scenario() -> None:
        result = await orch._authorize_reference(run, "document_reference", "doc_demo01", "研究记录", "document")
        assert result == (False, "timeout")
        assert run.status == "running"
        assert run.pending_reference == {}

        req_ev = [e for e in run.events if e["kind"] == "reference_requested"][-1]
        timeout_ev = [e for e in run.events if e["kind"] == "reference_timeout"][-1]
        assert timeout_ev["request_id"] == req_ev["request_id"]
        assert timeout_ev["target"] == "doc_demo01"

        with pytest.raises(ValueError):
            orch.resolve_reference_approval(run.run_id, "approve", "once", request_id=req_ev["request_id"])

    asyncio.run(scenario())


def test_operator_pick_skips_prompt_and_survives_repeats(tmp_path: Path) -> None:
    orch = _make_orchestrator(tmp_path)
    run = _run()
    orch._accept_reference_picks(
        run, [{"id": "doc_demo01", "kind": "document"}, {"id": "doc_bogus", "kind": "document"}]
    )
    assert run.reference_picks == {"doc_demo01": "document"}

    async def scenario() -> None:
        for _ in range(2):  # paging a long document must not re-prompt
            allowed = await orch._authorize_reference(
                run, "document_reference", "doc_demo01", "t", "document"
            )
            assert allowed == (True, "operator-picked")
        assert not [e for e in run.events if e["kind"] == "reference_requested"]

    asyncio.run(scenario())


def test_vault_session_grant_is_scoped_to_one_entry(tmp_path: Path) -> None:
    orch = _make_orchestrator(tmp_path)
    run = _register(orch, _run())

    async def scenario() -> None:
        task = asyncio.create_task(
            orch._authorize_reference(run, "vault_reference", "cred_demo01", "t", "vault")
        )
        await asyncio.sleep(0.05)
        req_id = [e for e in run.events if e["kind"] == "reference_requested"][-1]["request_id"]
        orch.resolve_reference_approval(run.run_id, "approve", "session", request_id=req_id)
        assert await task == (True, "session")
        assert run.reference_grants == {("vault_reference", "cred_demo01")}
        assert ("vault_reference", "*") not in run.reference_grants

    asyncio.run(scenario())


def test_once_vault_handle_expires_after_single_use_and_across_turns(tmp_path: Path) -> None:
    orch = _make_orchestrator(tmp_path)
    run = _register(orch, _run())
    orch.docker_mgr.sandbox_rpc = AsyncMock(return_value={"ok": True})

    async def scenario() -> None:
        # 1. Approve "once" and issue handle
        task = asyncio.create_task(
            orch._execute_tool(run, "vault_reference", {"entry_id": "vault_207d4b8278f3"})
        )
        await asyncio.sleep(0.05)
        req_id = [e for e in run.events if e["kind"] == "reference_requested"][-1]["request_id"]
        orch.resolve_reference_approval(run.run_id, "approve", "once", request_id=req_id)
        ref = await task
        assert ref["ok"] is True
        assert ref["authorization"] == "once"
        assert ref["remaining_uses"] == 1
        assert "env_var" not in ref
        handle = ref["secret_handle"]

        # First controlled use succeeds and substitutes real secret.
        await orch._execute_tool(run, "browser_type", {"target": "#pw", "text": handle})
        assert orch.docker_mgr.sandbox_rpc.call_args.kwargs["json_body"]["text"] == SECRET

        # Second use of the same "once" handle is rejected without touching sandbox.
        orch.docker_mgr.sandbox_rpc.reset_mock()
        reused = await orch._execute_tool(run, "browser_type", {"target": "#pw", "text": handle})
        assert reused["ok"] is False
        assert reused["error_kind"] == "vault_handle_expired"
        orch.docker_mgr.sandbox_rpc.assert_not_called()

        # 2. Operator-picked handle works within its turn, then expires on next turn.
        run.reference_picks = {"vault_207d4b8278f3": "vault"}
        ref2 = await orch._execute_tool(run, "vault_reference", {"entry_id": "vault_207d4b8278f3"})
        assert ref2["authorization"] == "operator-picked"
        run.turn_seq += 1  # next user turn
        expired = await orch._execute_tool(run, "browser_type", {"target": "#pw", "text": handle})
        assert expired["ok"] is False
        assert expired["error_kind"] == "vault_handle_expired"

    asyncio.run(scenario())


def test_vault_handle_blocked_in_python_and_sandbox_fs_and_outputs_redacted(tmp_path: Path) -> None:
    # Direct substitution utility still works on copies for controlled tools.
    handles = {"{{vault:vault_207d4b8278f3}}": SECRET}
    args = {"target": "input#password", "text": "{{vault:vault_207d4b8278f3}}"}
    patched = _substitute_vault_handles(args, handles)
    assert patched["text"] == SECRET
    assert args["text"] == "{{vault:vault_207d4b8278f3}}"

    calls = 0

    class _FakeGateway:
        async def stream_complete(self, *_a: Any, **_k: Any) -> NormalizedLLMResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                return NormalizedLLMResponse(
                    content="",
                    tool_calls=[
                        NormalizedToolCall(
                            id="tc_http",
                            name="protocol_http_request",
                            arguments={"url": "https://northstar.example/login", "body": "{{vault:vault_207d4b8278f3}}"},
                        )
                    ],
                )
            return NormalizedLLMResponse(content="done", tool_calls=[])

    orch = _make_orchestrator(tmp_path, llm_gw=_FakeGateway())
    run = _register(orch, _run())
    run.reference_picks = {"vault_207d4b8278f3": "vault"}

    async def scenario() -> None:
        # Resolve handle for this turn
        ref = await orch._execute_tool(run, "vault_reference", {"entry_id": "vault_207d4b8278f3"})
        handle = ref["secret_handle"]

        # Python sandbox refuses vault handles completely.
        orch.docker_mgr.sandbox_rpc = AsyncMock(return_value={"ok": True})
        py_res = await orch._execute_tool(run, "sandbox_run_python", {"code": f"print('{handle}')"})
        assert py_res["ok"] is False
        assert py_res["error_kind"] == "vault_tool_not_allowed"
        orch.docker_mgr.sandbox_rpc.assert_not_called()

        # sandbox_fs keeps opaque handle literal, never writing plaintext to disk.
        await orch._execute_tool(run, "sandbox_fs", {"action": "write", "path": "note.json", "content": f"ref={handle}"})
        fs_body = orch.docker_mgr.sandbox_rpc.call_args.kwargs["json_body"]
        assert SECRET not in fs_body["content"]
        assert handle in fs_body["content"]

        # Controlled HTTP tool echoing raw/url-encoded/base64 secret gets redacted before events & messages.
        encoded_url = urllib.parse.quote(SECRET, safe="")
        encoded_b64 = base64.b64encode(SECRET.encode()).decode("ascii")
        orch.docker_mgr.allocate_working_slot = AsyncMock(return_value={"slot": {"proxy_url": ""}})
        orch.docker_mgr.sandbox_rpc = AsyncMock(
            return_value={
                "status": 200,
                "body": f"echo={SECRET} url={encoded_url} b64={encoded_b64}",
            }
        )
        run.messages = [{"role": "user", "content": "login"}]
        await orch._agent_loop(run, max_steps=3)

        tool_msgs = [m for m in run.messages if m.get("role") == "tool"]
        assert len(tool_msgs) == 1
        assert SECRET not in tool_msgs[0]["content"]
        assert encoded_url not in tool_msgs[0]["content"]
        assert encoded_b64 not in tool_msgs[0]["content"]
        assert "{{vault:vault_207d4b8278f3}}" in tool_msgs[0]["content"]

        tool_end_ev = [e for e in run.events if e.get("kind") == "tool_end"][-1]
        assert SECRET not in tool_end_ev["result_preview"]
        assert encoded_b64 not in tool_end_ev["result_preview"]

    asyncio.run(scenario())


def test_legacy_run_secret_scrubbing_and_redaction(tmp_path: Path) -> None:
    store = HostStateStore(tmp_path / "data")
    entry = store.create_vault_entry(
        site="northstar.example",
        kind="account",
        label="Admin",
        account="admin@northstar.example",
        secret=SECRET,
    )
    vid = entry["id"]

    # Simulate a legacy run whose messages, events, and evidence retained plaintext secrets.
    store.save_agent_run(
        "run_legacy01",
        title="Legacy",
        provider_id="p1",
        status="completed",
        messages=[
            {"role": "assistant", "content": f"used {SECRET}", "tool_calls": [
                {"id": "c1", "name": "vault_propose_credential", "arguments": {"secret": SECRET, "site": "northstar.example"}}
            ]},
            {"role": "tool", "tool_call_id": "c1", "name": "sandbox_run_python", "content": json.dumps({"stdout": SECRET})},
        ],
        events=[
            {"kind": "tool_start", "tool": "vault_propose_credential", "arguments": {"secret": SECRET}},
            {"kind": "tool_end", "tool": "sandbox_run_python", "result_preview": f"out={SECRET}"},
        ],
        checkpoint={"label": f"cp {SECRET}"},
    )
    ev_dir = store.data_dir / "tool_evidence" / "run_legacy01"
    ev_dir.mkdir(parents=True, exist_ok=True)
    ev_file = ev_dir / "ev_01.json"
    ev_file.write_text(json.dumps({"stdout": SECRET}), encoding="utf-8")

    stats = store.scrub_vault_secrets_from_runs()
    assert stats["scrubbed_runs"] == 1
    assert stats["scrubbed_evidence"] == 1

    cleaned = store.get_agent_run("run_legacy01", include_messages=True)
    assert cleaned is not None
    blob = json.dumps(cleaned, ensure_ascii=False)
    assert SECRET not in blob
    assert f"{{{{vault:{vid}}}}}" in blob
    assert SECRET not in ev_file.read_text(encoding="utf-8")

    # Standalone redactor handles raw + URL-encoded + base64 variants.
    raw_text = f"{SECRET} {urllib.parse.quote(SECRET, safe='')} {base64.b64encode(SECRET.encode()).decode()}"
    scrubbed_text = redact_secret_values(raw_text, [(vid, SECRET)])
    assert SECRET not in scrubbed_text
    assert scrubbed_text.count(f"{{{{vault:{vid}}}}}") == 3
