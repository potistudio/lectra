"""Deterministic non-destructive transcript cleanup (fillers and repetitions)."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Japanese standalone fillers (guarded by start/punctuation/space boundaries so content words stay intact)
_JA_FILLER_RE = re.compile(
    r"(?:(?<=^)|(?<=[\s、。,.!?！？「」]))"
    r"(?:えーと|えっと|えー+|あのー+|あー+|うーん|うー+|まあ|まー|そのー+)"
    r"(?:[、,\s]+|(?=$|[。!?！？]))"
)

# English standalone fillers
_EN_FILLER_RE = re.compile(
    r"(?i)(?:(?<=^)|(?<=[\s,.;:!?]))\b(?:um+|uh+|er+|ah+|you know|i mean)\b(?:,?\s+|(?=$|[.!?]))"
)

# Immediate word/phrase repetitions ("the the", "つまり つまり", "これは、これは")
_EN_REPEAT_RE = re.compile(r"(?i)\b([a-z]+)(?:\s+\1\b)+")
_JA_REPEAT_RE = re.compile(r"([\u3040-\u30ff\u4e00-\u9fff]{2,8})(?:[、,\s]*\1)+")


@dataclass(frozen=True)
class CleanResult:
    original: str
    cleaned: str
    removed_fillers: list[str]
    removed_repetitions: list[str]
    word_timing_preserved: bool


def clean_text(
    text: str,
    *,
    remove_fillers: bool = False,
    remove_repetitions: bool = False,
) -> CleanResult:
    """Deterministically clean fillers and/or repetitions while keeping original untouched."""
    result = text
    removed_fillers: list[str] = []
    removed_repetitions: list[str] = []

    if remove_fillers:
        for pattern in (_JA_FILLER_RE, _EN_FILLER_RE):
            matches = [m.group(0).strip() for m in pattern.finditer(result)]
            removed_fillers.extend(m for m in matches if m)
            result = pattern.sub("", result)

    if remove_repetitions:
        for pattern in (_EN_REPEAT_RE, _JA_REPEAT_RE):
            matches = [m.group(0).strip() for m in pattern.finditer(result)]
            removed_repetitions.extend(m for m in matches if m)
            result = pattern.sub(r"\1", result)

    # Normalize spacing without collapsing intentional line breaks
    result = re.sub(r"[ \t]{2,}", " ", result).strip()
    changed = result != text.strip()
    return CleanResult(
        original=text,
        cleaned=result,
        removed_fillers=removed_fillers,
        removed_repetitions=removed_repetitions,
        word_timing_preserved=not changed,
    )
