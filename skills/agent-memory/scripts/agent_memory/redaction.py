from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class RedactionResult:
    value: str
    findings: tuple[str, ...]


_PLACEHOLDER = (
    r"(?:\$\{\{[^}\n]*\}\}|\$\{\w+\}|\$\([^)\n]*\)|(?-i:\$[A-Z_][A-Z0-9_]*|<[A-Z_-]+>|<[a-z_-]+>)"
    r"|%\w+%|\*+|\[REDACTED[^\]]*\])"
)
_BARE = r"[^\s,'\"}]"
_BARE_END = r"(?=[\s,'\"}]|$)"
_STRONG = rf"(?:{_BARE}*\d|(?-i:[^\s,'\"}}a-z]*[a-z][^\s,'\"}}A-Z]*[A-Z])|(?={_BARE}{{12}}){_BARE}*[^\w\s,'\"}}-])"

PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    (
        "private-key",
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S),
        "[REDACTED_PRIVATE_KEY]",
    ),
    ("bearer", re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}={0,2}"), "Bearer [REDACTED]"),
    (
        "jwt",
        re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*"),
        "[REDACTED_TOKEN]",
    ),
    (
        "url-credentials",
        re.compile(r"(?i)(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*://[^\s/:@]*):[^\s/@]+@"),
        r"\1:[REDACTED]@",
    ),
    ("openai-key", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"), "[REDACTED_API_KEY]"),
    ("github-token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})"), "[REDACTED_TOKEN]"),
    ("aws-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    ("google-api-key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}(?![\w-])"), "[REDACTED_API_KEY]"),
    ("stripe-key", re.compile(r"\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}"), "[REDACTED_API_KEY]"),
    ("slack-token", re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}"), "[REDACTED_TOKEN]"),
    (
        "vendor-token",
        re.compile(r"\b(?:hf_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36})"),
        "[REDACTED_TOKEN]",
    ),
    (
        "secret-assignment",
        re.compile(
            r"(?i)(?<![\w-])(-{0,2}(?:[A-Za-z0-9]+[_-])*"
            r"(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret"
            r"|token|password|passwd|secret)"
            rf"[\"']?\s*(?:=\s*|:\s*(?=[\"']|{_STRONG})))"
            rf"(?:\"(?!{_PLACEHOLDER}\")[^\"\n]{{6,}}\"|'(?!{_PLACEHOLDER}')[^'\n]{{6,}}'"
            rf"|(?!{_PLACEHOLDER}{_BARE_END}){_BARE}{{6,}})"
        ),
        r"\1[REDACTED]",
    ),
    ("email", re.compile(r"(?<![\w.+-])[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}(?![\w.-])"), "[REDACTED_EMAIL]"),
    (
        "phone",
        re.compile(r"(?<!\d)(?:\+?\d{1,3}[ .-]?)?(?:\(?\d{2,4}\)?[ .-]?)\d{3,4}[ .-]\d{4}(?!\d)"),
        "[REDACTED_PHONE]",
    ),
    (
        "absolute-path",
        re.compile(
            r"(?<![\w.])(?:/(?:mnt/)?[a-z]/Users/[^\s'\";,)}\]]+"
            r"|/(?:home|Users|private|var/folders|tmp)/[^\s'\";,)}\]]+"
            r"|[a-z]:[\\/](?:Users|Documents and Settings)[\\/][^\s'\";,)}\]]+)",
            re.I,
        ),
        "[REDACTED_PATH]",
    ),
)


def redact_text(value: str) -> RedactionResult:
    findings: list[str] = []
    redacted = value.replace("\x00", "")
    for name, pattern, replacement in PATTERNS:
        redacted, count = pattern.subn(replacement, redacted)
        if count:
            findings.extend([name] * count)
    return RedactionResult(redacted, tuple(findings))


def redact_value(value: Any) -> tuple[Any, list[str]]:
    findings: list[str] = []
    if isinstance(value, str):
        result = redact_text(value)
        return result.value, list(result.findings)
    if isinstance(value, list):
        output = []
        for item in value:
            redacted, nested = redact_value(item)
            output.append(redacted)
            findings.extend(nested)
        return output, findings
    if isinstance(value, dict):
        output = {}
        for key, item in value.items():
            redacted, nested = redact_value(item)
            output[str(key)] = redacted
            findings.extend(nested)
        return output, findings
    return value, findings
