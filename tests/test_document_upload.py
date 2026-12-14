"""Tests for strict built-in document upload parser, smart secret scanner, and validation fixes."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from host.agent_orchestrator import ActiveRunState, AgentOrchestrator, _successful_tool_call_ids  # noqa: E402
from host.app import create_workbench_app  # noqa: E402
from host.document_parser import (  # noqa: E402
    find_archive_secret_hit,
    find_local_evidence_paths,
    is_local_doc_filename,
    parse_builtin_document,
)
from host.state_db import HostStateStore  # noqa: E402


VALID_ZH_DOC = """# ScaleDown 注册与额度调研

## 站点

> https://app.scaledown.ai/pricing

## 摘要

> 新账号注册即赠 1,000,000 tokens 免费额度，支持纯协议调用。

## 关键信息

- 账号体系 / 登录方式：邮箱 + 密码（`password=<你的密码>`）
- 鉴权头：`api-key: $SD_API_KEY`（值取自保险库 `vault_5754de5f2778`）
- 额度：1,000,000 tokens

## 操作步骤

1. 调用注册接口提交表单
2. 读取收件箱完成邮箱验证

## 风险与备注

- 敏感凭据只引用 `vault_5754de5f2778`，不写明文。

## 标签

register, protocol, quota

## 置信度

low | medium | high（当前：high）
"""

VALID_EN_DOC = """# Example Auth Flow Analysis

## Site

> auth.example.org

## Summary

> Login uses standard OAuth2 PKCE with short-lived access tokens.

## Key Details

- Token header: `token: <YOUR_TOKEN>`
- Vault ref: `api_key: cred_demo9876`

## Confidence

high
"""


# --- Secret scanner ---------------------------------------------------------


def test_secret_scanner_allows_placeholders_and_vault_refs() -> None:
    safe_samples = [
        "password=<你的密码>",
        "password=<value>",
        "api-key: <YOUR_API_KEY>",
        "api-key: <your api key>",
        "api-key: $SD_API_KEY",
        "password=${USER_PASSWORD}",
        "token={{vault:vault_5754de5f2778}}",
        "api_key: vault_5754de5f2778",
        "secret: cred_abc12345",
        "password=********",
        "token: [redacted]",
        "api_key=YOUR_API_KEY_HERE",
        "password=example_password",
    ]
    for sample in safe_samples:
        assert find_archive_secret_hit(sample) is None, f"Should allow placeholder: {sample}"


def test_secret_scanner_blocks_real_plaintext_secrets() -> None:
    unsafe_samples = [
        "password=MyStr0ngP@ss2026!",
        "api-key: sk-proj-9a8b7c6d5e4f3a2b1c",
        "token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "cookie: session_id=a9f8e7d6c5b43210",
        "secret: 9f8e7d6c5b4a3210ff",
        # Placeholder first, real secret later in same document must still be caught!
        "api-key: <YOUR_API_KEY>\npassword=RealSecret98765!",
    ]
    for sample in unsafe_samples:
        assert find_archive_secret_hit(sample) is not None, f"Should block real secret: {sample}"


# --- _successful_tool_call_ids with >1200-char outputs ----------------------


def test_successful_tool_call_ids_handles_long_truncated_outputs() -> None:
    long_valid_prefix = '{"ok": true, "content": "' + ("a" * 1300)
    events = [
        # New events carry explicit `ok: True` even when result_preview is truncated
        {
            "kind": "tool_end",
            "tool_call_id": "call_new_long_ok",
            "ok": True,
            "result_preview": long_valid_prefix[:1200],
        },
        {
            "kind": "tool_end",
            "tool_call_id": "call_new_fail",
            "ok": False,
            "result_preview": '{"ok": false, "error": "boom"}',
        },
        # Legacy event without `ok` whose >1200-char JSON was truncated
        {
            "kind": "tool_end",
            "tool_call_id": "call_legacy_long_ok",
            "result_preview": long_valid_prefix[:1200],
        },
        # Legacy truncated event that starts with an error must still be excluded
        {
            "kind": "tool_end",
            "tool_call_id": "call_legacy_long_err",
            "result_preview": ('{"error": "failed", "detail": "' + ("x" * 1300))[:1200],
        },
        # Skipped calls are never successful
        {
            "kind": "tool_end",
            "tool_call_id": "call_skipped",
            "ok": False,
            "skipped": True,
            "result_preview": '{"error": "skipped"}',
        },
    ]
    ids = _successful_tool_call_ids(events)
    assert "call_new_long_ok" in ids
    assert "call_legacy_long_ok" in ids
    assert "call_new_fail" not in ids
    assert "call_legacy_long_err" not in ids
    assert "call_skipped" not in ids


# --- Built-in document parser -----------------------------------------------


def test_parse_builtin_document_zh_and_en() -> None:
    zh = parse_builtin_document(VALID_ZH_DOC, filename="scaledown.md")
    assert zh["site"] == "app.scaledown.ai"
    assert zh["title"] == "ScaleDown 注册与额度调研"
    assert "1,000,000 tokens" in zh["summary"]
    assert zh["confidence"] == "high"
    assert zh["tags"] == ["register", "protocol", "quota"]

    en = parse_builtin_document(VALID_EN_DOC, filename="auth.markdown")
    assert en["site"] == "auth.example.org"
    assert en["title"] == "Example Auth Flow Analysis"
    assert en["confidence"] == "high"


def test_parse_builtin_document_rejects_invalid_formats() -> None:
    # Unfilled default template must be rejected
    store_tpl_zh = HostStateStore.document_template(None, "zh")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="不符合内置格式"):
        parse_builtin_document(store_tpl_zh, filename="template.md")

    # Random plain text without structure
    with pytest.raises(ValueError, match="不符合内置格式"):
        parse_builtin_document("这是一段普通笔记，没有任何内置结构。", filename="notes.md")

    # Missing Site section
    with pytest.raises(ValueError, match="站点"):
        parse_builtin_document("# 标题\n\n## 摘要\n\n结论\n\n## 关键信息\n\n- A\n", filename="no_site.md")

    # Invalid domain in Site
    with pytest.raises(ValueError, match="站点"):
        parse_builtin_document("# 标题\n\n## 站点\n\n不是域名 with spaces\n\n## 摘要\n\n结论\n\n## 关键信息\n\n- A\n")

    # Missing built-in content sections (only title + site + summary)
    with pytest.raises(ValueError, match="内置正文章节"):
        parse_builtin_document("# 标题\n\n## 站点\n\nexample.com\n\n## 摘要\n\n结论\n")

    # Non-markdown extension
    with pytest.raises(ValueError, match="Markdown"):
        parse_builtin_document(VALID_ZH_DOC, filename="report.pdf")

    # Binary content
    with pytest.raises(ValueError, match="二进制"):
        parse_builtin_document(VALID_ZH_DOC + "\x00", filename="bad.md")

    # Plaintext secret inside otherwise valid built-in doc
    leaked = VALID_ZH_DOC.replace("password=<你的密码>", "password=LeakedRealPass99!")
    with pytest.raises(ValueError, match="敏感扫描命中"):
        parse_builtin_document(leaked, filename="leaked.md")


# --- Upload API endpoint & site grouping / auto-creation --------------------


def test_documents_upload_api_creates_new_site_and_groups_existing(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("JINGHONG_AUTH_DISABLED", "1")
    app = create_workbench_app(data_dir=tmp_path)
    with TestClient(app) as client:
        # 1. Invalid document is rejected with 400 and does NOT enter DB
        bad = client.post(
            "/api/documents/upload",
            json={"filename": "random.md", "content": "just random text"},
        )
        assert bad.status_code == 400
        assert "不符合内置格式" in bad.json()["detail"]
        assert client.get("/api/documents").json()["documents"] == []

        # 2. Valid document for non-existent site creates the site automatically
        r1 = client.post(
            "/api/documents/upload",
            json={"filename": "scaledown.md", "content": VALID_ZH_DOC},
        )
        assert r1.status_code == 200, r1.text
        d1 = r1.json()
        assert d1["site"] == "app.scaledown.ai"
        assert d1["site_created"] is True
        assert d1["document"]["site"] == "app.scaledown.ai"
        assert d1["document"]["confidence"] == "high"

        # 3. Second valid document for same site (different casing) groups into existing site
        doc2 = VALID_ZH_DOC.replace("ScaleDown 注册与额度调研", "ScaleDown 计费校验补充").replace(
            "https://app.scaledown.ai/pricing", "APP.SCALEDOWN.AI"
        )
        r2 = client.post(
            "/api/documents/upload",
            json={"filename": "scaledown-2.md", "content": doc2},
        )
        assert r2.status_code == 200, r2.text
        d2 = r2.json()
        assert d2["site"] == "app.scaledown.ai"
        assert d2["site_created"] is False

        listing = client.get("/api/documents").json()
        assert len(listing["documents"]) == 2
        assert len(listing["sites"]) == 1
        assert listing["sites"][0]["site"] == "app.scaledown.ai"
        assert listing["sites"][0]["count"] == 2


def test_parse_jinghong_export_frontmatter_roundtrip_and_strict_rejection() -> None:
    exported = """---
format: jinghong-doc/v1
site: "hoonify.com"
title: "Hoonify 福利活动与门槛 · 可复现结论文档（v2.1）"
summary: "福利本质是 $10 一次性试用额度（需手动领），门槛低到只需邮箱验证。"
confidence: "high"
tags: ["QA", "福利活动", "协议逆向"]
---

> **修订说明**：本版为修订版。

# Hoonify 福利活动与门槛 · 可复现结论文档

## 0. 一页速览

1. `POST /api/billing/free-credit/claim` → `{"amount":10}`
2. 401 `{"code":"email_verification_required","pendingAuthenticationToken":"…"}`
"""
    parsed = parse_builtin_document(exported, filename="hoonify.md")
    assert parsed["site"] == "hoonify.com"
    assert parsed["title"] == "Hoonify 福利活动与门槛 · 可复现结论文档（v2.1）"
    assert "$10" in parsed["summary"]
    assert parsed["confidence"] == "high"
    assert parsed["tags"] == ["QA", "福利活动", "协议逆向"]
    # Stored body_md must not repeat the frontmatter block
    assert not parsed["body_md"].startswith("---")
    assert "## 0. 一页速览" in parsed["body_md"]

    # Arbitrary non-jinghong YAML frontmatter (e.g. blog post) must be rejected
    blog = "---\ntitle: My Blog Post\ndate: 2026-12-13\n---\n\nHello world\n"
    with pytest.raises(ValueError, match="jinghong-doc/v1"):
        parse_builtin_document(blog, filename="blog.md")

    # Missing site in jinghong-doc/v1 must be rejected
    no_site = '---\nformat: jinghong-doc/v1\ntitle: "Test"\nsite: ""\n---\n\nBody\n'
    with pytest.raises(ValueError, match="缺少 site"):
        parse_builtin_document(no_site, filename="nosite.md")

    # Plaintext secret inside jinghong-doc/v1 body must still be rejected
    leaked = exported + "\npassword=RealLeakedPass99!\n"
    with pytest.raises(ValueError, match="敏感扫描命中"):
        parse_builtin_document(leaked, filename="leaked.md")


# --- Core code template, local evidence blocking, local doc blocking & auto cleanup ---


def test_templates_require_core_code_and_omit_local_evidence() -> None:
    zh_tpl = HostStateStore.document_template(None, "zh")  # type: ignore[arg-type]
    en_tpl = HostStateStore.document_template(None, "en")  # type: ignore[arg-type]
    assert "## 核心代码实现" in zh_tpl
    assert "## 证据" not in zh_tpl
    assert "## Core Code Implementation" in en_tpl
    assert "## Evidence" not in en_tpl

    # Parser accepts a document whose primary content section is Core Code Implementation.
    core_code_doc = """# Auth Signature Analysis

## Site

> api.target.example

## Summary

> Requests require an HMAC-SHA256 signature header computed over timestamp and path.

## Core Code Implementation

```python
import hmac, hashlib

def sign(secret: str, ts: str, path: str) -> str:
    return hmac.new(secret.encode(), f"{ts}:{path}".encode(), hashlib.sha256).hexdigest()
```
"""
    parsed = parse_builtin_document(core_code_doc, filename="auth.md")
    assert parsed["site"] == "api.target.example"
    assert "## Core Code Implementation" in parsed["body_md"]


def test_local_evidence_path_and_doc_filename_detectors() -> None:
    text = (
        "见 `/sandbox/artifacts/run_abc/cap1/network.har` 与 /sandbox/tmp/run_abc/probe.py "
        "以及 `artifacts/run_abc/web_bundle/app.js`；但正常 URL https://example.com/tmp/run_1/api 不应误报。"
    )
    hits = find_local_evidence_paths(text)
    assert "/sandbox/artifacts/run_abc/cap1/network.har" in hits
    assert "/sandbox/tmp/run_abc/probe.py" in hits
    assert "artifacts/run_abc/web_bundle/app.js" in hits
    assert all("example.com" not in h for h in hits)

    assert is_local_doc_filename("/sandbox/workspace/report.md") is True
    assert is_local_doc_filename("站点报告.txt") is True
    assert is_local_doc_filename("summary-v2.txt") is True
    assert is_local_doc_filename("probe.py") is False
    assert is_local_doc_filename("results.json") is False
    assert is_local_doc_filename("docker.txt") is False


@pytest.mark.asyncio
async def test_orchestrator_blocks_local_docs_and_local_evidence_and_auto_cleans(tmp_path: Path) -> None:
    from unittest.mock import AsyncMock
    from host.llm_gateway import NormalizedLLMResponse

    store = HostStateStore(tmp_path / "data")
    provider = store.upsert_provider(
        name="mock",
        protocol="openai_chat",
        base_url="https://api.example.invalid/v1",
        model="mock-model",
        api_key="sk-mock",
    )
    docker_mgr = AsyncMock()
    docker_mgr.sandbox_rpc = AsyncMock(return_value={"removed": {"tmp": 2, "artifacts": 1, "workspace_docs": 0}})
    llm_gw = AsyncMock()
    llm_gw.stream_complete = AsyncMock(return_value=NormalizedLLMResponse(content="任务完成。", finish_reason="stop"))

    orch = AgentOrchestrator(
        store=store,
        docker_mgr=docker_mgr,
        mail_gw=AsyncMock(),
        llm_gw=llm_gw,
        event_broadcaster=lambda *_a, **_k: None,
    )
    run = ActiveRunState(run_id="run_guard_01", title="Guard Test", provider_id=provider["id"])

    # 1. sandbox_fs refuses writing local documentation files without touching sandbox RPC.
    fs_blocked = await orch._execute_tool(
        run,
        "sandbox_fs",
        {"action": "write", "path": "report.md", "content": "# Analysis", "persist": True},
    )
    assert fs_blocked["ok"] is False
    assert fs_blocked["error_kind"] == "local_doc_forbidden"
    docker_mgr.sandbox_rpc.assert_not_called()

    fs_blocked_txt = await orch._execute_tool(
        run,
        "sandbox_fs",
        {"action": "write", "path": "站点报告.txt", "content": "结论", "persist": False},
    )
    assert fs_blocked_txt["ok"] is False
    assert fs_blocked_txt["error_kind"] == "local_doc_forbidden"
    docker_mgr.sandbox_rpc.assert_not_called()

    # 2. document_propose_archive rejects local sandbox evidence paths.
    ev_blocked = await orch._execute_tool(
        run,
        "document_propose_archive",
        {
            "site": "api.example.com",
            "title": "API 逆向结论",
            "summary": "结论摘要",
            "body_md": "## 关键分析\n- 抓包见 /sandbox/artifacts/run_guard_01/network.har\n",
        },
    )
    assert ev_blocked["ok"] is False
    assert ev_blocked["error_kind"] == "local_evidence_forbidden"
    assert "/sandbox/artifacts/run_guard_01/network.har" in ev_blocked["error"]

    # Clean proposal with core code implementation succeeds.
    clean_ok = await orch._execute_tool(
        run,
        "document_propose_archive",
        {
            "site": "api.example.com",
            "title": "API 逆向结论",
            "summary": "使用 Bearer Token 直接调用接口即可。",
            "body_md": "## 核心代码实现\n\n```python\nheaders = {'Authorization': 'Bearer <TOKEN>'}\n```\n",
        },
    )
    assert clean_ok["status"] == "pending"
    assert clean_ok["proposal_id"].startswith("prop_")

    # 3. Completing _agent_loop triggers dedicated fs/cleanup_intermediate BEFORE broadcasting `completed`.
    events_seen: list[tuple[str, bool]] = []
    cleanup_finished = False

    async def _slow_cleanup(method: str, subpath: str, **kwargs):
        nonlocal cleanup_finished
        assert method == "POST" and subpath == "fs/cleanup_intermediate"
        assert kwargs.get("json_body") == {"session_id": "run_guard_01"}
        import asyncio as _asyncio

        await _asyncio.sleep(0.05)
        cleanup_finished = True
        return {"removed": {"tmp": 2, "artifacts": 1}}

    docker_mgr.sandbox_rpc = AsyncMock(side_effect=_slow_cleanup)

    def _capture_broadcast(event_type: str, payload: dict) -> None:
        if event_type == "agent_event" and payload.get("kind") == "status_change":
            events_seen.append((str(payload.get("status")), cleanup_finished))

    orch._broadcast = _capture_broadcast  # type: ignore[method-assign]
    run.messages = [{"role": "user", "content": "分析站点并归档"}]
    await orch._agent_loop(run)
    assert run.status == "completed"
    assert ("completed", True) in events_seen, f"cleanup must finish BEFORE completed broadcast: {events_seen}"

    cleanup_calls = [
        call for call in docker_mgr.sandbox_rpc.await_args_list if len(call.args) >= 2 and call.args[1] == "fs/cleanup_intermediate"
    ]
    assert len(cleanup_calls) == 1
    # Never falls back to destructive fs/purge_task during normal completion.
    assert not any(len(c.args) >= 2 and c.args[1] == "fs/purge_task" for c in docker_mgr.sandbox_rpc.await_args_list)

    import sqlite3

    with sqlite3.connect(store.db_path) as conn:
        audit_row = conn.execute(
            "SELECT category, action, detail_json FROM audit_logs "
            "WHERE category = 'sandbox_fs' AND action = 'auto_cleanup_intermediate'"
        ).fetchone()
    assert audit_row is not None
    assert "run_guard_01" in str(audit_row[2])

    # 4. Old sandbox (v1.5.2) returning 404 for fs/cleanup_intermediate must skip cleanly and NEVER call fs/purge_task.
    docker_mgr.sandbox_rpc = AsyncMock(side_effect=RuntimeError("Gateway/Sandbox error (404): Not Found"))
    run_old_sandbox = ActiveRunState(run_id="run_guard_old", title="Old Sandbox Test", provider_id=provider["id"])
    run_old_sandbox.messages = [{"role": "user", "content": "hello"}]
    await orch._agent_loop(run_old_sandbox)
    assert run_old_sandbox.status == "completed"
    called_paths = [c.args[1] for c in docker_mgr.sandbox_rpc.await_args_list if len(c.args) >= 2]
    assert called_paths == ["fs/cleanup_intermediate"]

    # 5. Stopped runs must NOT trigger auto-cleanup so operators can inspect or resume.
    docker_mgr.sandbox_rpc.reset_mock()
    run_stopped = ActiveRunState(run_id="run_guard_02", title="Stopped Test", provider_id=provider["id"])
    run_stopped.stop_requested = True
    run_stopped.messages = [{"role": "user", "content": "stop me"}]
    await orch._agent_loop(run_stopped)
    assert run_stopped.status == "stopped"
    docker_mgr.sandbox_rpc.assert_not_called()

    # 6. Immediate follow-up start_or_continue_run after `completed` broadcast must never race even with slow cleanup (P1-1).
    import asyncio as _asyncio

    completed_ev = _asyncio.Event()

    async def _slow_cleanup_ok(*_a, **_k):
        await _asyncio.sleep(0.1)
        return {"removed": {"tmp": 1, "artifacts": 0}}

    docker_mgr.sandbox_rpc = AsyncMock(side_effect=_slow_cleanup_ok)

    def _on_bc(event_type: str, payload: dict) -> None:
        if event_type == "agent_event" and payload.get("kind") == "status_change" and payload.get("status") == "completed":
            completed_ev.set()

    orch._broadcast = _on_bc  # type: ignore[method-assign]
    r_first = await orch.start_or_continue_run(prompt="第一轮", provider_id=provider["id"])
    await _asyncio.wait_for(completed_ev.wait(), timeout=3.0)
    # Yield once so the synchronously returning `_agent_loop` marks `run.task.done() == True`.
    await _asyncio.sleep(0)
    completed_ev.clear()
    r_follow = await orch.start_or_continue_run(prompt="立即追问", provider_id=provider["id"], run_id=r_first["run_id"])
    assert r_follow["run_id"] == r_first["run_id"]
    await _asyncio.wait_for(completed_ev.wait(), timeout=3.0)
    await _asyncio.sleep(0)


    # 7. Brand-new custom run_id containing `__` raises ValueError instead of silently minting another ID (P1-3).
    with pytest.raises(ValueError, match="新建任务 ID 格式无效"):
        await orch.start_or_continue_run(
            prompt="测试非法新建ID",
            provider_id=provider["id"],
            run_id="run_custom__other",
        )

    # 8. Existing legacy persisted session containing `__` MUST resume in-place with full context (P1-3).
    legacy_id = "run_legacy__case1"
    store.save_agent_run(
        legacy_id,
        title="旧版历史会话",
        provider_id=provider["id"],
        status="completed",
        messages=[{"role": "user", "content": "历史第一句"}, {"role": "assistant", "content": "历史回复"}],
        events=[],
    )
    completed_ev.clear()
    r_legacy = await orch.start_or_continue_run(
        prompt="历史会话续聊",
        provider_id=provider["id"],
        run_id=legacy_id,
    )
    assert r_legacy["run_id"] == legacy_id
    assert any(m.get("content") == "历史第一句" for m in orch.active_runs[legacy_id].messages)
    await _asyncio.wait_for(completed_ev.wait(), timeout=3.0)
    await _asyncio.sleep(0)


def test_new_template_summary_placeholders_and_missing_frontmatter_fields_rejected() -> None:
    # P2-1: Replacing title & site in the NEW ZH / EN templates while leaving default summary MUST still be rejected.
    zh_tpl = HostStateStore.document_template(None, "zh")  # type: ignore[arg-type]
    zh_partial = zh_tpl.replace("# 调研档案模板", "# 实测标题").replace("目标站点域名，例如 northstar.example", "api.example.com")
    with pytest.raises(ValueError, match="默认模板占位文案"):
        parse_builtin_document(zh_partial, filename="zh_partial.md")

    en_tpl = HostStateStore.document_template(None, "en")  # type: ignore[arg-type]
    en_partial = en_tpl.replace("# Research Document Template", "# Real Analysis").replace(
        "Target domain, e.g. northstar.example", "api.example.com"
    )
    with pytest.raises(ValueError, match="默认模板占位文案"):
        parse_builtin_document(en_partial, filename="en_partial.md")

    # P2-2: Omitting title/site in jinghong-doc/v1 frontmatter must NOT turn None into literal "None".
    no_title = '---\nformat: jinghong-doc/v1\nsite: "example.com"\n---\n\n## Core\nBody\n'
    with pytest.raises(ValueError, match="缺少 title 字段"):
        parse_builtin_document(no_title, filename="no_title.md")

    no_site = '---\nformat: jinghong-doc/v1\ntitle: "Valid Title"\n---\n\n## Core\nBody\n'
    with pytest.raises(ValueError, match="缺少 site 字段"):
        parse_builtin_document(no_site, filename="no_site.md")

    # Omitting optional summary / confidence (or explicit null) yields "" and "medium", never "None".
    no_opt = '---\nformat: jinghong-doc/v1\nsite: "example.com"\ntitle: "Valid Title"\n---\n\n## Core\nBody\n'
    parsed = parse_builtin_document(no_opt, filename="no_opt.md")
    assert parsed["summary"] == ""
    assert parsed["confidence"] == "medium"

    null_summary = '---\nformat: jinghong-doc/v1\nsite: "example.com"\ntitle: "Valid Title"\nsummary: null\n---\n\nBody\n'
    parsed_null = parse_builtin_document(null_summary, filename="null_summary.md")
    assert parsed_null["summary"] == ""

    # P2-2 lossless round-trip: quoted "null" title, quoted "~" summary, and 4-space indented first-line code block!
    lossless_doc = (
        '---\n'
        'format: jinghong-doc/v1\n'
        'site: "example.com"\n'
        'title: "null"\n'
        'summary: "~"\n'
        'confidence: "high"\n'
        'tags: ["code"]\n'
        '---\n\n'
        '    def indented_first_line():\n'
        '        return 42\n'
    )
    parsed_lossless = parse_builtin_document(lossless_doc, filename="lossless.md")
    assert parsed_lossless["title"] == "null"
    assert parsed_lossless["summary"] == "~"
    assert parsed_lossless["body_md"].startswith("    def indented_first_line():")
    assert "        return 42" in parsed_lossless["body_md"]

    # Unquoted YAML null title is still rejected as missing.
    unquoted_null_title = '---\nformat: jinghong-doc/v1\nsite: "example.com"\ntitle: null\n---\n\nBody\n'
    with pytest.raises(ValueError, match="缺少 title 字段"):
        parse_builtin_document(unquoted_null_title, filename="unquoted_null.md")


def test_proposal_tags_string_never_splits_into_characters(tmp_path: Path, monkeypatch) -> None:
    # P1-3: Editing a document proposal's tags with a comma-separated string must stay string[], never char-split.
    monkeypatch.setenv("JINGHONG_AUTH_DISABLED", "1")
    app = create_workbench_app(data_dir=tmp_path)
    with TestClient(app) as client:
        store: HostStateStore = app.state.store
        prop = store.create_proposal(
            kind="document",
            title="Tag Test Doc",
            site="tags.example.com",
            summary="Summary",
            payload={
                "site": "tags.example.com",
                "title": "Tag Test Doc",
                "summary": "Summary",
                "body_md": "## 核心代码实现\n```python\nprint(1)\n```",
                "tags": ["initial"],
                "confidence": "high",
            },
        )
        # Update via PATCH with a raw comma string (e.g. legacy/external client)
        upd = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {**prop["payload"], "tags": "alpha,beta，#gamma"},
                "summary": "Summary",
            },
        )
        assert upd.status_code == 200, upd.text
        updated = upd.json()["proposal"]
        assert updated["payload"]["tags"] == ["alpha", "beta", "gamma"]

        # Approve and verify archived document tags are exact words, never single characters.
        appr = client.post(
            f"/api/proposals/{prop['id']}/approve",
            json={"expected_hash": updated["content_hash"], "note": "ok"},
        )
        assert appr.status_code == 200, appr.text
        doc_id = appr.json()["proposal"]["target_id"]
        doc = store.get_document(doc_id)
        assert doc is not None
        assert doc["tags"] == ["alpha", "beta", "gamma"]

        # Also guard against a pre-existing legacy DB row whose payload_json already had string tags.
        import json as _json
        import sqlite3

        prop2 = store.create_proposal(
            kind="document",
            title="Legacy String Tags",
            site="tags.example.com",
            summary="Summary",
            payload={
                "site": "tags.example.com",
                "title": "Legacy String Tags",
                "summary": "Summary",
                "body_md": "Body",
                "tags": ["seed"],
                "confidence": "medium",
            },
        )
        legacy_payload = _json.dumps({**prop2["payload"], "tags": "alpha,beta"}, ensure_ascii=False, sort_keys=True)
        legacy_hash = store._proposal_hash(
            "document",
            legacy_payload,
            "",
            title=prop2["title"],
            site=prop2["site"],
            summary=prop2["summary"],
        )
        with sqlite3.connect(store.db_path) as conn:
            conn.execute(
                "UPDATE approval_proposals SET payload_json = ?, content_hash = ? WHERE id = ?",
                (legacy_payload, legacy_hash, prop2["id"]),
            )
        approved2 = store.approve_proposal(prop2["id"], expected_hash=legacy_hash, note="legacy ok")
        doc2 = store.get_document(approved2["target_id"])
        assert doc2 is not None
        assert doc2["tags"] == ["alpha", "beta"]


def test_approval_is_atomic_on_db_failure_no_duplicate_documents_or_vault(tmp_path: Path) -> None:
    # P1-2: If updating approval_proposals fails after inserting target record, the entire transaction
    # must roll back so retrying approval never produces duplicate documents or vault entries.
    import sqlite3

    store = HostStateStore(tmp_path / "data")
    doc_prop = store.create_proposal(
        kind="document",
        title="Atomic Doc",
        site="atomic.example.com",
        summary="Original",
        payload={
            "site": "atomic.example.com",
            "title": "Atomic Doc",
            "summary": "Original",
            "body_md": "## 核心代码实现\n```python\npass\n```",
            "tags": ["atomic"],
            "confidence": "high",
        },
    )
    cred_prop = store.create_proposal(
        kind="credential",
        title="Atomic Key",
        site="atomic.example.com",
        summary="Key",
        payload={"site": "atomic.example.com", "kind": "api_key", "label": "Atomic Key", "account": "bot"},
        secret="sk-atomic-test-123456",
    )

    with sqlite3.connect(store.db_path) as conn:
        conn.execute(
            """
            CREATE TRIGGER fail_proposal_approve
            BEFORE UPDATE ON approval_proposals
            WHEN NEW.status = 'approved'
            BEGIN
                SELECT RAISE(ABORT, 'simulated approval update failure');
            END;
            """
        )

    # Attempt 1 fails on UPDATE -> INSERT into research_documents / vault_entries MUST roll back.
    with pytest.raises(sqlite3.DatabaseError, match="simulated approval update failure"):
        store.approve_proposal(doc_prop["id"], expected_hash=doc_prop["content_hash"], note="try1")
    assert store.list_documents() == []
    assert store.get_proposal(doc_prop["id"])["status"] == "pending"  # type: ignore[index]

    with pytest.raises(sqlite3.DatabaseError, match="simulated approval update failure"):
        store.approve_proposal(cred_prop["id"], expected_hash=cred_prop["content_hash"], note="try1")
    assert store.list_vault_entries() == []
    assert store.get_proposal(cred_prop["id"])["status"] == "pending"  # type: ignore[index]

    # Drop trigger and retry -> exactly 1 document & 1 vault entry created.
    with sqlite3.connect(store.db_path) as conn:
        conn.execute("DROP TRIGGER fail_proposal_approve")

    ok_doc = store.approve_proposal(doc_prop["id"], expected_hash=doc_prop["content_hash"], note="try2")
    assert ok_doc["status"] == "approved"
    assert len(store.list_documents()) == 1

    ok_cred = store.approve_proposal(cred_prop["id"], expected_hash=cred_prop["content_hash"], note="try2")
    assert ok_cred["status"] == "approved"
    assert len(store.list_vault_entries()) == 1


def test_proposal_edit_conflict_detection_and_explicit_summary_clear(tmp_path: Path, monkeypatch) -> None:
    # P1-3 (multi-window expected_hash 409 conflict) + P2-2 (explicitly clearing summary stays empty).
    monkeypatch.setenv("JINGHONG_AUTH_DISABLED", "1")
    app = create_workbench_app(data_dir=tmp_path)
    with TestClient(app) as client:
        store: HostStateStore = app.state.store
        prop = store.create_proposal(
            kind="document",
            title="Initial Title",
            site="conflict.example.com",
            summary="旧摘要内容",
            payload={
                "site": "conflict.example.com",
                "title": "Initial Title",
                "summary": "旧摘要内容",
                "body_md": "初始正文",
                "tags": ["t1"],
                "confidence": "medium",
            },
        )
        hash0 = prop["content_hash"]

        # Window A updates title using hash0 -> 200 OK
        r_a = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {**prop["payload"], "title": "Window A Title"},
                "summary": "旧摘要内容",
                "expected_hash": hash0,
            },
        )
        assert r_a.status_code == 200, r_a.text
        prop_a = r_a.json()["proposal"]
        assert prop_a["title"] == "Window A Title"
        assert prop_a["content_hash"] != hash0

        # Window B attempts to save body edit using stale hash0 -> 409 Conflict, Window A's title intact!
        r_b = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {**prop["payload"], "body_md": "Window B Body"},
                "summary": "旧摘要内容",
                "expected_hash": hash0,
            },
        )
        assert r_b.status_code == 409, r_b.text
        still_a = store.get_proposal(prop["id"])
        assert still_a is not None
        assert still_a["title"] == "Window A Title"
        assert still_a["payload"]["body_md"] == "初始正文"

        # Omitting summary preserves existing summary.
        r_keep = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {
                    "site": "conflict.example.com",
                    "title": "Window A Title",
                    "body_md": "保留摘要的正文更新",
                    "tags": ["t1"],
                    "confidence": "medium",
                },
                "expected_hash": prop_a["content_hash"],
            },
        )
        assert r_keep.status_code == 200, r_keep.text
        prop_keep = r_keep.json()["proposal"]
        assert prop_keep["summary"] == "旧摘要内容"

        # P2-2: Explicitly clearing summary to "" persists empty summary in proposal AND archived document!
        r_clear = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {**prop_keep["payload"], "summary": ""},
                "summary": "",
                "expected_hash": prop_keep["content_hash"],
            },
        )
        assert r_clear.status_code == 200, r_clear.text
        prop_cleared = r_clear.json()["proposal"]
        assert prop_cleared["summary"] == ""
        assert prop_cleared["payload"]["summary"] == ""

        r_appr = client.post(
            f"/api/proposals/{prop['id']}/approve",
            json={"expected_hash": prop_cleared["content_hash"], "note": "approved empty summary"},
        )
        assert r_appr.status_code == 200, r_appr.text
        doc = store.get_document(r_appr.json()["proposal"]["target_id"])
        assert doc is not None
        assert doc["summary"] == ""

        # P2-3: Independent summary-only update changes content_hash, and reject rejects stale hash with 409!
        prop2 = store.create_proposal(
            kind="credential",
            title="Key A",
            site="conflict.example.com",
            summary="初始摘要",
            payload={"site": "conflict.example.com", "kind": "api_key", "label": "Key A", "account": "u1"},
            secret="sk-test-secret-99999",
        )
        h_before = prop2["content_hash"]
        r_sum = client.patch(
            f"/api/proposals/{prop2['id']}",
            json={"payload": prop2["payload"], "summary": "仅改独立摘要", "expected_hash": h_before},
        )
        assert r_sum.status_code == 200, r_sum.text
        h_after = r_sum.json()["proposal"]["content_hash"]
        assert h_after != h_before, "updating summary alone MUST change content_hash"

        r_rej_stale = client.post(
            f"/api/proposals/{prop2['id']}/reject",
            json={"note": "旧窗口驳回", "expected_hash": h_before},
        )
        assert r_rej_stale.status_code == 409, r_rej_stale.text
        assert store.get_proposal(prop2["id"])["status"] == "pending"  # type: ignore[index]

        r_rej_ok = client.post(
            f"/api/proposals/{prop2['id']}/reject",
            json={"note": "确认驳回", "expected_hash": h_after},
        )
        assert r_rej_ok.status_code == 200, r_rej_ok.text
        assert store.get_proposal(prop2["id"])["status"] == "rejected"  # type: ignore[index]

        # P2-2: Manual create_document / update_document enforce valid site & non-empty body_md consistently.
        with pytest.raises(ValueError, match="站点"):
            store.create_document(site="", title="No Site", body_md="Body")
        with pytest.raises(ValueError, match="正文"):
            store.create_document(site="conflict.example.com", title="Empty Body", body_md="   ")


def test_concurrent_multi_connection_approve_never_archives_stale_body(tmp_path: Path) -> None:
    # P1-1: Two independent HostStateStore instances (separate locks & SQLite connections) racing
    # update vs approve MUST serialize cleanly via BEGIN IMMEDIATE + hash-checked UPDATE.
    import sqlite3
    import threading

    store1 = HostStateStore(tmp_path / "data")
    store2 = HostStateStore(tmp_path / "data")
    prop = store1.create_proposal(
        kind="document",
        title="Race Doc",
        site="race.example.com",
        summary="v1",
        payload={
            "site": "race.example.com",
            "title": "Race Doc",
            "summary": "v1",
            "body_md": "old",
            "tags": ["r"],
            "confidence": "medium",
        },
    )
    h1 = prop["content_hash"]

    # Hold an active BEGIN IMMEDIATE write lock on connection 2, update to 'revised', then commit
    # while store1 tries to approve with h1 -> store1 MUST block until conn2 commits, then fail with hash mismatch!
    lock_acquired = threading.Event()
    release_conn2 = threading.Event()
    errors: list[BaseException] = []

    def _writer_conn2() -> None:
        conn2 = sqlite3.connect(str(store2.db_path), timeout=15.0, isolation_level=None)
        try:
            conn2.execute("BEGIN IMMEDIATE")
            lock_acquired.set()
            release_conn2.wait(timeout=3.0)
            import json as _json

            rev_payload = _json.dumps({**prop["payload"], "body_md": "revised"}, ensure_ascii=False, sort_keys=True)
            rev_hash = store2._proposal_hash(
                "document", rev_payload, "", title=prop["title"], site=prop["site"], summary=prop["summary"]
            )
            conn2.execute(
                "UPDATE approval_proposals SET payload_json = ?, content_hash = ? WHERE id = ?",
                (rev_payload, rev_hash, prop["id"]),
            )
            conn2.execute("COMMIT")
        except BaseException as exc:
            errors.append(exc)
            if conn2.in_transaction:
                conn2.execute("ROLLBACK")
        finally:
            conn2.close()

    t = threading.Thread(target=_writer_conn2)
    t.start()
    assert lock_acquired.wait(timeout=2.0)

    approve_result: list[Any] = []

    def _approver_store1() -> None:
        try:
            store1.approve_proposal(prop["id"], expected_hash=h1, note="stale approve")
            approve_result.append("unexpected_success")
        except ValueError as exc:
            approve_result.append(str(exc))

    t_app = threading.Thread(target=_approver_store1)
    t_app.start()
    import time as _time

    _time.sleep(0.08)
    release_conn2.set()
    t.join(timeout=3.0)
    t_app.join(timeout=3.0)

    assert not errors, errors
    assert approve_result and "内容已变更" in approve_result[0], approve_result
    assert store1.list_documents() == []
    latest = store1.get_proposal(prop["id"])
    assert latest is not None and latest["status"] == "pending"
    assert latest["payload"]["body_md"] == "revised"


@pytest.mark.asyncio
async def test_stop_run_flushes_stopped_status_to_sqlite_before_returning(tmp_path: Path) -> None:
    # P1-2: stop_run() MUST await persistence flush so immediate DB read never sees stale `running`.
    import asyncio as _asyncio
    import time as _time
    from unittest.mock import AsyncMock

    store = HostStateStore(tmp_path / "data")
    orig_save = store.save_agent_run

    def _slow_save(*args, **kwargs):
        _time.sleep(0.08)
        return orig_save(*args, **kwargs)

    store.save_agent_run = _slow_save  # type: ignore[method-assign]
    provider = store.upsert_provider(
        name="mock",
        protocol="openai_chat",
        base_url="https://api.example.invalid/v1",
        model="mock-model",
        api_key="sk-mock",
    )

    started_llm = _asyncio.Event()

    async def _blocking_llm(*_a, **_k):
        started_llm.set()
        await _asyncio.sleep(30)

    llm_gw = AsyncMock()
    llm_gw.stream_complete = AsyncMock(side_effect=_blocking_llm)
    docker_mgr = AsyncMock()
    docker_mgr.sandbox_rpc = AsyncMock(return_value={"ok": True})

    orch = AgentOrchestrator(
        store=store,
        docker_mgr=docker_mgr,
        mail_gw=AsyncMock(),
        llm_gw=llm_gw,
        event_broadcaster=lambda *_a, **_k: None,
    )
    started = await orch.start_or_continue_run(prompt="长时间运行任务", provider_id=provider["id"])
    rid = started["run_id"]
    await _asyncio.wait_for(started_llm.wait(), timeout=2.0)

    res = await orch.stop_run(rid)
    assert res["status"] == "stopped"
    assert res["persisted"] is True
    # Immediately read from SQLite with ZERO sleep -> MUST already be 'stopped'!
    persisted = store.get_agent_run(rid)
    assert persisted is not None
    assert persisted["status"] == "stopped"


@pytest.mark.asyncio
async def test_stop_run_reports_persist_warning_and_retries_on_db_error(tmp_path: Path) -> None:
    # P2-1: When SQLite persistence fails on stop_run, surface `persisted=False` + `persist_warning`
    # and recover automatically via bounded background retries once DB recovers.
    import asyncio as _asyncio
    import sqlite3
    from unittest.mock import AsyncMock

    store = HostStateStore(tmp_path / "data")
    orig_save = store.save_agent_run
    fail_writes = True

    def _flaky_save(run_id: str, **kwargs):
        if fail_writes and kwargs.get("status") == "stopped":
            raise sqlite3.OperationalError("database is locked")
        return orig_save(run_id, **kwargs)

    store.save_agent_run = _flaky_save  # type: ignore[method-assign]
    provider = store.upsert_provider(
        name="mock",
        protocol="openai_chat",
        base_url="https://api.example.invalid/v1",
        model="mock-model",
        api_key="sk-mock",
    )
    started_llm = _asyncio.Event()

    async def _blocking_llm(*_a, **_k):
        started_llm.set()
        await _asyncio.sleep(30)

    llm_gw = AsyncMock()
    llm_gw.stream_complete = AsyncMock(side_effect=_blocking_llm)
    docker_mgr = AsyncMock()
    docker_mgr.sandbox_rpc = AsyncMock(return_value={"ok": True})

    orch = AgentOrchestrator(
        store=store,
        docker_mgr=docker_mgr,
        mail_gw=AsyncMock(),
        llm_gw=llm_gw,
        event_broadcaster=lambda *_a, **_k: None,
    )
    started = await orch.start_or_continue_run(prompt="锁库测试", provider_id=provider["id"])
    rid = started["run_id"]
    await _asyncio.wait_for(started_llm.wait(), timeout=2.0)

    res = await orch.stop_run(rid)
    assert res["status"] == "stopped"
    assert res["persisted"] is False
    assert "database is locked" in res["persist_error"]
    assert res.get("persist_warning")

    # Release simulated DB lock -> bounded background retry must persist `stopped` automatically.
    fail_writes = False
    for _ in range(30):
        row = store.get_agent_run(rid)
        if row and row["status"] == "stopped":
            break
        await _asyncio.sleep(0.05)
    final_row = store.get_agent_run(rid)
    assert final_row is not None and final_row["status"] == "stopped"


def test_proposal_summary_single_source_and_non_truncating_doc_limits(tmp_path: Path, monkeypatch) -> None:
    # P2-2 (single source of truth for summary) + P2-3 (shared non-truncating limits across create/update/approve/import).
    monkeypatch.setenv("JINGHONG_AUTH_DISABLED", "1")
    app = create_workbench_app(data_dir=tmp_path)
    with TestClient(app) as client:
        store: HostStateStore = app.state.store
        prop = store.create_proposal(
            kind="document",
            title="Summary Sync Doc",
            site="sync.example.com",
            summary="Original Summary",
            payload={
                "site": "sync.example.com",
                "title": "Summary Sync Doc",
                "summary": "Original Summary",
                "body_md": "## Core\nBody",
                "tags": ["sync"],
                "confidence": "high",
            },
        )
        # PATCH sends different top-level `summary` vs `payload.summary` -> backend MUST sync both to `Changed summary`!
        upd = client.patch(
            f"/api/proposals/{prop['id']}",
            json={
                "payload": {**prop["payload"], "summary": "Original Summary"},
                "summary": "Changed summary",
                "expected_hash": prop["content_hash"],
            },
        )
        assert upd.status_code == 200, upd.text
        u_prop = upd.json()["proposal"]
        assert u_prop["summary"] == "Changed summary"
        assert u_prop["payload"]["summary"] == "Changed summary"

        appr = client.post(
            f"/api/proposals/{prop['id']}/approve",
            json={"expected_hash": u_prop["content_hash"], "note": "ok"},
        )
        assert appr.status_code == 200, appr.text
        archived = store.get_document(appr.json()["proposal"]["target_id"])
        assert archived is not None
        assert archived["summary"] == "Changed summary"

        # P2-3: Oversized title (>200), summary (>1000), tags (>20), or tag length (>40) MUST fail explicitly
        # on BOTH create_document AND parse_builtin_document — NEVER silently truncated!
        long_title = "T" * 230
        long_summary = "S" * 1400
        many_tags = [f"tag{i}" for i in range(25)]
        long_tag = ["x" * 50]

        with pytest.raises(ValueError, match="文档标题超出长度限制"):
            store.create_document(site="sync.example.com", title=long_title, body_md="Body")
        with pytest.raises(ValueError, match="文档摘要超出长度限制"):
            store.create_document(site="sync.example.com", title="Ok", summary=long_summary, body_md="Body")
        with pytest.raises(ValueError, match="文档标签数量超出限制"):
            store.create_document(site="sync.example.com", title="Ok", tags=many_tags, body_md="Body")
        with pytest.raises(ValueError, match="单个标签超出长度限制"):
            store.create_document(site="sync.example.com", title="Ok", tags=long_tag, body_md="Body")

        with pytest.raises(ValueError, match="文档标题超出长度限制"):
            parse_builtin_document(
                f'---\nformat: jinghong-doc/v1\nsite: "sync.example.com"\ntitle: "{long_title}"\n---\n\nBody\n'
            )
        with pytest.raises(ValueError, match="文档摘要超出长度限制"):
            parse_builtin_document(
                f'---\nformat: jinghong-doc/v1\nsite: "sync.example.com"\ntitle: "Ok"\nsummary: "{long_summary}"\n---\n\nBody\n'
            )
        import json as _json

        with pytest.raises(ValueError, match="文档标签数量超出限制"):
            parse_builtin_document(
                f'---\nformat: jinghong-doc/v1\nsite: "sync.example.com"\ntitle: "Ok"\ntags: {_json.dumps(many_tags)}\n---\n\nBody\n'
            )
        with pytest.raises(ValueError, match="单个标签超出长度限制"):
            parse_builtin_document(
                f'---\nformat: jinghong-doc/v1\nsite: "sync.example.com"\ntitle: "Ok"\ntags: {_json.dumps(long_tag)}\n---\n\nBody\n'
            )

