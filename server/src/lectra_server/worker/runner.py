"""Outbound worker. Start with a dedicated worker credential and registered adapters."""

import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID, uuid4, uuid5

import httpx
from lectra_core import (
    ASRAdapter, ASRRequest, LocalExtractiveLLMAdapter, Segment, SummaryRequest, TranscriptRevision, clean_text,
)
from pydantic import ValidationError

from ..services.text import EMBEDDING, SUMMARY_MODEL, normalized, segment_text

log = logging.getLogger(__name__)


class WhisperAdapter(ASRAdapter):
    runtime_name = "faster-whisper"

    def __init__(self, model_name: str, device: str):
        from faster_whisper import WhisperModel

        self.model = WhisperModel(model_name, device=device, compute_type="float16" if device == "cuda" else "int8")

    def transcribe(self, request: ASRRequest) -> TranscriptRevision:
        results, info = self.model.transcribe(
            str(request.audio_path), language=None if request.language == "auto" else request.language,
            condition_on_previous_text=False,
        )
        segments = []
        for result in results:
            cleaned = clean_text(result.text, remove_fillers=True, remove_repetitions=True)
            segments.append(Segment(
                segment_id=uuid4(), language=info.language,
                start_ms=request.chunk_offset_ms + round(result.start * 1000),
                end_ms=request.chunk_offset_ms + round(result.end * 1000), verbatim=result.text,
                clean=cleaned.cleaned if request.mode == "clean" else None,
            ))
        return TranscriptRevision(
            revision_id=uuid4(), session_id=request.session_id, created_at=datetime.now(timezone.utc),
            origin="clean_asr" if request.mode == "clean" else "asr", model_id=request.model_id,
            runtime=self.runtime_name, transcript_mode=request.mode, segments=segments,
        )


class Worker:
    def __init__(self, client: httpx.Client, *, asr_models: list[str], device: str):
        self.client = client
        self.asr_models = asr_models
        self.device = device
        self.adapters: dict[str, ASRAdapter] = {}

    def request(self, method: str, path: str, **kwargs):
        response = self.client.request(method, path, **kwargs)
        response.raise_for_status()
        return response.json()

    def process(self, job: dict, headers: dict) -> dict:
        session_id = UUID(job["session_id"])
        job_id = UUID(job["job_id"])
        options = job["options"]
        model_id = job["model_id"]
        if job["kind"] == "asr":
            if model_id not in self.adapters:
                self.adapters[model_id] = WhisperAdapter(model_id.split(":", 1)[1], self.device)
            adapter = self.adapters[model_id]
            segments = []
            with TemporaryDirectory() as directory:
                for chunk in job["audio_chunks"]:
                    path = Path(directory) / str(UUID(chunk["chunk_id"]))
                    with self.client.stream("GET", chunk["url"], headers=headers) as response:
                        response.raise_for_status()
                        with path.open("wb") as file:
                            for part in response.iter_bytes():
                                file.write(part)
                    result = adapter.transcribe(ASRRequest(
                        session_id=session_id, audio_path=path, model_id=model_id,
                        language=options["language"], mode=options["mode"], chunk_offset_ms=chunk["start_ms"],
                    ))
                    for index, segment in enumerate(result.segments):
                        start = max(segment.start_ms, chunk["start_ms"])
                        end = min(segment.end_ms, chunk["end_ms"])
                        if end > start:
                            segments.append(segment.model_copy(update={
                                "segment_id": uuid5(job_id, f"{chunk['chunk_id']}/{index}"),
                                "start_ms": start, "end_ms": end,
                            }))
                    path.unlink()
            revision = TranscriptRevision(
                revision_id=job_id, session_id=session_id, parent_revision_id=job["input_revision_id"],
                created_at=datetime.now(timezone.utc), origin="clean_asr" if options["mode"] == "clean" else "asr",
                model_id=model_id, runtime=adapter.runtime_name, transcript_mode=options["mode"],
                segments=sorted(segments, key=lambda segment: (segment.start_ms, segment.end_ms)),
            )
            return revision.model_dump(mode="json")

        revision = TranscriptRevision.model_validate(self.request("GET", job["revision_url"], headers=headers))
        if job["kind"] == "summarize":
            summary = LocalExtractiveLLMAdapter().summarize(SummaryRequest(
                session_id=session_id, revision=revision, template_id=options["template_id"],
                provider=SUMMARY_MODEL, model_id=model_id,
            ))
            return summary.model_copy(update={"summary_id": job_id}).model_dump(mode="json")

        texts = [normalized(segment_text(segment)) for segment in revision.segments]
        return {"vectors": {
            str(segment.segment_id): vector
            for segment, vector in zip(revision.segments, EMBEDDING.embed(texts), strict=True)
        }}

    def claim(self) -> dict | None:
        return self.request("POST", "/v1/workers/claim", json={
            "models": [SUMMARY_MODEL, EMBEDDING.model_id, *self.asr_models],
            "accelerator": "gpu" if self.device == "cuda" else "cpu",
            "runtimes": ["lectra-core", *(["faster-whisper"] if self.asr_models else [])],
        })["job"]

    def run_job(self, job: dict, executor: ThreadPoolExecutor) -> None:
        headers = {"X-Lectra-Lease": job["lease_token"]}
        base = f"/v1/workers/jobs/{job['job_id']}"
        interval = min(15.0, job["lease_seconds"] / 3)
        future = executor.submit(self.process, job, headers)
        while not wait([future], timeout=interval).done:
            try:
                self.request("POST", base + "/heartbeat", headers=headers, json={})
            except (httpx.HTTPStatusError, httpx.RequestError) as exc:
                future.cancel()
                wait([future])
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 401:
                    raise
                log.warning("Lease heartbeat interrupted")
                return
        try:
            result = future.result()
        except (httpx.HTTPStatusError, httpx.RequestError, ValidationError, RuntimeError, ValueError, OSError) as exc:
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in {401, 403, 404, 409}:
                log.warning("Worker authorization or lease ended")
                return
            retryable = isinstance(exc, (httpx.RequestError, OSError)) or (
                isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code >= 500
            )
            code = "temporary_failure" if retryable else "processing_failed"
            self.request("POST", base + "/fail", headers=headers, json={"code": code, "retryable": retryable})
            return
        for attempt in range(3):
            try:
                self.request("POST", base + "/complete", headers=headers, json={"result": result})
                return
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 422:
                    self.request("POST", base + "/fail", headers=headers,
                                 json={"code": "invalid_input", "retryable": False})
                    return
                if exc.response.status_code < 500 or attempt == 2:
                    raise
            except httpx.RequestError:
                if attempt == 2:
                    raise
            time.sleep(0.25 * (attempt + 1))


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    token = os.environ.get("LECTRA_WORKER_TOKEN")
    if not token:
        raise SystemExit("LECTRA_WORKER_TOKEN is required")
    asr_models = os.environ.get("LECTRA_WORKER_ASR_MODELS", "").split()
    if any(not model.startswith("faster-whisper:") or not model.split(":", 1)[1] for model in asr_models):
        raise SystemExit("Worker ASR models must use faster-whisper:<model>")
    if asr_models:
        try:
            import faster_whisper  # noqa: F401
        except ImportError as exc:
            raise SystemExit("Install the asr extra before enabling faster-whisper") from exc
    device = os.environ.get("LECTRA_WORKER_DEVICE", "cpu")
    if device not in {"cpu", "cuda"}:
        raise SystemExit("LECTRA_WORKER_DEVICE must be cpu or cuda")
    url = os.environ.get("LECTRA_API_URL", "http://127.0.0.1:8765")
    timeout = httpx.Timeout(30)
    with httpx.Client(base_url=url, headers={"Authorization": f"Bearer {token}"}, timeout=timeout) as client:
        worker = Worker(client, asr_models=asr_models, device=device)
        with ThreadPoolExecutor(max_workers=1) as executor:
            while True:
                try:
                    job = worker.claim()
                    if job:
                        worker.run_job(job, executor)
                        continue
                except httpx.HTTPStatusError as exc:
                    if exc.response.status_code == 401:
                        raise SystemExit("Worker credentials rejected") from None
                    log.warning("Worker API returned HTTP %d", exc.response.status_code)
                except httpx.RequestError:
                    log.warning("Worker API unavailable")
                time.sleep(2)
