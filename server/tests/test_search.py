from uuid import uuid4

import pytest

from conftest import upload_session, upload_transcript


def test_japanese_short_terms_filters_and_verified_citations(host, alice, outsider):
    course = str(uuid4())
    body, path, _ = upload_session(host, alice, course_id=course, cloud_ai_allowed=False)
    public_text, _ = upload_transcript(host, alice, body, texts=("量子力学では波動関数を扱います。",))
    foreign, _, _ = upload_session(host, outsider, course_id=course)
    upload_transcript(host, outsider, foreign, texts=("波動関数 外部所有者限定",))
    private, private_path, _ = upload_session(host, alice, course_id=course)
    upload_transcript(host, alice, private, texts=("波動関数 公開取り消し",))
    detail = host.client.get(private_path, headers=alice.headers)
    restricted = {**private, "policy": {**private["policy"], "remote_transcript_allowed": False}}
    assert host.client.put(private_path, headers={**alice.headers, "If-Match": detail.headers["ETag"]},
                           json=restricted).status_code == 200
    for mode in ("fulltext", "hybrid", "semantic"):
        response = host.client.post("/v1/search", headers=alice.headers, json={
            "query": "波動", "mode": mode, "course_id": course, "speaker_id": "teacher",
            "from": "2026-12-01T00:00:00Z", "to": "2026-12-09T00:00:00Z",
        })
        assert response.status_code == 200, response.text
        hits = response.json()["results"]
        assert [item["session_id"] for item in hits] == [body["session_id"]]
        assert hits[0]["revision_id"] == public_text["revision_id"]
    query = "波動関数"
    citations = host.client.post("/v1/ask", headers=alice.headers, json={"query": query}).json()["citations"]
    assert len(citations) == 1
    citation = citations[0]
    assert citation["excerpt"] == public_text["segments"][0]["verbatim"]
    source = host.client.get(citation["url"], headers=alice.headers).json()["segments"][0]
    for key in ("segment_id", "start_ms", "end_ms"):
        assert citation[key] == source[key]
    assert host.client.get(citation["url"], headers=outsider.headers).status_code == 404
    assert host.client.post("/v1/ask", headers=alice.headers, json={"query": query, "provider": "cloud"}).status_code == 403
    assert host.client.delete(path, headers=alice.headers).status_code == 200
    assert host.client.post("/v1/search", headers=alice.headers, json={"query": query}).json()["results"] == []


@pytest.mark.parametrize("prefix", ["㍿" * 310, "ｶﾞ" * 310, "前" + " " * 430])
def test_excerpt_preserves_original_text_around_normalized_match(host, alice, prefix):
    body, _, _ = upload_session(host, alice)
    text = prefix + "量子力学 ＡＢＣ" + "後" * 320
    upload_transcript(host, alice, body, texts=(text,))
    response = host.client.post("/v1/search", headers=alice.headers, json={"query": "量子力学 abc", "mode": "fulltext"})
    assert response.status_code == 200
    assert response.json()["results"][0]["excerpt"] == text[len(prefix) - 70:len(prefix) + 230]
