<p align="center"><img src="desktop/src-tauri/icons/icon.svg" alt="Lectra" width="128" height="128"></p>

# Lectra

**Lectra** は、Zoom講義の録音からローカルASR文字起こし、要約、全文/意味検索、編集、エクスポート、そして任意の自宅サーバー同期・MCP連携までを一貫して行うローカルファーストな音声アーカイブシステムです。

## 必須原則

1. **PCアプリ単体完結（MUST）**: サーバーPC、アカウント登録、クラウドサービスを一切必要とせず、`desktop/` 単体で録音・文字起こし・ローカル要約・検索・編集・エクスポートが完結します（オフライン動作対応）。
2. **原本不変（Verbatim First）**: 元音声と未編集のASR認識結果を原本として保持し、フィラー除去・手動編集・要約などの加工結果はすべて派生データとして分離保存します。
3. **明示的許可（Default Deny）**: 自動録音・サーバー同期・クラウドAI送信・Google Drive同期・MCP公開はすべて初期 `OFF`。未許可の外部フォールバックは禁止します。
4. **独立構成**: `desktop/` は `server/` への依存を持ちません。`shared/` は単体配布可能な共通契約・ライブラリです。

## リポジトリ構成

```text
lectra/
├── docs/                   # 仕様書 (SPEC-01-desktop.md, SPEC-02-server.md)
├── shared/                 # 共通スキーマ・単体配布可能なコアライブラリ
│   ├── schema/             # 共通データ交換仕様 v1.0 (TypeScript型 + JSON Schema)
│   └── python/             # lectra-core (Pydanticモデル, エクスポート, 時間統合, ASR/LLM契約, ポリシーガード)
├── desktop/                # PCアプリ (macOS / Windows 共通: Tauri 2 + React + Rust + ローカルPythonワーカー)
│   ├── src/                # React + TypeScript UI (7画面, 日英UI, ライト/ダーク)
│   ├── src-tauri/          # Rustコア (SQLite WAL + FTS5, 録音状態マシン, チャンク保存, ジョブキュー, 同期outbox)
│   ├── native/             # OS別ネイティブ音声キャプチャ足場 (macOS Core Audio Tap / Windows WASAPI Loopback)
│   └── worker/             # プロセス分離ローカル推論ワーカー (Cohere Transcribe 2 / Nano / Whisper / llama.cpp等)
└── server/                 # ホストアプリ / 任意接続サーバー (Linux x86_64 想定)
    ├── api/                # FastAPI REST API v1 (デバイス登録, 同期, 楽観ロック, ジョブキュー, RAG検索)
    ├── mcp/                # 読み取り専用 MCP サーバー (Streamable HTTP, 全8ツール, 権限・監査ログ)
    ├── worker/             # 外向き認証接続のリモートCPU/GPU推論ワーカー
    ├── web/                # React + TypeScript レスポンシブWeb管理画面 (6画面)
    └── docker-compose.yml  # API/DB最小構成 + 任意プロファイル (mcp, worker)
```

## クイックスタート

### 1. 共通Pythonコア & テスト
```bash
cd shared/python
uv sync --extra dev
uv run pytest
```

### 2. PCアプリ (`desktop/`) — サーバー不要で単体起動
```bash
pnpm install
pnpm build:schema

# Rustバックエンドのテスト
cd desktop/src-tauri && cargo test

# フロントエンド開発起動 (ブラウザ単体でもUI確認可能)
pnpm dev:desktop

# Tauri デスクトップアプリとして起動
cd desktop && pnpm tauri dev
```

### 3. ホストサーバー (`server/`) — 任意導入
```bash
# バックエンドAPI & MCPテスト
cd server
uv sync --extra dev
uv run pytest

# APIサーバーローカル起動 (SQLiteフォールバックまたはPostgreSQL)
uv run uvicorn lectra_server.main:app --reload --port 8765

# Web管理画面起動
pnpm dev:server-web

# Docker Compose 起動 (PostgreSQL + pgvector + API + Web)
cd server && docker compose up --build
```

## 仕様書
- [SPEC-01-desktop.md](./docs/SPEC-01-desktop.md) — デスクトップアプリ仕様書
- [SPEC-02-server.md](./docs/SPEC-02-server.md) — 任意接続サーバー仕様書
