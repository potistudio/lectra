# Lectra

![Lectra — 講義の録音から文字起こし、要約まで。Windows・macOS 対応](docs/cover.png)

Lectra は講義を録音し、文字起こしと要約を作る Windows・macOS 向けのデスクトップアプリです。Zoom の講義の録音と、既存の音声ファイルの取り込みに対応しています。

録音・文字起こし・要約・検索はすべて PC 上で動きます。アカウントやサーバーは不要です。

## インストール

[Releases](https://github.com/tomakura/lectra/releases/latest) から OS に合うファイルをダウンロードします。

| 対応環境 | ファイル |
| --- | --- |
| Windows 11（x64） | `-setup.exe` または `.msi` |
| macOS 14.2 以降（Apple Silicon） | `.dmg` |

初回起動時のセットアップで、録音権限の確認、実行環境と文字起こしモデルのダウンロード、要約方法の選択を行います。ダウンロードにはインターネット接続が必要です。

アップデートは **設定 → アプリ情報** から確認できます。自動確認の間隔も同じ画面で変更できます。

## 録音

Zoom の会議中はホームに会議名が表示され、**「この会議を録音」** で録音を始められます。録音済みのファイルは **「音声ファイルを取り込む」** から追加します。

![Zoom 会議の検出通知、録音ソース、最近のセッションが並ぶホーム画面](docs/desktop-home.png)

> README の画面例はブラウザデモで撮影しています。サンプル講義には音声がないため、再生欄は「音声がありません」と表示されます。

### 自動録音と時間割連携

- **自動録音**: Zoom の会議を検出すると録音を開始します（初期設定はオフ）。会議終了時に自動で止めるかは別に設定できます。
- **時間割連携**: 「コマあわせ」の時間割 JSON を読み込むと、曜日と時刻から科目名と回数（例: `統計学 #3`）を判定し、録音タイトルに使います。授業開始の 15 分前からホームに授業名が表示され、オンライン授業の URL が登録されていれば **「オンライン授業に参加」** から Zoom を起動して参加できます。科目ごとに、開始前の自動参加（マイク・ビデオのオン/オフ指定付き）も設定できます。

### 文字起こしモデル

**設定 → AI・モデル → 文字起こし** で、録音中と録音後に使うモデルを別々に選べます。

| 設定項目 | 用途 | モデル |
| --- | --- | --- |
| 録音中のリアルタイム表示 | 講義中に発言を読む | Moonshine（日本語 Tiny / Small）、Cohere Transcribe 2.0 / Nano |
| モデル | 録音後・取り込み後の文字起こし | Cohere Transcribe 2.0 / Nano |

リアルタイム表示は速度を優先した暫定の結果です。録音を止めると録音後用のモデルで改めて文字起こしし、要約の実行先が PC（内蔵 AI・簡易要約）なら要約も続けて作ります。

## 検索と再生

ホームの「発言を検索」または **Ctrl+K**（macOS は **⌘K**）で、すべての講義の文字起こしを検索できます。講義画面の「文字起こし内を検索」では、その回だけに絞り込めます。

![「締切」で検索すると、00:35 の発言にレポートの提出日時が見つかる](docs/desktop-transcript.png)

発言の時刻をクリックすると、その位置から音声を再生します。波形のクリックで再生位置を移動でき、再生速度も変えられます。「再生位置に追従」をオンにすると再生中の発言に合わせてスクロールし、「連続読み」では発言をつなげた文章として読めます。

誤変換は画面上で修正できます。修正は別の版として保存され、元の音声と最初の文字起こしは残ります。

## 要約と AI チャット

「要約」タブでテンプレートを選び、**「要約を生成」** を押します。テンプレートは「講義要約」「重要語句」「課題・試験情報」「復習問題」と、指示を自分で書く「カスタム」です。

要約の下の「根拠の発言」を開くと、要約の元になった発言の時刻に移動できます。下の例では、レポートの締切が 00:35 の発言から抜き出されています。

![講義要約にレポートの締切が表示され、根拠の発言から 00:12 と 00:35 を選べる画面](docs/desktop-summary.png)

要約の実行先は次の 3 つから選びます。

| 実行先 | 処理場所 | 内容 |
| --- | --- | --- |
| 内蔵 AI | PC | llama.cpp でローカルモデルを動かし、文章で要約 |
| 簡易要約 | PC | 重要な発言を抜き出すだけ（モデル不要） |
| クラウド API | 外部 | OpenAI・Anthropic・Google Gemini・OpenRouter・Cerebras。外部送信を許可したセッションのみ |

**AI チャット**では、科目を指定して複数回分の講義にまたがって質問できます（例:「期末試験の範囲は？」）。回答には出典の発言が付き、会話はセッションごとに保存されます。

## 書き出し

講義画面の「エクスポート」でプリセットを選びます。

| プリセット | 形式 | 内容 |
| --- | --- | --- |
| NotebookLM / Gemini Notebook | Markdown | 発言の開始時刻、文字起こし、要約、課題 |
| 講義要約ノート | Markdown | 要約と課題（文字起こし本文なし） |
| 字幕用（SRT） | SRT | 開始・終了時刻付きの発言 |
| 研究用（原本） | JSON | 未編集の文字起こしとメタデータ |

ほかに TXT、WebVTT、CSV も選べます。話者名・時刻の有無と、「えーと」などのフィラーを除くかを指定し、**「プレビューを表示」** で確認してから **「書き出す」** を押します。

## データの保存先と外部送信

録音と文字起こしは PC 内に保存されます。削除したセッションはゴミ箱から戻せます。録音ファイルの保持期間も設定できます。

サーバー同期、クラウド AI、Google Drive 同期、MCP での公開は、どれも初期設定ではオフです。これらをオンにしない限り、録音や文字起こしが外部に送信されることはありません。

## 開発

Node.js、pnpm、Rust、uv と、OS ごとの [Tauri の開発環境](https://v2.tauri.app/start/prerequisites/) が必要です。コマンドはリポジトリのルートで実行します。

```sh
pnpm install
pnpm build:schema
pnpm --dir desktop tauri dev
```

UI だけを確認する場合は、最後のコマンドの代わりに `pnpm dev:desktop` を実行し、[ブラウザデモ](http://localhost:1420) を開きます。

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
<summary>同期サーバー（任意）</summary>

PostgreSQL と API を Docker Compose で起動します。

```sh
docker compose -f server/docker-compose.yml up --build
```

API だけをローカルで起動する場合:

```sh
uv run --directory server uvicorn lectra_server.main:app --reload --port 8765
```

Web 管理画面は別のターミナルで `pnpm dev:server-web` を実行します。

</details>

仕様書: [デスクトップアプリ](docs/SPEC-01-desktop.md) / [同期サーバー](docs/SPEC-02-server.md)

## ライセンス

[MIT ライセンス](LICENSE)。フォントと依存ライブラリのライセンスは [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
