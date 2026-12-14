"""Strict parser for jinghong's built-in research document Markdown format and archive secret scanner."""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import urlparse

MAX_UPLOAD_BYTES = 512 * 1024  # 512 KB
MAX_DOC_TITLE_CHARS = 200
MAX_DOC_SUMMARY_CHARS = 1000
MAX_DOC_TAGS = 20
MAX_DOC_TAG_CHARS = 40
_ALLOWED_EXTENSIONS = (".md", ".markdown")
JINGHONG_DOC_FORMAT = "jinghong-doc/v1"
_FRONTMATTER_RE = re.compile(r"^---\n([\s\S]*?)\n---(?:\n+|$)")


def validate_document_fields(
    *,
    title: str,
    summary: str = "",
    tags: list[str] | None = None,
) -> list[str]:
    """Enforce shared non-truncating length/count constraints across creation, approval, and import."""
    errors: list[str] = []
    if len(title) > MAX_DOC_TITLE_CHARS:
        errors.append(f"文档标题超出长度限制（最多 {MAX_DOC_TITLE_CHARS} 个字符，当前 {len(title)} 个字符）")
    if len(summary) > MAX_DOC_SUMMARY_CHARS:
        errors.append(f"文档摘要超出长度限制（最多 {MAX_DOC_SUMMARY_CHARS} 个字符，当前 {len(summary)} 个字符）")
    clean_tags = [str(t).strip() for t in (tags or []) if str(t).strip()]
    if len(clean_tags) > MAX_DOC_TAGS:
        errors.append(f"文档标签数量超出限制（最多 {MAX_DOC_TAGS} 个，当前 {len(clean_tags)} 个）")
    for t in clean_tags:
        if len(t) > MAX_DOC_TAG_CHARS:
            errors.append(f"单个标签超出长度限制（最多 {MAX_DOC_TAG_CHARS} 个字符：{t[:20]}…）")
            break
    return errors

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
    "核心代码实现": "core_code",
    "核心代码": "core_code",
    "core code implementation": "core_code",
    "core code": "core_code",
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

_CONTENT_SECTION_KEYS = frozenset({"key_details", "core_code", "steps", "risks", "evidence"})

_LOCAL_EVIDENCE_PATH_RE = re.compile(
    r"(?:(?<![A-Za-z0-9_])(/sandbox/(?:artifacts|tmp|workspace)/[^\s`\"'<>）)】\],;]+)"
    r"|(?<![A-Za-z0-9_/:.-])((?:artifacts|tmp|workspace)/run_[A-Za-z0-9_.-]+/[^\s`\"'<>）)】\],;]+))",
    re.IGNORECASE,
)

_DOC_FILE_EXTENSIONS = (".md", ".markdown", ".rst", ".adoc", ".docx", ".doc", ".pdf", ".rtf", ".org")
_DOC_TXT_NAME_RE = re.compile(
    r"(?:(?:^|[\s._-])(?:report|summary|doc|document|readme|analysis|conclusion|guide|notes)(?=$|[\s._-]|[^a-zA-Z])"
    r"|(?:报告|文档|总结|结论|分析|说明|笔记)).*\.txt$",
    re.IGNORECASE,
)


def find_local_evidence_paths(text: str) -> list[str]:
    """Return deduplicated local/sandbox intermediate file paths referenced in document text."""
    if not text:
        return []
    hits: list[str] = []
    seen: set[str] = set()
    for match in _LOCAL_EVIDENCE_PATH_RE.finditer(text):
        raw = match.group(1) or match.group(2) or ""
        path_str = raw.rstrip(".,;。；）)]}")
        if path_str and path_str not in seen:
            seen.add(path_str)
            hits.append(path_str)
    return hits


def is_local_doc_filename(path_str: str) -> bool:
    """Return True when a sandbox target path looks like a documentation/report file.

    Documentation must only be persisted through the document library (`document_propose_archive`),
    never written as standalone files under `/sandbox`.
    """
    clean = (path_str or "").strip().replace("\\", "/")
    name = clean.rsplit("/", 1)[-1].strip()
    if not name:
        return False
    low = name.lower()
    if any(low.endswith(ext) for ext in _DOC_FILE_EXTENSIONS):
        return True
    if _DOC_TXT_NAME_RE.search(name):
        return True
    return False

TEMPLATE_TITLE_ZH = "调研档案模板"
TEMPLATE_TITLE_EN = "Research Document Template"
TEMPLATE_SITE_ZH = "目标站点域名，例如 northstar.example"
TEMPLATE_SITE_EN = "Target domain, e.g. northstar.example"
TEMPLATE_SUMMARY_ZH = "一两句话概括核心分析与结论。"
TEMPLATE_SUMMARY_EN = "One or two sentences summarizing the key analysis and conclusions."

_TEMPLATE_TITLES = frozenset({TEMPLATE_TITLE_ZH.lower(), TEMPLATE_TITLE_EN.lower()})
_TEMPLATE_SITE_HINTS = ("目标站点域名", "target domain", "例如", "e.g.")
_TEMPLATE_SUMMARY_HINTS = frozenset(
    {
        TEMPLATE_SUMMARY_ZH.lower(),
        TEMPLATE_SUMMARY_ZH.rstrip("。.").lower(),
        TEMPLATE_SUMMARY_EN.lower(),
        TEMPLATE_SUMMARY_EN.rstrip("。.").lower(),
        # Legacy v1.5.1/v1.5.2 template summary placeholders kept rejected for backwards compatibility.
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


def normalize_document_site(raw: str) -> str:
    return _normalize_site_value(raw)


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
            t = token.strip().lstrip("#").strip("`\"' ")
            if t and t.lower() not in seen:
                seen.add(t.lower())
                tags.append(t)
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
    # Only unquoted YAML null literals denote missing/null; quoted "null" or "~" stay literal strings.
    if s.lower() in {"null", "~"}:
        return None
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


def _frontmatter_str(meta: dict[str, Any], key: str) -> str:
    """Safely extract a scalar string from frontmatter; missing/unquoted-null/container values become `""`."""
    val = meta.get(key)
    if val is None or isinstance(val, (list, dict)):
        return ""
    return str(val).strip()


def _parse_jinghong_frontmatter_doc(fm_block: str, body: str) -> dict[str, Any]:
    """Strictly parse a document exported by jinghong (`format: jinghong-doc/v1`)."""
    meta = _parse_frontmatter_block(fm_block)
    fmt = _frontmatter_str(meta, "format").lower()
    if fmt != JINGHONG_DOC_FORMAT:
        raise ValueError(
            f"文档头部的 format 字段不是受支持的内置格式（需要 format: {JINGHONG_DOC_FORMAT}），已拒绝入库"
        )

    errors: list[str] = []

    title = _frontmatter_str(meta, "title")
    if not title:
        errors.append("缺少 title 字段")
    elif title.lower() in _TEMPLATE_TITLES:
        errors.append("title 仍为默认模板占位文案，请改为实际文档标题")

    site_text = _frontmatter_str(meta, "site")
    site = _normalize_site_value(site_text) if site_text else ""
    if not site_text:
        errors.append("缺少 site 字段")
    elif not site:
        errors.append("site 格式无效，请填写有效域名（如 example.com）")

    summary = _frontmatter_str(meta, "summary")
    if summary and summary.lower() in _TEMPLATE_SUMMARY_HINTS:
        errors.append("summary 仍为默认模板占位文案，请填写实际摘要")

    conf_text = _frontmatter_str(meta, "confidence")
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

    # Trim only surrounding blank lines so meaningful Markdown leading indentation (e.g. 4-space code blocks) stays intact.
    clean_body = body.strip("\n")
    if not clean_body.strip():
        errors.append("文档正文为空")

    errors.extend(validate_document_fields(title=title, summary=summary, tags=tags))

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
        "title": title,
        "summary": summary,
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

    text = content.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    if not text.strip():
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
        errors.append("至少需要包含一个非空的内置正文章节（## 关键信息 / ## 核心代码实现 / ## 操作步骤 / ## 风险与备注）")

    confidence = "medium"
    if "confidence" in sections:
        try:
            confidence = _parse_confidence(sections["confidence"])
        except ValueError as exc:
            errors.append(str(exc))

    tags = _parse_tags(sections["tags"]) if "tags" in sections else []
    errors.extend(validate_document_fields(title=title, summary=summary, tags=tags))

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
        "title": title,
        "summary": summary,
        "body_md": text,
        "confidence": confidence,
        "tags": tags,
        "sections": section_order,
    }
