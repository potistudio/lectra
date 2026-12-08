from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="LECTRA_", env_file=".env", extra="ignore")

    database_url: str = "sqlite:///./data/lectra.sqlite3"
    audio_storage_dir: Path = Path("./data/audio")
    max_chunk_size: int = Field(default=64 * 1024 * 1024, gt=0)
    max_json_size: int = Field(default=32 * 1024 * 1024, gt=0)
    cors_origins: list[str] = Field(default_factory=list)
    sync_enabled: bool = True
    remote_asr_enabled: bool = False
    remote_summarize_enabled: bool = False
    search_enabled: bool = True
    mcp_enabled: bool = False
    drive_sync_enabled: bool = False
    admin_bootstrap_token: SecretStr | None = None
    pairing_code_seconds: int = Field(default=300, ge=1, le=600)
    lease_seconds: int = Field(default=60, gt=0)
    asr_models: list[str] = Field(default_factory=lambda: ["faster-whisper:small"])
