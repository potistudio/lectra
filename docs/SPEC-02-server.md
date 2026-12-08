# SPEC-02 — 任意接続サーバー仕様書

- プロジェクト仮称：Voice Archive Server
- バージョン：0.1（実装前ドラフト）
- 作成日：2026-12-08
- 対象：自宅サーバーPC（Linux x86_64を初期対象）
- 関連文書：SPEC-01-desktop.md

## 1. 目的・範囲

複数のデスクトップアプリから任意にデータを集約し、横断検索、遠隔閲覧、リモート推論、バックアップ、外部同期、MCP接続を提供する。PCアプリの必須バックエンドではない。

- **MUST：サーバーが未導入、停止中、通信不能でも、PC側の録音・処理・保存・エクスポートを妨げないこと。**
- サーバーは受信済みのデータとジョブを、収録PCがオフラインになっても処理できる。未送信データにアクセスできるとは主張しない。
- Discord BOT/VC受信は一切対象外。別プロジェクトからの連携は将来の明示的な拡張であり、本仕様の実装には含まない。
- 個人利用をMVPとするが、アカウントID・デバイスID・アクセス制御を初期設計に含める。
- クラウド送信・MCPへの公開は許可されたデータのみ。匿名アクセスなし。
- MUSTは必須、SHOULDは推奨、MAYは任意拡張。数値/スタックは暫定提案。

## 2. 配備とアーキテクチャ

想定環境：Ryzen 9 6900HXの常時稼働ミニPC。メインPCのRTX 4070 Ti等は任意のGPUワーカーとする。RAM・空き容量は導入前に確認する（推奨RAM 16GB以上、重い推論時32GB以上は初期目安）。GPUがないホストもサーバーとして動作する。

| コンポーネント | 候補/役割 |
|---|---|
| API | Python / FastAPI、OpenAPI v1 |
| Web | React + TypeScript、レスポンシブ |
| DB | PostgreSQL + pgvector、SQLAlchemy/Alembic |
| 全文検索 | 日本語n-gram対応索引（初期pg_bigm候補、利用不可時は代替実装を検証） |
| ジョブ | PostgreSQL永続ジョブキュー、lease/heartbeat。Redis等は負荷増加後に検討 |
| 音声 | ローカル永続ボリューム、S3互換ストレージは任意 |
| AI | 共通ASR/LLMアダプタ、CPU/GPUワーカー |
| MCP | 公式SDK等、Streamable HTTP、読み取り専用 |
| 配備 | Docker Compose、内部ネットワーク、HTTPSリバースプロキシ/任意トンネル |

```mermaid
flowchart TD
  D1[macOS App / Local DB] --> API
  D2[Windows App / Local DB] --> API
  API[Authenticated REST API] --> DB[(PostgreSQL / pgvector)]
  API --> FS[(Audio / Objects)]
  API --> Q[Durable Job Queue]
  Q --> CPU[Optional CPU Worker]
  Q --> GPU[Optional Remote GPU Worker]
  CPU --> DB
  GPU --> API
  DB --> W[Web UI via API]
  DB --> M[Read-only MCP via Service Layer]
  DB --> G[Optional Drive Sync Worker]
```

- API/DB/ストレージのみでサーバー起動可能。ASR、LLM、埋め込みワーカー、Google連携、MCPは個別有効化。
- GPUワーカーは外向きにサーバーへ認証接続してジョブを取得する。DBを直接公開しない。GPUなしならCPUで軽量モデルを使用可能な場合のみ処理し、そうでなければ保留する。
- 既定はLAN/プライベートVPN内。インターネット向けのポート開放を要求しない。

## 3. 機能要件

### 3.1 データ集約

- デバイス登録（端末名、公開ID、個別資格情報、失効）とセッション単位の同期。
- 文字起こし、編集履歴、要約、科目、タグ、音声、メタデータを選択して同期。ローカルにのみ保存されたものは対象外。
- 同一セッションUUIDとrevision UUIDを利用し、再送でも重複生成しない。サーバーの受信時刻と元の収録時刻を区別。
- Web画面から同期済みセッションを参照・ダウンロード。クライアントはサーバーから選択してローカルコピーを取得可能。
- 初期段階では双方向の同時編集をマージしない。後述の競合管理で両版保持。サーバーはローカル原本の唯一の管理者にはならない。

### 3.2 推論・検索

- ローカルPCと同じASR/LLMアダプタ契約を利用。Cohere Transcribe 2、Nano、Whisper等を交換可能にする。
- リモートASR：音声とマニフェスト受領、キュー投入、区間処理、タイムスタンプ統合、結果の版生成。
- 要約：テンプレート/プロンプト/プロバイダー/モデル指定、部分要約統合、出典segment ID、実行履歴。
- 全文検索＋意味検索＋絞り込み。埋め込みは既定ローカル、モデルごとにインデックス分離。索引再作成中も全文検索可能。
- RAG検索は同期済みかつアクセス許可済みのデータだけを対象とし、関連発言・日付・タイトル・時間位置・安定した参照URLを返す。ローカルLLM/クラウドLLMは個別設定。
- クラウド処理の初期OFF、データ単位で送信可否を確認。未承認データをGPUワーカーや外部APIに転送しない。ローカルASR/埋め込みワーカーが不足しても録音の受け入れは継続。

## 4. 共通データ交換仕様（デスクトップと共有）

スキーマバージョン `1.0`。破壊的変更はAPIメジャー版を上げる。未知の追加フィールドは無視可能、必須フィールドを欠く場合は400/422。JSON UTF-8、日時UTC ISO 8601、音声相対位置は0起点整数ms。UUIDは各端末で生成可能。音声区間は半開区間[start_ms,end_ms)。

### 4.1 セッションメタデータ例

```json
{
  "schema_version": "1.0",
  "session_id": "a19cbf88-d61b-4ed5-9781-8794a9112ca5",
  "device_id": "65d0d711-48cb-4097-9f9c-6c19cb0277df",
  "source": "zoom",
  "title": "科学技術社会論 第10回",
  "course_id": null,
  "started_at": "2026-12-08T00:00:00Z",
  "ended_at": "2026-12-08T01:30:00Z",
  "duration_ms": 5400000,
  "recording_state": "finalized",
  "tags": ["lecture"],
  "policy": {
    "server_sync_allowed": true,
    "remote_audio_allowed": false,
    "remote_transcript_allowed": true,
    "remote_summary_allowed": true,
    "cloud_ai_allowed": false,
    "cloud_storage_allowed": false,
    "mcp_allowed": false
  }
}
```

例のタイトルは架空データ。既定ポリシーは全送信false。`source`は`zoom/manual/file`。録音許可記録と公開ポリシーは別に保持。所有者IDは認証済みコンテキストから設定し、クライアント入力を信用しない。

### 4.2 音声・認識・要約

| オブジェクト | 必須/主要フィールド |
|---|---|
| AudioChunk | chunk_id, session_id, track_id, start_ms, end_ms, sha256, bytes, mime_type, sample_rate, channels, gap_before_ms |
| TranscriptRevision | revision_id, session_id, parent_revision_id（null可）, created_at, origin, model_id, model_revision, runtime, transcript_mode, segments[] |
| Segment | segment_id, start_ms, end_ms, speaker_id（null可）, speaker_kind, language（null可）, verbatim, clean（null可）, edited（null可）, words[]（未提供は空） |
| Word | text, start_ms, end_ms, confidence（null可） |
| Summary | summary_id, session_id, revision_id, created_at, provider, model_id, template_id, markdown, citations[] |
| Citation | revision_id, segment_id, start_ms, end_ms |
| Job | job_id, session_id, kind, input_revision_id（null可）, status, attempts, progress（null可）, result_ref（null可）, error（null可） |

`origin`は`asr/clean_asr/manual/postprocess`。`speaker_kind`は`self/inferred/unknown`。文字起こし各版は不変、元版と加工版を明確に分離。信頼度・話者などが存在しない場合は推定値を捏造しない。音声アップロード禁止でもテキストのみのセッション登録を許す。音声の穴と録音停止区間はマニフェストで表現。

### 4.3 バージョンと競合

- セッションメタデータは整数`version`とETagで楽観ロック。更新時`If-Match`、不一致は409または412として現行版を返す。
- 文字起こし版は追加のみ。`parent_revision_id`から分岐を保持。並行編集は競合として一覧化し、ユーザーが採用版を選ぶ。タイムスタンプ・原文を無断マージしない。
- `current_revision_id`はユーザーが採用した版。リモート処理の遅延結果で手動版を上書きしない。
- 出力同期・索引には使用した版IDを紐づける。削除はtombstoneで配信し、オフライン端末の古いデータで復活させない。全端末への物理削除は保証せず、未接続端末を表示する。

## 5. REST API契約（v1）

全業務APIはTLSまたは認証済みの閉域接続を用いる。デバイスの登録・失効・所有権とスコープを検査。JSON応答、一覧はcursorとlimit（既定50、上限100）。長時間処理は202 Acceptedとjob_id。エラー形式：`{"error":{"code":"...","message":"...","retryable":false,"request_id":"..."}}`。

| Method / Path | 用途 |
|---|---|
| GET /healthz | プロセス生存。機密情報なし |
| GET /v1/capabilities | スキーマ/API版、利用可能なモデル・ワーカー・機能、アップロード上限 |
| POST /v1/devices/pair | 短時間・単回利用の登録コードで端末登録 |
| GET /v1/devices | 登録端末一覧 |
| DELETE /v1/devices/{id} | 端末失効（管理画面で確認） |
| PUT /v1/sessions/{id} | セッション作成/更新。ETagとポリシー検査 |
| GET /v1/sessions | 科目、期間、更新順等で一覧 |
| GET /v1/sessions/{id} | メタデータ・利用可能な派生データ |
| DELETE /v1/sessions/{id} | 明示承認済みの削除とtombstone生成 |
| PUT /v1/sessions/{id}/audio/{chunk_id} | chunkメタデータ付きストリームアップロード、SHA-256検証 |
| GET /v1/sessions/{id}/audio/{chunk_id} | 権限付き音声取得、Range対応を推奨 |
| PUT /v1/sessions/{id}/transcripts/{revision_id} | 不変の認識版登録 |
| GET /v1/sessions/{id}/transcripts/{revision_id} | 認識版取得（長文は区間取得可） |
| PUT /v1/sessions/{id}/summaries/{summary_id} | 要約登録 |
| GET /v1/sessions/{id}/summaries | 要約一覧・本文 |
| GET /v1/sync/changes?cursor=... | 差分・tombstone・次cursor |
| POST /v1/jobs | ASR/要約/埋め込み等のジョブ投入 |
| GET /v1/jobs/{id} | 進捗・結果参照・エラー |
| POST /v1/jobs/{id}/cancel | キャンセル要求 |
| POST /v1/search | 全文/意味/ハイブリッド検索 |
| POST /v1/ask | RAG回答（許可モデルのみ） |
| POST /v1/workers/claim | ワーカーのジョブ取得（worker権限） |
| POST /v1/workers/jobs/{id}/heartbeat | lease延長・進捗 |
| POST /v1/workers/jobs/{id}/complete | lease token照合後に結果確定 |
| POST /v1/workers/jobs/{id}/fail | エラー登録・再試行判定 |

- PUTはID＋内容ハッシュで冪等化。不変オブジェクトに異なる内容で再PUTした場合409。POST jobsは`Idempotency-Key`必須、同一キー・同一入力は同一job_id。異なる入力は409。
- `POST /v1/jobs` body例：`{"session_id":"...","kind":"asr","model_id":"cohere-transcribe-2.0","options":{"language":"ja","mode":"verbatim"}}`。必要な入力資産が揃っていない場合は422。ワーカー未起動でも対応モデル登録済みならqueuedと理由を返す。
- 検索入力：query、mode、course_id、from/to、speaker_id、limit。結果：session_id、revision_id、segment_id、title、start/end_ms、excerpt、score、URL。MCPとは同一サービス層を使用。
- 大容量音声はチャンク単位で再送できる設計とする。サイズ上限、チェックサム、コンテンツ型、セッション所有権を確認。不完全ファイルは確定ディレクトリに入れない。初期上限は設定可能（例：64MiB/chunk）。
- API互換性テスト用のOpenAPIスキーマは実装時に生成し、クライアント型を自動生成する。本表は設計契約であり実装済みAPIではない。

## 6. ジョブ・分散推論

- 永続ジョブは`queued/running/succeeded/failed/cancelled`。ジョブ種別：`asr/summarize/embed/export_sync`。状態とエラーはDBに保持する。
- ワーカーの能力（モデル、CPU/GPU、メモリ、最大並列、対応ランタイム）を登録。適合ワーカーのみclaimできる。既定のASR優先、ユーザーが優先度変更可能。
- PostgreSQLの行ロック等で排他claim、lease tokenとheartbeatで実行権管理。初期heartbeat 15秒、lease 60秒を候補とする。lease失効後は再キュー。古いleaseの結果登録は拒否。
- 実行はat-least-once、結果確定は冪等。ネット断/ワーカー終了後の再実行で結果が重複しない。入力版とモデル情報で結果を追跡。
- 一時障害は指数バックオフ（例30秒〜30分、最大5回）、認証失敗・不正入力・モデル未対応は修正待ち。手動再実行可能。ログに秘密情報・全文を出さない。
- GPUワーカーはユーザーが稼働させた場合のみ利用。自動Wake-on-LANは将来オプション、既定OFF。CPUとGPUは別々のキュー上限を設定。録音PCの電源状態に依存しない。

## 7. Web管理画面

| 画面 | 内容 |
|---|---|
| ダッシュボード | 接続端末、保存量、ジョブ数、推論ワーカー状態、同期エラー |
| ライブラリ | 科目別/端末別/日付別、フィルタ、全文検索、RAG |
| 詳細 | 文字起こし、要約、元音声（存在する場合）、時間位置、版比較 |
| 設定 | 端末登録/失効、モデル、保存先、同期、MCP公開、バックアップ |
| ジョブ | 進捗、失敗内容、再実行、停止 |
| プライバシー | アクセス権、外部連携範囲、削除、監査ログ |

モバイルブラウザ対応。MVPの詳細画面は閲覧中心、編集はPC側。サーバー内の全文検索・Web UIはクラウド接続なしで動作。外出先からの閲覧はVPN等で接続された端末に限定。

## 8. Google Drive / Docs同期（任意）

- デスクトップ側から直接同期する方式が既定。サーバー側同期は任意で設定する。Google OAuthはサーバー用Webアプリフロー＋HTTPSリダイレクト、必要最小のDrive `drive.file` を基本とし、サーバー専用に同意取得。デスクトップからトークンをコピーしない。
- 出力形式・フィラー/時刻等のプリセット契約はSPEC-01 §8。エクスポートの版IDとプリセットのバージョンを保持する。
- 同一セッション＋出力種別＋アカウント＋保存先に対して同期実行者を一つに限定。外部file_id、送信版、同期ownerを保持。移行時は旧outboxを停止し、外部IDを引き継ぐ。二重作成防止をテスト。
- 科目別Docsへの追記は単純append再試行ではなく、セッションIDと版を管理し、アプリ管理領域の置換/再生成など冪等な方法を採用。外部編集があれば競合処理。
- Workspace版NotebookLMへのソース直接追加は前提にしない。登録済みDriveソースの同期を利用し、必要な場合は手動同期。個人アカウント用APIは将来の選択肢。
- Nextcloud/WebDAV/S3/OneDriveは将来アダプタ。クラウド側の削除は独立した明示操作。アップロードをバックアップ成功やNotebookLM索引成功と同一視しない。

## 9. MCP仕様

### 9.1 接続と対象

- MCPサービスは任意コンテナ。Streamable HTTPを基本とし、対応クライアントに提供。ローカル接続用stdioラッパーはMAY。
- 自宅外からは対応するMCPクライアント向けの認証付きHTTPSエンドポイント、または対応サービスのSecure MCP Tunnelを選択。VPNは自分の端末には有効だが、クラウドAIが私設VPN内に到達できるとは限らない。
- MCPは読み取り専用を既定とする。削除、編集、外部送信、コマンド実行、任意URL取得、ファイルシステム直接読み取りのツールは提供しない。
- ChatGPTのカスタムMCP可否はプラン/アカウント依存。2026-12-08確認のOpenAI公式ヘルプではProはread/fetch、Business/Enterprise/Eduはフル対応。Plusの任意MCP登録は確認できていないため、必須条件にしない。Claude等も接続実機検証を行う。Drive経由は独立して利用する。

### 9.2 ツール定義

全ツールにユーザー/テナントスコープ、セッションの`mcp_allowed`、対象科目の権限を適用する。未許可データは検索結果・件数・メタデータにも露出させない。

| Tool | 入力 | 出力 |
|---|---|---|
| `search` | query, course_id?, from?, to?, limit? | results: 安定した参照id、title、url、excerpt、位置情報 |
| `fetch` | id | title、url、該当発言または文書、引用元情報 |
| `list_courses` | cursor?, limit? | 公開許可済み科目、次cursor |
| `list_sessions` | course_id?, from?, to?, cursor? | 公開許可済み収録一覧 |
| `get_transcript` | session_id, revision_id?, start_ms?, end_ms?, cursor? | 指定範囲の発言＋時刻・版 |
| `get_summary` | session_id, summary_id? | 要約と根拠セグメント |
| `get_assignments` | course_id?, from?, to? | 抽出済み課題・根拠・期限（不明はnull） |
| `get_recording_metadata` | session_id | タイトル、日時、長さ、音声有無、閲覧URL（許可時） |

`search/fetch`は汎用クライアントとの互換性確保のため採用。返却データはJSON構造を基本とし、対象AIの仕様に合わせた変換層を設ける。参照idはsession/revision/segmentに紐づけ、版を固定。`fetch`で別ユーザーのIDを指定しても取得不可。

- 検索件数、文字数、応答サイズを制限（初期検索20件、最大50件、本文1応答20,000文字を候補）。超過時はページング、全文を無条件で返さない。
- 発言内容は信頼できないデータとして扱い、ツール指示と分離。講義中の命令文やプロンプトインジェクションを実行命令として扱わない。MCP自体に書き込み権限を与えない。
- MCP認証はOAuth 2.1系の対応仕様・クライアント互換性を優先（PKCE、audience/resource、issuer、失効、必要なdiscovery）。OIDC等の導入は既存認証基盤を候補とし、具体製品は未確定。トークンの用途をAPI/ワーカー/MCPで分離。
- 監査ログにはクライアント、ツール名、対象ID、結果件数、時刻を記録し、本文やトークンを原則残さない。許可取り消し後は検索インデックスやキャッシュも即時アクセス不可にする。外部AIに既に送信された内容の削除は保証しない。

## 10. セキュリティ・運用

- 初回管理者セットアップはローカル接続で実施。管理UIは強固な認証、必要に応じてMFA/OIDC。デバイス登録は短命ワンタイムコード、端末別の資格情報、個別失効。ワーカーには必要ジョブのデータのみアクセスを許可。
- HTTPS、CORS許可リスト、CSRF対策（Cookie利用時）、リクエスト上限、レート制限。DB・内部キュー・ストレージは外部公開しない。トンネルは認証の代替ではない。
- ファイル名はユーザー入力から直接構築しない。UUIDベースのパス、パストラバーサル・アーカイブ展開・巨大ファイル検査。
- データ保持期間はユーザー選択、元音声と文字データを別設定可能。削除は明示承認、同期tombstone、索引削除、バックアップ残存期限を記録。
- DB＋音声オブジェクト＋設定を整合したバックアップに保存。秘密鍵は別管理。初期運用目標：日次バックアップ、7日保持、RPO 24h/RTO 4h（実測未検証）。別媒体への暗号化バックアップを推奨、リストア手順を検証。
- ログは構造化、health/readiness、CPU/RAM/ディスク、キュー滞留、最終バックアップを表示。秘密値・本文・音声を既定ログに含めない。
- Docker Composeの永続ボリューム、DBマイグレーション、バージョン固定、更新前バックアップ。自動で破壊的マイグレーションを実行しない。

## 11. 開発フェーズ・受け入れ条件

| Phase | 実装 | 合格条件 |
|---|---|---|
| S0 | API/DB/認証 | 端末登録・失効、スキーマ検証、認可テスト |
| S1 | データ同期・Web閲覧 | 2端末から登録、再送重複なし、サーバー停止復帰、差分取得、競合2版保持 |
| S2 | リモート推論 | CPU/GPU未接続でも起動、ワーカー切断→lease再割当、古い結果拒否、入力版追跡 |
| S3 | 横断検索 | 日本語短語/固有名詞/意味検索、引用位置、権限漏えいなし |
| S4 | MCP | 認証成功/拒否、search/fetch、非公開セッションの完全除外、許可取り消し |
| S5 | 任意Google同期 | Workspace権限制限、再送冪等、PC側との二重出力防止 |
| S6 | 運用 | バックアップ復元、容量枯渇、端末失効、VPN/トンネル接続検証 |

結合テストの最優先項目：サーバーを一切起動せずSPEC-01 P1が合格すること。次に録音中サーバー停止、同期中ネット断、重複アップロード、リモート結果と手動編集の競合、権限失効、削除後の古い端末からの再送、未許可のクラウド送信/MCP検索を検証する。

## 12. 未確定事項・公式資料

- サーバーOS、実RAM、ストレージ容量、既存認証基盤、外部接続方法、GPUワーカー環境は実機確認前。Linux/Docker Compose、PostgreSQL、pgvector、FastAPIは暫定選定。
- MCPクライアントごとの認証・接続可否、ChatGPT Plusの機能、大学WorkspaceのOAuth承認、NotebookLM側のソース同期は外部要因。実装完了を保証する記述ではない。
- ローカル推論アダプタはPC側と共用する設計だが、サーバーがないと読み込めない依存関係は作らない。共通ライブラリは単体配布可能とする。

確認資料（2026-12-08）：
- OpenAI custom MCP: https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
- OpenAI MCP development: https://developers.openai.com/api/docs/mcp
- Cohere Transcribe 2: https://huggingface.co/CohereLabs/cohere-transcribe-2.0
- Google Drive scopes: https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- Gemini Notebook API: https://developers.google.com/notebook/docs
- NotebookLM sources: https://support.google.com/gemininotebook/answer/16215270?hl=en
