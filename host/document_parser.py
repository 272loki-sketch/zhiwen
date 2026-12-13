"""Strict parser for jinghong's built-in research document Markdown format and archive secret scanner."""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import urlparse

MAX_UPLOAD_BYTES = 512 * 1024  # 512 KB
_ALLOWED_EXTENSIONS = (".md", ".markdown")
JINGHONG_DOC_FORMAT = "jinghong-doc/v1"
_FRONTMATTER_RE = re.compile(r"^---\n([\s\S]*?)\n---(?:\n+|$)")

# Matches inline key=value / key: value assignments for credential-like keys.
_SECRET_ASSIGN_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_-])(password|passwd|api[_-]?key|secret|token|cookie)(?![A-Za-z0-9_-])\s*[:=]\s*"
    r"(<[^>\n]{1,80}>|\[[^\]\n]{1,80}\]|\{\{[^}\n]{1,80}\}\}|[^\s,;)\]}]+)"
)
_SAFE_VAULT_REF_RE = re.compile(r"^(?:vault|cred)_[A-Za-z0-9_-]{4,}$", re.IGNORECASE)
_SAFE_MASK_RE = re.compile(r"^[•*xX.…_-]+$")
_SAFE_PLACEHOLDER_PREFIXES = (
    "your_",
    "your-",
    "my_",
    "my-",
    "example",
    "sample",
    "dummy",
    "test_",
    "fake_",
    "placeholder",
    "replace_",
    "insert_",
    "paste_",
    "enter_",
    "fill_",
    "change_me",
    "changeme",
    "xxx",
    "os.environ",
    "process.env",
)
_SAFE_EXACT_VALUES = frozenset(
    {
        "redacted",
        "masked",
        "hidden",
        "omitted",
        "required",
        "optional",
        "string",
        "boolean",
        "number",
        "object",
        "undefined",
        "null",
        "none",
        "true",
        "false",
        "empty",
        "value",
        "secret",
        "secret_key",
        "api_key",
        "apikey",
        "access_token",
        "refresh_token",
        "password",
        "passwd",
        "token",
        "cookie",
    }
)


def _is_safe_secret_placeholder(raw_value: str) -> bool:
    """Return True when an inline credential assignment value is clearly a non-secret placeholder or reference."""
    val = (raw_value or "").strip()
    # Strip trailing prose punctuation and unmatched inline-code backticks/quotes (e.g. `api_key: cred_demo9876`).
    val = val.rstrip(",;.。；，）)")
    while len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"', "`"):
        val = val[1:-1].strip()
    if val.endswith("`") and "`" not in val[:-1]:
        val = val[:-1].strip()
    if val.endswith(("'", '"')) and val[0] not in ("'", '"'):
        val = val[:-1].strip()
    if not val:
        return True
    if len(val) < 6:
        return True
    # Explicit angle/square-bracket placeholders: <密码>, <YOUR_API_KEY>, [redacted], [你的值]
    if (val.startswith("<") and val.endswith(">")) or (val.startswith("[") and val.endswith("]")):
        return True
    # Shell / template variable references: $SD_API_KEY, ${PASSWORD}, {{vault:...}}, %API_KEY%
    if val.startswith("$") or (val.startswith("{{") and val.endswith("}}")) or (val.startswith("%") and val.endswith("%")):
        return True
    # Vault / credential record IDs: vault_5754de5f2778, cred_abc123
    if _SAFE_VAULT_REF_RE.match(val):
        return True
    # Mask strings: ******, ••••••, xxxxxx, ......
    if _SAFE_MASK_RE.match(val):
        return True
    low = val.lower()
    if low in _SAFE_EXACT_VALUES:
        return True
    if any(low.startswith(prefix) for prefix in _SAFE_PLACEHOLDER_PREFIXES):
        return True
    return False


def find_archive_secret_hit(text: str) -> tuple[str, str] | None:
    """Scan Markdown text for inline plaintext credential assignments while ignoring safe placeholders.

    Returns `(matched_key, raw_value)` for the first real secret hit, or `None` if clean.
    """
    if not text:
        return None
    for match in _SECRET_ASSIGN_RE.finditer(text):
        key = match.group(1)
        val = match.group(2)
        if not _is_safe_secret_placeholder(val):
            return key, val
    return None


# --- Built-in Research Document Parser --------------------------------------

_H1_RE = re.compile(r"^#\s+(.+?)\s*$")
_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^\s*(?:```|~~~)")

_SECTION_ALIASES: dict[str, str] = {
    "站点": "site",
    "site": "site",
    "摘要": "summary",
    "summary": "summary",
    "关键信息": "key_details",
    "key details": "key_details",
    "操作步骤": "steps",
    "steps": "steps",
    "风险与备注": "risks",
    "risks & notes": "risks",
    "risks and notes": "risks",
    "证据": "evidence",
    "evidence": "evidence",
    "置信度": "confidence",
    "confidence": "confidence",
    "标签": "tags",
    "tags": "tags",
}

_CONTENT_SECTION_KEYS = frozenset({"key_details", "steps", "risks", "evidence"})

_TEMPLATE_TITLES = frozenset({"调研档案模板", "research document template"})
_TEMPLATE_SITE_HINTS = ("目标站点域名", "target domain", "例如", "e.g.", "northstar.example")
_TEMPLATE_SUMMARY_HINTS = frozenset(
    {
        "一两句话说明核心结论。",
        "一两句话说明核心结论",
        "one or two sentences summarizing the key findings.",
        "one or two sentences summarizing the key findings",
    }
)

_HOST_RE = re.compile(
    r"^(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d{1,5})?$"
)

_CONFIDENCE_CURRENT_RE = re.compile(r"(?:当前|current)\s*[:：]\s*([A-Za-z\u4e00-\u9fff]+)", re.IGNORECASE)
_CONFIDENCE_MAP = {
    "low": "low",
    "medium": "medium",
    "high": "high",
    "低": "low",
    "中": "medium",
    "高": "high",
}


def _strip_md_line(line: str) -> str:
    s = line.strip()
    while s.startswith(">"):
        s = s[1:].strip()
    if s.startswith(("- ", "* ", "• ")):
        s = s[2:].strip()
    while len(s) >= 2 and s[0] == s[-1] and s[0] in ("`", '"', "'"):
        s = s[1:-1].strip()
    return s


def _normalize_site_value(raw: str) -> str:
    text = _strip_md_line(raw)
    if not text:
        return ""
    low = text.lower()
    if any(hint in low for hint in _TEMPLATE_SITE_HINTS):
        return ""
    # Extract markdown link target/label if formatted as [example.com](https://example.com)
    md_link = re.match(r"^\[([^\]]+)\]\((https?://[^)]+)\)$", text)
    if md_link:
        text = md_link.group(2)
    if "://" in text:
        parsed = urlparse(text)
        host = (parsed.netloc or "").strip().lower()
        if "@" in host:
            host = host.rsplit("@", 1)[-1]
        text = host
    else:
        # Strip trailing path if someone wrote example.com/login
        text = text.split("/", 1)[0].strip().lower()
    text = text.strip().rstrip(".")
    if not text or len(text) > 160 or not _HOST_RE.match(text):
        return ""
    return text


def _parse_confidence(section_lines: list[str]) -> str:
    non_empty = [_strip_md_line(ln) for ln in section_lines if _strip_md_line(ln)]
    if not non_empty:
        return "medium"
    joined = " ".join(non_empty).strip()
    m = _CONFIDENCE_CURRENT_RE.search(joined)
    if m:
        mapped = _CONFIDENCE_MAP.get(m.group(1).strip().lower())
        if mapped:
            return mapped
    direct = _CONFIDENCE_MAP.get(joined.strip("()（）[]【】.。 ").lower())
    if direct:
        return direct
    raise ValueError("「置信度」章节格式无效，仅支持 low / medium / high（或 低 / 中 / 高）")


def _parse_tags(section_lines: list[str]) -> list[str]:
    tags: list[str] = []
    seen: set[str] = set()
    for raw in section_lines:
        cleaned = _strip_md_line(raw)
        if not cleaned:
            continue
        for token in re.split(r"[,，、;；]+", cleaned):
            t = token.strip().lstrip("#").strip("`\"' ")[:40]
            if t and t.lower() not in seen:
                seen.add(t.lower())
                tags.append(t)
                if len(tags) >= 20:
                    return tags
    return tags


def _parse_frontmatter_scalar(raw: str) -> Any:
    s = raw.strip()
    if not s:
        return ""
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("[") and s.endswith("]")):
        try:
            return json.loads(s)
        except ValueError:
            pass
    if len(s) >= 2 and s[0] == "'" and s[-1] == "'":
        return s[1:-1].replace("''", "'")
    return s


def _parse_frontmatter_block(block: str) -> dict[str, Any]:
    """Parse flat YAML frontmatter key/value pairs (supports JSON strings/arrays and `- item` lists)."""
    data: dict[str, Any] = {}
    current_list_key = ""
    for raw_line in block.split("\n"):
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if current_list_key and re.match(r"^\s*-\s+", line):
            item_raw = re.sub(r"^\s*-\s+", "", line, count=1).strip()
            val = _parse_frontmatter_scalar(item_raw)
            if isinstance(data.get(current_list_key), list):
                data[current_list_key].append(str(val).strip())
            continue
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$", stripped)
        if not m:
            current_list_key = ""
            continue
        key = m.group(1).strip().lower()
        rest = m.group(2).strip()
        if not rest:
            data[key] = []
            current_list_key = key
        else:
            current_list_key = ""
            data[key] = _parse_frontmatter_scalar(rest)
    return data


def _parse_jinghong_frontmatter_doc(fm_block: str, body: str) -> dict[str, Any]:
    """Strictly parse a document exported by jinghong (`format: jinghong-doc/v1`)."""
    meta = _parse_frontmatter_block(fm_block)
    fmt = str(meta.get("format") or "").strip().lower()
    if fmt != JINGHONG_DOC_FORMAT:
        raise ValueError(
            f"文档头部的 format 字段不是受支持的内置格式（需要 format: {JINGHONG_DOC_FORMAT}），已拒绝入库"
        )

    errors: list[str] = []

    raw_title = meta.get("title")
    title = str(raw_title if not isinstance(raw_title, list) else "").strip()
    if not title:
        errors.append("缺少 title 字段")
    elif title.lower() in _TEMPLATE_TITLES:
        errors.append("title 仍为默认模板占位文案，请改为实际文档标题")

    raw_site = meta.get("site")
    site_text = str(raw_site if not isinstance(raw_site, list) else "").strip()
    site = _normalize_site_value(site_text) if site_text else ""
    if not site_text:
        errors.append("缺少 site 字段")
    elif not site:
        errors.append("site 格式无效，请填写有效域名（如 example.com）")

    raw_summary = meta.get("summary")
    summary = str(raw_summary if not isinstance(raw_summary, list) else "").strip()
    if summary.lower() in _TEMPLATE_SUMMARY_HINTS:
        errors.append("summary 仍为默认模板占位文案，请填写实际摘要")

    raw_conf = meta.get("confidence")
    conf_text = str(raw_conf if not isinstance(raw_conf, list) else "").strip()
    confidence = "medium"
    if conf_text:
        try:
            confidence = _parse_confidence([conf_text])
        except ValueError as exc:
            errors.append(str(exc))

    raw_tags = meta.get("tags")
    tags: list[str] = []
    if isinstance(raw_tags, list):
        tags = _parse_tags([str(item) for item in raw_tags])
    elif isinstance(raw_tags, str) and raw_tags.strip():
        tags = _parse_tags([raw_tags])

    clean_body = body.strip()
    if not clean_body:
        errors.append("文档正文为空")

    if errors:
        raise ValueError("文档不符合 jinghong-doc/v1 内置格式，已拒绝入库：" + "；".join(errors))

    secret_hit = find_archive_secret_hit("\n".join((title, summary, clean_body)))
    if secret_hit:
        raise ValueError(
            f"敏感扫描命中（{secret_hit[0]} 后跟明文赋值），已拒绝入库。"
            "请删除明文凭据并改为引用保险库条目 ID（如 vault_xxx）或占位符。"
        )

    return {
        "site": site,
        "title": title[:200],
        "summary": summary[:1000],
        "body_md": clean_body,
        "confidence": confidence,
        "tags": tags,
        "sections": ["frontmatter"],
    }


def parse_builtin_document(content: str, *, filename: str = "") -> dict[str, Any]:
    """Strictly parse a Markdown file conforming to jinghong's built-in research document formats.

    Supports:
    1. jinghong export frontmatter (`format: jinghong-doc/v1` + `site`/`title`/`summary`/`confidence`/`tags`);
    2. jinghong built-in Markdown template (`# 标题` + `## 站点` + `## 摘要` + built-in body sections).

    Raises `ValueError` with a detailed Chinese explanation if the document does not conform
    to either built-in format or contains plaintext secrets.
    """
    clean_name = (filename or "").strip()
    if clean_name:
        lower_name = clean_name.lower()
        if not any(lower_name.endswith(ext) for ext in _ALLOWED_EXTENSIONS):
            raise ValueError("仅支持上传 Markdown 文档（.md / .markdown）")

    if not isinstance(content, str):
        raise ValueError("文档内容必须为 UTF-8 文本")
    if "\x00" in content:
        raise ValueError("检测到二进制内容，仅支持纯文本 Markdown 文档")
    raw_bytes = content.encode("utf-8", errors="strict")
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise ValueError(f"文档体积超出限制（最大 {MAX_UPLOAD_BYTES // 1024} KB）")

    text = content.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        raise ValueError("文档内容为空，已拒绝入库")

    fm_match = _FRONTMATTER_RE.match(text)
    if fm_match:
        return _parse_jinghong_frontmatter_doc(fm_match.group(1), text[fm_match.end():])

    title = ""
    sections: dict[str, list[str]] = {}
    section_order: list[str] = []
    current_key = ""
    in_fence = False

    for line in text.split("\n"):
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            if current_key:
                sections[current_key].append(line)
            continue

        if not in_fence:
            if not title:
                m1 = _H1_RE.match(line)
                if m1:
                    title = m1.group(1).strip()
                    continue
            m2 = _H2_RE.match(line)
            if m2:
                heading = m2.group(1).strip()
                canonical = _SECTION_ALIASES.get(heading.lower(), "")
                if canonical:
                    current_key = canonical
                    if canonical not in sections:
                        sections[canonical] = []
                        section_order.append(canonical)
                    continue
                # Any other H2 ends the previous canonical metadata section so random H2s don't bleed into site/summary.
                current_key = ""
                continue

        if current_key:
            sections[current_key].append(line)

    errors: list[str] = []

    if not title:
        errors.append("缺少一级标题（# 文档标题）")
    elif title.strip().lower() in _TEMPLATE_TITLES:
        errors.append("一级标题仍为默认模板占位文案，请改为实际文档标题")

    site = ""
    if "site" not in sections:
        errors.append("缺少「## 站点」（或 ## Site）章节")
    else:
        first_site_line = next((ln for ln in sections["site"] if _strip_md_line(ln)), "")
        if not first_site_line:
            errors.append("「## 站点」内容为空")
        else:
            site = _normalize_site_value(first_site_line)
            if not site:
                errors.append("「## 站点」格式无效或仍为模板占位内容，请填写有效域名（如 example.com）")

    summary = ""
    if "summary" not in sections:
        errors.append("缺少「## 摘要」（或 ## Summary）章节")
    else:
        summary_lines = [_strip_md_line(ln) for ln in sections["summary"] if _strip_md_line(ln)]
        summary = " ".join(summary_lines).strip()
        if not summary:
            errors.append("「## 摘要」内容为空")
        elif summary.lower() in _TEMPLATE_SUMMARY_HINTS:
            errors.append("「## 摘要」仍为默认模板占位文案，请填写实际摘要")

    present_content_sections = [
        k for k in section_order if k in _CONTENT_SECTION_KEYS and any(ln.strip() for ln in sections.get(k, []))
    ]
    if not present_content_sections:
        errors.append("至少需要包含一个非空的内置正文章节（## 关键信息 / ## 操作步骤 / ## 风险与备注 / ## 证据）")

    confidence = "medium"
    if "confidence" in sections:
        try:
            confidence = _parse_confidence(sections["confidence"])
        except ValueError as exc:
            errors.append(str(exc))

    tags = _parse_tags(sections["tags"]) if "tags" in sections else []

    if errors:
        raise ValueError("文档不符合内置格式，已拒绝入库：" + "；".join(errors))

    secret_hit = find_archive_secret_hit(text)
    if secret_hit:
        raise ValueError(
            f"敏感扫描命中（{secret_hit[0]} 后跟明文赋值），已拒绝入库。"
            "请删除明文凭据并改为引用保险库条目 ID（如 vault_xxx）或占位符。"
        )

    return {
        "site": site,
        "title": title[:200],
        "summary": summary[:1000],
        "body_md": text,
        "confidence": confidence,
        "tags": tags,
        "sections": section_order,
    }
