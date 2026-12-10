"""LLM summarization through a local Ollama server or a cloud API (SPEC-01 §5).

Both adapters share one prompt format: every transcript segment is shown as ``[S<n>]`` with its
timestamp, the model cites those markers, and the markers are mapped back to verified
``Citation`` objects. Markers that do not name a real segment are dropped, never invented.

Network rules (README "Default Deny"):
- Ollama is only ever contacted on a loopback address.
- Cloud adapters refuse to run unless the session policy allows cloud AI.
- API keys are only placed in request headers and are scrubbed from every error message.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit
from uuid import uuid4

from .ai_adapters import LLMAdapter, SummaryRequest, validate_citations
from .policy import PolicyAction, assert_policy_allowed
from .schema import Citation, Segment, Summary, TranscriptRevision

# (url, headers, json body, timeout seconds) -> parsed JSON response
Transport = Callable[[str, dict[str, str], dict, float], dict]

CLOUD_PROVIDERS = ("openai", "anthropic", "gemini", "openrouter")
DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"

# Characters of transcript sent in one request. Longer lectures are summarized part by part and
# the partial notes are merged in a final request (the [S<n>] markers stay valid throughout).
OLLAMA_MAX_CHARS = 12_000
CLOUD_MAX_CHARS = 60_000
OLLAMA_TIMEOUT_S = 900.0
CLOUD_TIMEOUT_S = 300.0


class LLMProviderError(RuntimeError):
    """The LLM could not produce a summary (unreachable, HTTP error, empty answer)."""


SYSTEM_PROMPT = """あなたは大学の講義ノートを作るアシスタントです。
与えられた文字起こしだけを根拠にして、日本語の Markdown で書いてください。

守ること:
- 文字起こしに書かれていないことを補ったり推測したりしない。課題の期限・提出方法・試験範囲などがはっきり言われていなければ「不明」と書く。
- 箇条書きの各項目の末尾に、根拠になった発話の番号を [S12] や [S12, S15] の形で付ける。番号は文字起こしにあるものだけを使う。
- 前置きやあいさつは書かず、本文だけを出力する。"""

TEMPLATE_INSTRUCTIONS: dict[str, str] = {
    "講義要約": "講義全体の要約を作ってください。「## 概要」に 3〜5 行、「## 要点」に主要なトピックを箇条書き、「## 課題・連絡事項」に課題や連絡があれば箇条書き（なければ「なし」）。",
    "重要語句": "講義に出てきた重要な用語・人名・概念を「## 重要語句」に箇条書きし、それぞれ講義での説明を 1 行で添えてください。",
    "課題・試験情報": "課題・レポート・小テスト・試験・提出物について言及された内容だけを「## 課題・試験情報」に箇条書きしてください。内容・期限・提出方法・範囲を分けて書き、言われていない項目は「不明」とします。言及がなければ「言及なし」とだけ書きます。",
    "復習問題": "講義内容の理解を確かめる復習問題を 5 問、「## 復習問題」に作り、それぞれに講義で説明された解答を添えてください。",
}
TEMPLATE_INSTRUCTIONS["lecture_summary"] = TEMPLATE_INSTRUCTIONS["講義要約"]

PARTIAL_INSTRUCTION = (
    "これは長い講義の一部（{part}/{total}）です。後でまとめるための詳細なメモを箇条書きで作ってください。"
    "話題・定義・例・課題や連絡事項をもらさず書き、各項目に [S番号] を付けてください。"
)
MERGE_INSTRUCTION = (
    "以下は 1 つの講義を分割して作ったメモです。メモの内容だけを使い、[S番号] をそのまま残して次の指示どおりにまとめてください。\n\n"
)

_MARKER = re.compile(r"\[\s*(S\d+(?:\s*(?:[,、，]|-|–|〜|~)\s*S?\d+)*)\s*\]")
_THINK = re.compile(r"<think>.*?</think>", re.DOTALL)


def _fmt_ms(ms: int) -> str:
    s = ms // 1000
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m:02d}:{sec:02d}"


def _segment_text(seg: Segment) -> str:
    return " ".join((seg.edited or seg.clean or seg.verbatim).split())


def transcript_lines(revision: TranscriptRevision) -> list[tuple[int, str]]:
    """``(segment index, "[S<n>] [mm:ss] text")`` for every non-empty segment."""
    out: list[tuple[int, str]] = []
    for i, seg in enumerate(revision.segments):
        text = _segment_text(seg)
        if not text:
            continue
        who = "（自分）" if seg.speaker_kind == "self" else ""
        out.append((i, f"[S{i + 1}] [{_fmt_ms(seg.start_ms)}] {who}{text}"))
    return out


def split_lines(lines: list[str], max_chars: int) -> list[list[str]]:
    parts: list[list[str]] = []
    cur: list[str] = []
    size = 0
    for line in lines:
        if cur and size + len(line) + 1 > max_chars:
            parts.append(cur)
            cur, size = [], 0
        cur.append(line)
        size += len(line) + 1
    if cur:
        parts.append(cur)
    return parts


def _expand(token: str) -> list[int]:
    nums: list[int] = []
    for piece in re.split(r"\s*[,、，]\s*", token):
        bounds = [int(n) for n in re.findall(r"\d+", piece)]
        if len(bounds) == 2 and re.search(r"-|–|〜|~", piece) and 0 <= bounds[1] - bounds[0] <= 50:
            nums.extend(range(bounds[0], bounds[1] + 1))
        else:
            nums.extend(bounds)
    return nums


def resolve_citations(markdown: str, revision: TranscriptRevision) -> tuple[str, list[Citation]]:
    """Replace ``[S<n>]`` markers with timestamps and collect verified citations.

    Unknown segment numbers are removed from the text instead of being shown as evidence.
    """
    segs = revision.segments
    cited: dict[int, None] = {}

    def repl(m: re.Match[str]) -> str:
        valid = [n for n in _expand(m.group(1)) if 1 <= n <= len(segs)]
        if not valid:
            return ""
        for n in valid:
            cited.setdefault(n - 1, None)
        stamps = ", ".join(_fmt_ms(segs[n - 1].start_ms) for n in dict.fromkeys(valid))
        return f"[{stamps}]"

    text = _MARKER.sub(repl, markdown)
    text = re.sub(r"[ \t]+\n", "\n", text).strip() + "\n"
    raw = [
        Citation(
            revision_id=revision.revision_id,
            segment_id=segs[i].segment_id,
            start_ms=segs[i].start_ms,
            end_ms=segs[i].end_ms,
        )
        for i in sorted(cited)
    ]
    return text, validate_citations(revision, raw)


def _scrub(message: str, secret: str | None) -> str:
    if secret:
        message = message.replace(secret, "***")
    return message[:500]


def http_post_json(url: str, headers: dict[str, str], body: dict, timeout: float) -> dict:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    for k, v in headers.items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(detail)
            err = parsed.get("error")
            detail = (err.get("message") if isinstance(err, dict) else err) or detail
        except ValueError:
            pass
        raise LLMProviderError(f"HTTP {exc.code}: {str(detail)[:300]}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise LLMProviderError(f"接続できません: {reason}") from None
    except ValueError as exc:
        raise LLMProviderError(f"応答を読めません: {exc}") from None


class _ChatSummarizer(LLMAdapter):
    """Shared map-reduce summarization over a ``chat(system, user) -> str`` primitive."""

    model_id: str
    max_chars: int

    def chat(self, system: str, user: str) -> str:  # pragma: no cover - overridden
        raise NotImplementedError

    def _ask(self, system: str, user: str) -> str:
        text = _THINK.sub("", self.chat(system, user)).strip()
        if not text:
            raise LLMProviderError("モデルの応答が空でした")
        return text

    def summarize(self, request: SummaryRequest) -> Summary:
        if self.is_cloud or request.is_cloud_provider:
            assert_policy_allowed(request.policy, PolicyAction.CLOUD_AI)
        lines = [line for _, line in transcript_lines(request.revision)]
        if not lines:
            raise LLMProviderError("要約できる発話がありません")
        instruction = TEMPLATE_INSTRUCTIONS.get(request.template_id, TEMPLATE_INSTRUCTIONS["講義要約"])
        if request.custom_prompt:
            instruction = request.custom_prompt
        parts = split_lines(lines, self.max_chars)
        if len(parts) == 1:
            markdown = self._ask(SYSTEM_PROMPT, f"{instruction}\n\n# 文字起こし\n" + "\n".join(parts[0]))
        else:
            focus = f"\n\n最終的な要約の指示に関係する内容を優先してください。\n{request.custom_prompt}" if request.custom_prompt else ""
            notes = [
                self._ask(
                    SYSTEM_PROMPT,
                    PARTIAL_INSTRUCTION.format(part=i + 1, total=len(parts)) + focus + "\n\n# 文字起こし\n" + "\n".join(p),
                )
                for i, p in enumerate(parts)
            ]
            merged = "\n\n".join(f"### パート {i + 1}\n{n}" for i, n in enumerate(notes))
            markdown = self._ask(SYSTEM_PROMPT, MERGE_INSTRUCTION + instruction + "\n\n# メモ\n" + merged)
        text, citations = resolve_citations(markdown, request.revision)
        return Summary(
            summary_id=uuid4(),
            session_id=request.session_id,
            revision_id=request.revision.revision_id,
            created_at=datetime.now(timezone.utc),
            provider=self.provider_name,
            model_id=self.model_id,
            template_id=request.template_id,
            markdown=text,
            citations=citations,
        )


def is_loopback_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1")


class OllamaLLMAdapter(_ChatSummarizer):
    provider_name = "ollama"
    is_cloud = False
    max_chars = OLLAMA_MAX_CHARS

    def __init__(self, model_id: str, base_url: str = DEFAULT_OLLAMA_URL, transport: Transport = http_post_json) -> None:
        if not is_loopback_url(base_url):
            raise LLMProviderError("Ollama の URL は http://127.0.0.1 か localhost のみ使えます")
        self.model_id = model_id
        self.base_url = base_url.rstrip("/")
        self.transport = transport

    def chat(self, system: str, user: str) -> str:
        body = {
            "model": self.model_id,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "stream": False,
            "think": False,
            "options": {"temperature": 0.2, "num_ctx": 16384},
        }
        url = f"{self.base_url}/api/chat"
        try:
            resp = self.transport(url, {}, body, OLLAMA_TIMEOUT_S)
        except LLMProviderError as exc:
            # Models without a thinking mode reject the flag on some Ollama versions.
            if "think" not in str(exc).lower():
                raise LLMProviderError(f"Ollama: {exc}") from None
            body.pop("think")
            resp = self.transport(url, {}, body, OLLAMA_TIMEOUT_S)
        if resp.get("error"):
            raise LLMProviderError(f"Ollama: {resp['error']}")
        return str((resp.get("message") or {}).get("content") or "")


class CloudLLMAdapter(_ChatSummarizer):
    is_cloud = True
    max_chars = CLOUD_MAX_CHARS

    def __init__(self, provider: str, model_id: str, api_key: str, transport: Transport = http_post_json) -> None:
        if provider not in CLOUD_PROVIDERS:
            raise LLMProviderError(f"未対応のプロバイダです: {provider}")
        if not api_key:
            raise LLMProviderError("API キーが登録されていません")
        if not model_id:
            raise LLMProviderError("モデル ID が設定されていません")
        self.provider_name = provider
        self.model_id = model_id
        self._key = api_key
        self.transport = transport

    def chat(self, system: str, user: str) -> str:
        try:
            return self._chat(system, user)
        except LLMProviderError as exc:
            raise LLMProviderError(_scrub(f"{self.provider_name}: {exc}", self._key)) from None
        except (KeyError, IndexError, TypeError, AttributeError):
            raise LLMProviderError(f"{self.provider_name}: 応答の形式が想定と違います") from None

    def _chat(self, system: str, user: str) -> str:
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        p = self.provider_name
        if p in ("openai", "openrouter"):
            url = (
                "https://api.openai.com/v1/chat/completions"
                if p == "openai"
                else "https://openrouter.ai/api/v1/chat/completions"
            )
            resp = self.transport(
                url, {"Authorization": f"Bearer {self._key}"}, {"model": self.model_id, "messages": messages}, CLOUD_TIMEOUT_S
            )
            return str(resp["choices"][0]["message"]["content"] or "")
        if p == "anthropic":
            resp = self.transport(
                "https://api.anthropic.com/v1/messages",
                {"x-api-key": self._key, "anthropic-version": "2023-06-01"},
                {"model": self.model_id, "max_tokens": 8192, "system": system, "messages": messages[1:]},
                CLOUD_TIMEOUT_S,
            )
            return "".join(b.get("text", "") for b in resp["content"] if b.get("type") == "text")
        # gemini
        resp = self.transport(
            f"https://generativelanguage.googleapis.com/v1beta/models/{quote(self.model_id, safe='')}:generateContent",
            {"x-goog-api-key": self._key},
            {
                "systemInstruction": {"parts": [{"text": system}]},
                "contents": [{"role": "user", "parts": [{"text": user}]}],
            },
            CLOUD_TIMEOUT_S,
        )
        return "".join(part.get("text", "") for part in resp["candidates"][0]["content"]["parts"])
