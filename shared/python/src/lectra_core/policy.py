"""Privacy/sharing policy enforcement and diagnostic log sanitization."""

from __future__ import annotations

import re
from enum import StrEnum
from typing import Any

from .schema import SessionPolicy


class PolicyAction(StrEnum):
    SERVER_SYNC = "server_sync"
    REMOTE_AUDIO = "remote_audio"
    REMOTE_TRANSCRIPT = "remote_transcript"
    REMOTE_SUMMARY = "remote_summary"
    CLOUD_AI = "cloud_ai"
    CLOUD_STORAGE = "cloud_storage"
    MCP_EXPOSE = "mcp_expose"


class PolicyViolationError(PermissionError):
    """Raised when an operation attempts an unpermitted external transfer or exposure."""

    def __init__(self, action: PolicyAction, reason: str) -> None:
        super().__init__(f"Policy denied '{action.value}': {reason}")
        self.action = action
        self.reason = reason


def assert_policy_allowed(
    policy: SessionPolicy,
    action: PolicyAction,
    *,
    global_override_disabled: bool = False,
) -> None:
    """Enforce session privacy flags. Deny flags always take highest precedence."""
    if global_override_disabled:
        raise PolicyViolationError(action, "Feature is globally disabled in configuration.")

    if action == PolicyAction.SERVER_SYNC and not policy.server_sync_allowed:
        raise PolicyViolationError(action, "server_sync_allowed is False.")
    if action == PolicyAction.REMOTE_AUDIO and not (policy.server_sync_allowed and policy.remote_audio_allowed):
        raise PolicyViolationError(action, "remote_audio_allowed or server_sync_allowed is False.")
    if action == PolicyAction.REMOTE_TRANSCRIPT and not (
        policy.server_sync_allowed and policy.remote_transcript_allowed
    ):
        raise PolicyViolationError(action, "remote_transcript_allowed or server_sync_allowed is False.")
    if action == PolicyAction.REMOTE_SUMMARY and not (
        policy.server_sync_allowed and policy.remote_summary_allowed
    ):
        raise PolicyViolationError(action, "remote_summary_allowed or server_sync_allowed is False.")
    if action == PolicyAction.CLOUD_AI and not policy.cloud_ai_allowed:
        raise PolicyViolationError(action, "cloud_ai_allowed is False; unpermitted cloud fallback is forbidden.")
    if action == PolicyAction.CLOUD_STORAGE and not policy.cloud_storage_allowed:
        raise PolicyViolationError(action, "cloud_storage_allowed is False.")
    if action == PolicyAction.MCP_EXPOSE and not policy.mcp_allowed:
        raise PolicyViolationError(action, "mcp_allowed is False.")


_SECRET_KEY_NAMES = {
    "api_key",
    "apikey",
    "authorization",
    "token",
    "access_token",
    "refresh_token",
    "secret",
    "password",
    "client_secret",
    "pairing_code",
}

_CONTENT_KEY_NAMES = {
    "verbatim",
    "transcript",
    "transcript_text",
    "audio",
    "audio_bytes",
    "pcm",
    "markdown",
    "body",
}

_TOKEN_VALUE_PATTERNS = (
    re.compile(r"(?i)bearer\s+[a-z0-9\-._~+/]+=*"),
    re.compile(r"\bsk-[A-Za-z0-9_\-]{12,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\blct_[A-Za-z0-9_\-]{16,}\b"),
)


def _redact_string(value: str) -> str:
    redacted = value
    for pat in _TOKEN_VALUE_PATTERNS:
        redacted = pat.sub("[REDACTED_SECRET]", redacted)
    return redacted


def redact_diagnostic_log(record: Any) -> Any:
    """Strip secrets, tokens, raw audio, and transcript content from diagnostic logs."""
    if isinstance(record, str):
        return _redact_string(record)
    if isinstance(record, bytes):
        return f"<REDACTED_BYTES len={len(record)}>"
    if isinstance(record, list):
        return [redact_diagnostic_log(item) for item in record]
    if isinstance(record, dict):
        sanitized: dict[str, Any] = {}
        for key, value in record.items():
            lower_key = str(key).lower()
            if lower_key in _SECRET_KEY_NAMES:
                sanitized[key] = "[REDACTED_SECRET]"
            elif lower_key in _CONTENT_KEY_NAMES:
                sanitized[key] = "[REDACTED_CONTENT]"
            else:
                sanitized[key] = redact_diagnostic_log(value)
        return sanitized
    return record
