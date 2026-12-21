# DESIGN — CrispASR による ASR 統一（Cohere Transcribe 2）

- 作成日：2026-12-10
- 対象：`desktop/`（SPEC-01 §4 ASR）
- 決定事項（ユーザー承認済み）：
  1. ASR は Windows / macOS とも **CrispASR v0.8.61 + Cohere Transcribe 2 の GGUF** に統一する。
  2. CrispASR 実行ファイルは **初期設定（オンボーディング）時にダウンロード**する。アプリには同梱しない。
  3. **faster-whisper と ASR のスタブ/フォールバック（`allow_fallback`）は削除**する。失敗は失敗として明示する。
  4. 量子化は選択可能にする。UI では量子化名だけでなく **サイズ・メモリ・精度を数値で説明**する。
  5. Windows は **まず CUDA が使えるか判定し、使えれば CUDA 版を自動導入**。使えなければ Vulkan 版、それも不可なら CPU 版。
- 背景の計測：Windows（RTX 4070 Ti / i7-13700K）と Mac（M4 Pro）で MLX と比較し、CrispASR が全環境で同等以上、CPU では唯一実用（Win CPU Nano 22×、2B 6.8× / Mac CPU Nano 77×、2B 31×）。精度は全ランタイムで同一。

## 1. 全体構成

```
UI ─ invoke ─▶ commands.rs (transcribe_session ほか)
                 └▶ crispasr_engine.rs ──HTTP 127.0.0.1 / Bearer key──▶ crispasr --server（モデル常駐）
                       ▲ exe パス・スレッド数        ▲ GGUF パス
                 asr_runtime.rs（導入・検証）   model_manager.rs（GGUF カタログ・DL・検証）
Python worker ─ summarize / embed のみ（ASR は扱わない）
```

## 2. 実行ファイル（asr_runtime.rs）

### 2.1 配布物（GitHub Release v0.8.61、SHA-256 は GitHub の asset digest と一致を確認済み）

| variant | asset | bytes | sha256 |
|---|---|---|---|
| `windows-cuda13` | `crispasr-windows-x86_64-cuda13.zip` | 615309198 | `3de98a08ba70cc2f4ff89faba7c421eda56b12bd042307db2f2483b4cd316009` |
| `windows-vulkan` | `crispasr-windows-x86_64-vulkan.zip` | 38348609 | `528de6bcf1c98691a7c6900ab2599c194725b62613b77429ea534b43b70a8071` |
| `windows-cpu` | `crispasr-windows-x86_64-cpu.zip` | 10057571 | `35dcb2920a5b0f8f2f9c4f70245baa3ba02b3ad67658e6415273898bb9ae7dee` |
| `macos-arm64` (Metal) | `crispasr-macos-arm64.tar.gz` | 19436865 | `d01952d298a0e9f865b0bb73fb83996acc9e54119445e6582405fdc6068f3e5e` |

URL：`https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.61/<asset>`

- zip / tar.gz とも内部に `crispasr-<platform>/` ディレクトリがあり、その中に `crispasr(.exe)` と依存 DLL / dylib がある（CUDA 版は `cudart64_13.dll` 等を同梱）。
- 展開は OS 標準の `tar`（Windows 10+ の `C:\Windows\System32\tar.exe` は zip も展開可能。確認済み）。
- 導入先：`<data_dir>/runtimes/crispasr-0.8.61/<variant>/`。ダウンロード → SHA-256 検証 → 一時ディレクトリに展開 → 原子的にリネーム。manifest（variant・version・sha256・導入日時）を JSON で保存。
- 起動時に導入済みの版をローカルで確認し、旧版のみの場合は直近の版で選択した variant のまま Lectra 指定版を自動導入する。初回導入は手動。旧版のファイルは保持する。
- ダウンロードは model_manager の既存 HTTPS ダウンローダ（OS の curl）を再利用する。

### 2.2 variant 選択

- macOS（Apple Silicon）：`macos-arm64`。
- Windows：
  1. `nvidia-smi --query-gpu=name,driver_version,compute_cap --format=csv,noheader` が成功し、**ドライバ ≥ 580**（CUDA 13 の要件）かつ **compute capability ≥ 7.5**（ビルドの対象 arch が sm_75 以上）なら `windows-cuda13`。
  2. そうでなく `vulkan-1.dll` が System32 にあれば `windows-vulkan`。
  3. それ以外は `windows-cpu`。
- 判定結果と理由（例：「NVIDIA GeForce RTX 4070 Ti / driver 621.40 / sm_89 → CUDA」）を UI に返す。ユーザーは手動で variant を変更できる。
- 導入後に **自己テスト**（1 秒の試験音声または `--diagnostics`）を実行。失敗した場合は自動で別 variant に切り替えず、エラーと選択肢を UI に返す。
- Windows で子プロセスを起動する際は `CREATE_NO_WINDOW` を付ける。

### 2.3 スレッド数（CPU 実行時）

- **高性能コア数**を使う（Mac M4 Pro で `-t 14` は `-t 10` より遅かった）。
  - macOS：`sysctl -n hw.perflevel0.physicalcpu`
  - Windows：`GetLogicalProcessorInformationEx(RelationProcessorCore)` の `EfficiencyClass` が最大のコア数（ハイブリッドでない CPU は物理コア数）。
- GPU variant でも CrispASR に `-t` を渡す（前処理用）。

## 3. モデル（model_manager.rs のカタログ）

- 既存の Cohere エントリ（MLX 重み）と faster-whisper エントリを、以下の GGUF 単一ファイルに置き換える。`COHERE_COMPANIONS` / `WHISPER_COMPANIONS` は削除。
- model_id は既存の `cohere-transcribe-2.0` / `cohere-transcribe-2.0-nano` を維持（設定の互換性のため）。旧 MLX 形式で導入済みのディレクトリは manifest 不一致として「再ダウンロードが必要」を表示。
- リポジトリ：`cstr/cohere-transcribe-2.0-GGUF`、`cstr/cohere-transcribe-2.0-nano-GGUF`（Apache 2.0、gated なし）。

### 3.1 量子化（sha256 = HF LFS oid）

2B（`cstr/cohere-transcribe-2.0-GGUF`）

| id | file | bytes | sha256 | WER（全体） | fp32 と同一出力 | ピーク RSS（Metal 実測値） |
|---|---|---|---|---|---|---|
| `q8_0`（既定） | `cohere-transcribe-2-q8_0.gguf` | 2313732064 | `4f9e7fa9b5af1f4f993d6984f2218ffa38502a8578dc821f99aecefbea561820` | 4.98% | 99.0% | 2.5 GB |
| `q6_k` | `cohere-transcribe-2-q6_k.gguf` | 1799415776 | `ec82474c15aaa0b071b58fdb94fb989224fd4d44b1916dbcd0038b8d11a35fc9` | 4.99% | 96.6% | 2.0 GB |
| `q5_k` | `cohere-transcribe-2-q5_k.gguf` | 1517371360 | `f13ebce25f139a2cff7055b185a54238bc63f47f849ca41cedc5592a9761bb41` | 4.98% | 94.8% | 1.8 GB |
| `q4_k` | `cohere-transcribe-2-q4_k.gguf` | 1251917792 | `1d20179c4e6a1025b88be8b688e0fd3889064d81e78ba035c5dc9d1e1a722960` | 5.00% | 89.2% | 1.5 GB |

Nano（`cstr/cohere-transcribe-2.0-nano-GGUF`）

| id | file | bytes | sha256 | WER（全体） | fp32 と同一出力 | ピーク RSS（Metal 実測値） |
|---|---|---|---|---|---|---|
| `q8_0`（既定） | `cohere-transcribe-2-nano-q8_0.gguf` | 504498240 | `190d17c4cc5eb57cea55d4b8dae41ec1c033c6f7e8a7bd1efcd526d0cc4e9037` | 5.97% | 98.6% | 0.79 GB |
| `q5_k` | `cohere-transcribe-2-nano-q5_k.gguf` | 338856000 | `3382370e11f8bc6bf69e98873af20fc8fdb04f30bdc57521640f740405f5acbe` | 6.01% | 91.6% | 0.64 GB |
| `q4_k` | `cohere-transcribe-2-nano-q4_k.gguf` | 283641920 | `8371a9b6f043166d2775094de78bf070f949959abb5739be247c5300b8deb3b6` | —（CER 0.72%） | — | 約 0.5 GB |

- 出典：各リポジトリのモデルカード（配布者 cstr による計測。5,010 クリップの WER、M5 Pro Metal の RSS）。**第三者検証ではない**ことを UI の注記に残す。
- 2B の q8_0 / Nano の q8_0 の sha256 は手元のダウンロードで一致を確認済み。
- UI 表示の方針：量子化名は補助表示にとどめ、「ダウンロード 2.3 GB / 使用メモリ 約 2.5 GB / 精度：基準とほぼ同一（WER 4.98%）」のように数値で示す。
- 既定モデル：GPU variant（cuda13 / vulkan / metal）なら 2B q8_0、CPU variant なら Nano q8_0 を推奨表示。

## 4. 文字起こし（crispasr_engine.rs + commands.rs）

### 4.1 サーバー

- 起動：`crispasr --backend cohere_v2 -m <gguf> --server --host 127.0.0.1 --port <空きポート> -t <threads>`。
  - API キーは起動ごとに乱数生成し、**環境変数 `CRISPASR_API_KEYS`** で渡す（CLI 引数はプロセス一覧で見えるため使わない）。
  - 起動完了は `GET /health`（認証不要）→ `{"status":"ok","backend":"cohere_v2"}` で判定。
  - 遅延起動。モデル（量子化）変更時は再起動。アプリ終了時と異常時はプロセスを確実に終了。
- 認証失敗は HTTP 401（確認済み）。

### 4.2 リクエスト

`POST /v1/audio/transcriptions`（multipart/form-data、`Authorization: Bearer <key>`）

| field | 値 |
|---|---|
| `file` | WAV / MP3 / FLAC / OGG（ネイティブ対応。m4a/aac/opus は ffmpeg 必須なので非対応扱い） |
| `language` | `ja` / `en` / `auto`（**`auto` を明示的に送る**） |
| `response_format` | `verbose_json` |

レスポンス（確認済み）：

```json
{"task":"transcribe","language":"ja","duration":51.8,"text":"...",
 "segments":[{"id":0,"start":0.08,"end":51.02,"text":"...","words":[{"word":"本","start":0.08,"end":0.32}, ...], ...}]}
```

- 長い音声もサーバー内部で分割される（10 分の音声で全文を欠落なく認識、56×）。ただし **segments は 1 つにまとまる**（`split_on_punct` を指定しても変わらない）。
- 日本語の words はほぼ 1 文字単位。時刻は秒（float）。

### 4.3 セグメント化（Lectra 側で決定的に行う）

- words を順に連結し、次のいずれかで区切る：文末記号（`。！？!?`）の直後、語間の無音 ≥ 1.0 秒、セグメント長 ≥ 30 秒。
- 各セグメントの start/end は先頭語の start / 末尾語の end（ms 整数）。チャンクの `start_ms` を加算して録音全体の時刻にする。
- 原本（Verbatim）として保存し、words も保持する。テキストは words の連結であり、改変しない。

### 4.4 入力単位

- 録音セッション：30 秒チャンクごとに送る（逐次処理・進捗更新のため）。
- 取り込みファイル：ファイル全体を 1 リクエストで送る（サーバー内部で分割される）。リクエストのタイムアウトは音声長に比例させる（固定 120 秒は廃止）。
- ジョブの progress をチャンクごとに更新する。

### 4.5 記録（provenance）

- `runtime`：`crispasr-0.8.61/<variant>`、`model_id`：catalog の id、`model_revision`：`<quant>@<sha256 先頭 12 桁>`。

## 5. Python ワーカー

- ASR 関連（`ASR_ADAPTER_SPECS`、MLX / faster-whisper アダプター、スタブ、`transcribe` / `self_test` の ASR 部分、`faster-whisper` extra）を削除。
- summarize / embed / health は維持。

## 6. 担当とフェーズ

| フェーズ | 内容 | 担当 |
|---|---|---|
| 1 | asr_runtime.rs（variant 判定・DL・検証・展開・自己テスト・スレッド数）＋ Tauri コマンド | Claude Opus 5.5 |
| 2 | model_manager.rs のカタログを GGUF に置換（量子化の数値メタデータを `ModelStatus` 経由で UI に渡す） | Claude Opus 5.5 |
| 3 | crispasr_engine.rs と transcribe_session の置換、セグメント化、進捗、タイムアウト | ChatGPT 6.2 Sol |
| 4 | Python ワーカーから ASR を削除、Rust 側の worker 経由 ASR 呼び出しの削除 | ChatGPT 6.2 Sol |
| 5 | UI（オンボーディング・設定・モデル選択の数値表示）と i18n | Gemini 4 Neon |

各フェーズ完了時に `cargo test` / `pnpm typecheck` / worker の pytest を通し、日本語でコミットする。
