"""Token usage as reported by the providers (never estimated)."""

from __future__ import annotations


def _int(value: object) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


class UsageMeter:
    """Adds up the tokens of every request made for one answer or summary.

    Providers repeat cumulative counts while a reply is streamed, so only the latest counts of
    the running request are kept.
    """

    def __init__(self) -> None:
        self._done = (0, 0)
        self._current = (0, 0)
        self._reported = False

    def begin_request(self) -> None:
        self._done = (self._done[0] + self._current[0], self._done[1] + self._current[1])
        self._current = (0, 0)

    def feed(self, obj: dict) -> None:
        """Read one streamed object of any supported provider."""
        read, written = self._current
        gemini = obj.get("usageMetadata")
        message = obj.get("message")
        usage = obj.get("usage") or (message.get("usage") if isinstance(message, dict) else None)
        if isinstance(gemini, dict):
            read = _int(gemini.get("promptTokenCount")) + _int(gemini.get("toolUsePromptTokenCount")) or read
            written = _int(gemini.get("candidatesTokenCount")) + _int(gemini.get("thoughtsTokenCount")) or written
        elif isinstance(usage, dict):
            # OpenAI-compatible, or Anthropic (which counts cached input separately).
            read = (
                _int(usage.get("prompt_tokens"))
                or sum(_int(usage.get(k)) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
                or read
            )
            written = _int(usage.get("completion_tokens")) or _int(usage.get("output_tokens")) or written
        else:
            return
        self._current = (read, written)
        self._reported = True

    def total(self) -> dict[str, int] | None:
        """``None`` when the provider reported nothing."""
        if not self._reported:
            return None
        return {
            "input_tokens": self._done[0] + self._current[0],
            "output_tokens": self._done[1] + self._current[1],
        }
