import json
from uuid import uuid4

from sqlalchemy import select

from lectra_server.db import session_scope
from lectra_server.models import AuditLog

from conftest import bearer, credential, upload_session, upload_summary, upload_transcript


def rpc(host, token, method, params=None):
    return host.client.post("/mcp", headers=bearer(token) if token else {}, json={
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params or {},
    })


def tool(host, token, name, **args):
    response = rpc(host, token, "tools/call", {"name": name, "arguments": args})
    assert response.status_code == 200, response.text
    payload = response.json()["result"]
    content = payload["content"][0]["text"]
    assert len(response.text) <= 20_000
    return json.loads(content), payload["isError"]


def test_streamable_mcp_auth_audience_initialization_and_tool_schema(host, alice):
    identity, token = credential(host, "mcp")
    _, worker = credential(host, "worker")
    for denied in (None, alice.token, worker):
        assert rpc(host, denied, "initialize").status_code == 401
    assert host.client.get("/v1/devices", headers=bearer(token)).status_code == 401
    opened = rpc(host, token, "initialize", {"protocolVersion": "2025-03-26"})
    assert opened.json()["result"]["protocolVersion"] == "2025-03-26"
    note = host.client.post("/mcp", headers=bearer(token), json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert note.status_code == 202 and note.content == b""
    tools = rpc(host, token, "tools/list").json()["result"]["tools"]
    assert {item["name"] for item in tools} == {
        "search", "fetch", "list_courses", "list_sessions", "get_transcript",
        "get_summary", "get_assignments", "get_recording_metadata",
    }
    assert all(item["annotations"]["readOnlyHint"] and item["inputSchema"]["type"] == "object" for item in tools)
    assert host.client.get("/mcp", headers=bearer(token)).status_code == 405
    assert host.client.post("/mcp", headers={**bearer(token), "Origin": "https://other.test"},
                            json={"jsonrpc": "2.0", "method": "initialize", "id": 1}).status_code == 403
    assert rpc(host, token, "tools/call", {"name": "delete_recording"}).json()["error"]["code"] == -32602

    assert identity != token


def test_all_tools_exclude_private_and_cross_owner_data_before_counting(host, alice, outsider):
    client_id, token = credential(host, "mcp")
    public_course, hidden_course = str(uuid4()), str(uuid4())
    public, path, _ = upload_session(host, alice, title="公開", mcp_allowed=True, course_id=public_course)
    mixed, _, _ = upload_session(host, alice, title="非公開", course_id=public_course)
    private, _, _ = upload_session(host, alice, title="非公開科目", course_id=hidden_course)
    other, _, _ = upload_session(host, outsider, title="別所有者", mcp_allowed=True, course_id=public_course)
    public_rev, _ = upload_transcript(host, alice, public, texts=("MCP監査対象本文",))
    public_summary, _ = upload_summary(host, alice, public_rev, markdown="MCP要約本文")
    for body, device in ((mixed, alice), (private, alice), (other, outsider)):
        revision, _ = upload_transcript(host, device, body, texts=("MCP監査対象本文 非公開情報",))
        upload_summary(host, device, revision, markdown="非公開情報")
        sid = body["session_id"]
        hidden_ref = f"{sid}/{revision['revision_id']}/{revision['segments'][0]['segment_id']}"
        assert tool(host, token, "fetch", id=hidden_ref)[1]
        for name in ("get_transcript", "get_summary", "get_recording_metadata"):
            assert tool(host, token, name, session_id=sid)[1]

    output, _ = tool(host, token, "search", query="MCP監査対象本文", mode="fulltext")
    assert [result["session_id"] for result in output["results"]] == [public["session_id"]]
    fetched, error = tool(host, token, "fetch", id=output["results"][0]["id"])
    assert not error and fetched["text"] == "MCP監査対象本文"
    assert tool(host, token, "list_courses")[0]["courses"] == [
        {"course_id": public_course, "title": None, "session_count": 1}
    ]
    assert [entry["session_id"] for entry in tool(host, token, "list_sessions")[0]["sessions"]] == [public["session_id"]]
    transcript, _ = tool(host, token, "get_transcript", session_id=public["session_id"], start_ms=0, end_ms=1000)
    assert transcript["segments"][0]["text"] == "MCP監査対象本文"
    summary, _ = tool(host, token, "get_summary", session_id=public["session_id"])
    assert summary["summaries"][0]["markdown"] == "MCP要約本文"
    assignments, _ = tool(host, token, "get_assignments", course_id=public_course)
    assert [item["summary_id"] for item in assignments["assignments"]] == [public_summary["summary_id"]]
    recording, _ = tool(host, token, "get_recording_metadata", session_id=public["session_id"])
    assert recording["title"] == "公開" and recording["has_audio"] is False
    assert tool(host, token, "search", query="MCP", limit=51)[1]

    detail = host.client.get(path, headers=alice.headers)
    public["policy"]["mcp_allowed"] = False
    assert host.client.put(path, headers={**alice.headers, "If-Match": detail.headers["ETag"]},
                           json=public).status_code == 200
    assert tool(host, token, "search", query="MCP")[0]["results"] == []
    assert tool(host, token, "fetch", id=output["results"][0]["id"])[1]
    assert tool(host, token, "get_recording_metadata", session_id=public["session_id"])[1]
    assert tool(host, token, "list_courses")[0]["courses"] == []
    assert tool(host, token, "list_sessions")[0]["sessions"] == []
    assert tool(host, token, "get_assignments")[0]["assignments"] == []

    with session_scope(host.app.state.sessions) as db:
        audits = list(db.scalars(select(AuditLog)))
        assert {row.client_id for row in audits} == {client_id}
        columns = list(AuditLog.__table__.columns.keys())
        serialized = json.dumps([{key: getattr(row, key) for key in columns} for row in audits], ensure_ascii=False)
        for sensitive in [token, "MCP監査対象本文", "MCP要約本文", "非公開情報"]:
            assert sensitive not in serialized
        assert any(row.tool == "fetch" and row.result_count == 0 for row in audits)
        assert any(row.tool == "fetch" and row.result_count == 1 for row in audits)


def test_mcp_transcript_response_bound_and_cursor(host, alice):
    _, token = credential(host, "mcp")
    body, _, _ = upload_session(host, alice, mcp_allowed=True)
    revision, _ = upload_transcript(host, alice, body, texts=("漢" * 18_000, "字" * 18_000, "語" * 18_000))
    args = {"session_id": body["session_id"]}
    cursor = 0
    ids = []
    for index in range(len(revision["segments"])):
        page, failed = tool(host, token, "get_transcript", **args, cursor=cursor)
        assert not failed and page["segments"]
        if index == 0:
            assert page["next_cursor"] is not None
        ids.extend(segment["segment_id"] for segment in page["segments"])
        if page["next_cursor"] is None:
            break
        assert page["next_cursor"] > cursor
        cursor = page["next_cursor"]
    assert ids == [segment["segment_id"] for segment in revision["segments"]]
