"""Tests for strict built-in document upload parser, smart secret scanner, and validation fixes."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from host.agent_orchestrator import _successful_tool_call_ids  # noqa: E402
from host.app import create_workbench_app  # noqa: E402
from host.document_parser import find_archive_secret_hit, parse_builtin_document  # noqa: E402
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

