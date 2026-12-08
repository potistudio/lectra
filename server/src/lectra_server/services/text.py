from unicodedata import normalize

from lectra_core import LocalExtractiveLLMAdapter, LocalHashEmbeddingAdapter, Segment


def normalized(value: str) -> str:
    return " ".join(normalize("NFKC", value).casefold().split())


EMBEDDING = LocalHashEmbeddingAdapter()
SUMMARY_MODEL = LocalExtractiveLLMAdapter.provider_name


def segment_text(segment: Segment) -> str:
    if segment.edited is not None:
        return segment.edited
    if segment.clean is not None:
        return segment.clean
    return segment.verbatim
