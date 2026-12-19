# Lectra

![Lectra — 講義の録音から文字起こし、要約まで。Windows・macOS 対応](docs/cover.png)

講義を録音して、文字起こし・要約・検索まで PC 上で完結するデスクトップアプリです。アカウント不要。

## インストール

[Releases](https://github.com/tomakura/lectra/releases/latest) からダウンロードします。

| OS | ファイル |
| --- | --- |
| Windows 11（x64） | `-setup.exe` / `.msi` |
| macOS 14.2 以降（Apple Silicon） | `.dmg` |

## できること

### 録音

Zoom の会議を検出すると、ホームから録音を始められます。音声ファイルの取り込みにも対応しています。

![ホーム画面](docs/desktop-home.png)

- **自動録音**: Zoom の会議を検出したら自動で録音
- **時間割連携**: 「コマあわせ」の JSON を読み込むと、録音タイトルが `統計学 #3` のように自動で付きます。授業の 15 分前にホームへ通知が出て、そこから Zoom に参加できます。自動参加も設定可能です。

### 検索と再生

全講義の文字起こしを横断検索できます（**Ctrl+K** / **⌘K**）。発言の時刻を押すと、その位置から再生します。

![文字起こし画面](docs/desktop-transcript.png)

### 要約と AI チャット

講義要約・重要語句・課題・試験情報・復習問題などを生成します。要約の各項目から元の発言に戻れます。

![要約画面](docs/desktop-summary.png)

要約は PC 上の内蔵 AI（llama.cpp）で動きます。OpenAI・Anthropic・Gemini・OpenRouter・Cerebras の API も使えます。

AI チャットでは、科目内の複数の講義をまたいで質問できます。

### 書き出し

Markdown（NotebookLM 向け・要約ノート）、SRT、WebVTT、TXT、CSV、JSON に対応しています。

## プライバシー

録音と文字起こしは PC 内に保存されます。クラウド AI やサーバー同期は、自分でオンにしない限り使われません。

## 開発

Node.js、pnpm、Rust、uv、[Tauri の開発環境](https://v2.tauri.app/start/prerequisites/) が必要です。

```sh
pnpm install
pnpm build:schema
pnpm --dir desktop tauri dev   # UI だけなら pnpm dev:desktop
```

<details>
<summary>テスト</summary>

```sh
pnpm typecheck
cargo test --manifest-path desktop/src-tauri/Cargo.toml
uv run --directory shared/python --extra dev pytest
uv run --directory desktop/worker --extra dev pytest
uv run --directory server --extra dev pytest
```

</details>

<details>
<summary>同期サーバー（任意）</summary>

```sh
docker compose -f server/docker-compose.yml up --build
```

</details>

仕様書: [デスクトップ](docs/SPEC-01-desktop.md) / [サーバー](docs/SPEC-02-server.md)

## ライセンス

[MIT](LICENSE)（[第三者ライセンス](THIRD_PARTY_NOTICES.md)）
