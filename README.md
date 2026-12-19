# Lectra

Lectra は、Zoom の講義を録音し、文字起こしから聞きたい箇所を探せる Windows・macOS 向けのアプリです。たとえば課題の締切を確認したいときは、「締切」で検索して、該当する発言の時刻から音声を聞き返せます。

録音、文字起こし、要約、検索は PC 上でできます。アカウント登録やサーバーの用意は不要です。

## インストール

[最新版をダウンロード](https://github.com/tomakura/lectra/releases/latest)して、使っている PC に合うファイルを開きます。

| 対応環境 | 選ぶファイル |
| --- | --- |
| Windows 11（x64） | 名前が `-setup.exe` で終わるファイル |
| macOS 14.2 以降（Apple Silicon） | 名前が `.dmg` で終わるファイル |

初回起動時に、録音の権限と保存先を確認し、文字起こしに使うモデルを選びます。実行環境やモデルのダウンロードにはインターネット接続が必要です。

## 講義を録音する

Zoom の会議がホームに表示されたら、会議名を確認して **「この会議を録音」** を押します。すでに録音したファイルがある場合は、**「音声ファイルを取り込む」** から始められます。

![開発中のホーム画面。検出したZoom会議の録音と音声ファイルの取り込み](docs/home.png)

録音する前に、講義や会議のルールを確認し、必要な許可を得てください。自動録音は初期設定でオフです。

## 文字起こしから聞き返す

ライブラリから録音を開き、**「文字起こし内を検索」** にキーワードを入力します。発言の横にある時刻を押すと、再生位置がその発言の先頭に移ります。

![開発中の文字起こし画面。発言ごとの時刻、検索欄、要約タブ](docs/transcript.png)

画像は開発中のブラウザデモです。サンプルには録音データがないため「音声がありません」と表示されています。

誤変換を直したり、フィラーを取り除いたりしても、元の音声と最初の文字起こしは残ります。要点は「要約」タブで確認でき、画面右上の「エクスポート」から書き出せます。

## データの保存と外部連携

録音と文字起こしは PC に保存されます。サーバー同期、クラウド AI、Google Drive との同期、MCP 経由の公開は、初期設定ですべてオフです。

## 開発

Node.js、pnpm、Rust、uv と、OS に合った [Tauri の開発環境](https://v2.tauri.app/start/prerequisites/) を用意します。以下のコマンドはリポジトリのルートで実行します。

```sh
pnpm install
pnpm build:schema
pnpm --dir desktop tauri dev
```

画面だけを確認する場合は、最後のコマンドを `pnpm dev:desktop` に替えて [ブラウザデモ](http://localhost:1420) を開きます。

<details>
<summary>テストと型チェック</summary>

```sh
pnpm typecheck
cargo test --manifest-path desktop/src-tauri/Cargo.toml
uv run --directory shared/python --extra dev pytest
uv run --directory desktop/worker --extra dev pytest
uv run --directory server --extra dev pytest
```

</details>

<details>
<summary>同期サーバーを起動する（任意）</summary>

PostgreSQL と API をまとめて起動する場合は Docker Compose を使います。

```sh
docker compose -f server/docker-compose.yml up --build
```

API だけをローカルで起動する場合は次のコマンドを使います。

```sh
uv run --directory server uvicorn lectra_server.main:app --reload --port 8765
```

Web 管理画面は別のターミナルで `pnpm dev:server-web` を実行します。

</details>

仕様書は[デスクトップアプリ](docs/SPEC-01-desktop.md)と[同期サーバー](docs/SPEC-02-server.md)に分かれています。

## ライセンス

Lectra は [MIT ライセンス](LICENSE) で公開しています。フォントや依存ライブラリについては[第三者のライセンスと著作権表示](THIRD_PARTY_NOTICES.md)をご覧ください。
