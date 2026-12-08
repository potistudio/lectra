from fastapi.testclient import TestClient

from lectra_server.config import Settings
from lectra_server.main import create_app

from conftest import bearer, credential


def test_default_sqlite_api_starts_without_optional_services(tmp_path):
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'zero-infra.sqlite3'}",
                        audio_storage_dir=tmp_path / "audio")
    with TestClient(create_app(settings)) as client:
        assert client.get("/healthz").json() == {"status": "ok"}
        assert client.get("/v1/capabilities").status_code == 401
        assert client.post("/mcp", json={}).status_code == 404
        paths = client.get("/openapi.json").json()["paths"]
        assert "/v1/sessions/{session_id}/audio/{chunk_id}" in paths
        assert paths["/v1/jobs"]["post"]["responses"]["202"]
    assert settings.max_chunk_size == 64 * 1024 * 1024


def test_json_size_limits_and_cors_allowlist(host, alice):
    host.settings.max_json_size = 128
    with TestClient(create_app(host.settings)) as client:
        for content in (b"x" * 129, iter((b"x" * 64, b"x" * 65))):
            too_large = client.post("/v1/search", headers={**alice.headers, "Content-Type": "application/json"},
                                    content=content)
            assert too_large.status_code == 413
            assert too_large.json()["error"]["code"] == "body_too_large"
        for origin in ("https://archive.test", "https://untrusted.test"):
            health = client.get("/healthz", headers={"Origin": origin})
            assert (health.headers.get("access-control-allow-origin") == origin) == (origin == "https://archive.test")


def test_mcp_only_app_exposes_no_archive_write_api(host, alice):
    _, token = credential(host, "mcp")
    with TestClient(create_app(host.settings, mcp_only=True)) as client:
        assert client.get("/healthz").status_code == 200
        assert client.get("/v1/sessions", headers=alice.headers).status_code == 404
        initialize = client.post("/mcp", headers=bearer(token), json={"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        assert initialize.status_code == 200
