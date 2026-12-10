"""Health reporting for manifests under LECTRA_MODELS_DIR."""

import json
from pathlib import Path

from lectra_worker.main import LocalInferenceWorker


def test_health_reports_model_manifests_and_missing_files(tmp_path: Path) -> None:
    for name, method, file_name in [
        ("embed-weights", "direct_download", "model.bin"),
        ("embed-missing", "direct_download", "model.bin"),
        ("bge-m3", "ollama", None),
    ]:
        directory = tmp_path / name
        directory.mkdir()
        (directory / "model.json").write_text(
            json.dumps({
                "model_id": name,
                "kind": "embedding",
                "install_method": method,
                "verification": "verified",
                "file_name": file_name,
            }),
            encoding="utf-8",
        )
        if name == "embed-weights":
            (directory / "model.bin").write_bytes(b"weights")
        elif name == "embed-missing":
            (directory / "model.bin.part").write_bytes(b"partial")
    (tmp_path / "junk").mkdir()

    response = LocalInferenceWorker(models_dir=tmp_path).handle_request({"id": "h", "method": "health"})
    assert response["ok"] is True
    ids = {model["model_id"]: model for model in response["result"]["installed_models"]}
    assert set(ids) == {"embed-weights", "embed-missing", "bge-m3"}
    assert ids["embed-weights"]["file_present"] is True
    assert ids["embed-missing"]["file_present"] is False
    assert ids["bge-m3"]["file_present"] is None
