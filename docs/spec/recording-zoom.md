# 録音・音声・字幕・Zoom・時間割

Lectra デスクトップの音声収録、再生タイムライン、ファイル取り込み、録音中のリアルタイム字幕、Zoom 会議検知・自動録音・自動参加、および時間割連携の仕様。

対象コード：`desktop/src-tauri/src/{recorder.rs, audio_capture.rs, macos_bridge.m, session_audio.rs, audio_import.rs, opus_chunk.rs, playback_timeline.rs, live_recording.rs, permissions.rs, zoom_window.rs, zoom_auto.rs, zoom_join.rs, timetable.rs}`、`desktop/src/pages/HomePage.tsx`、`desktop/src/components/{RecordingMonitor.tsx, LiveWaveform.tsx, PlaybackWaveform.tsx, LiveTranscriptPanel.tsx}`、`desktop/src/hooks/useLiveTranscript.ts`

## 1. 音声収録とチャンク保存

### 収録ソース
- **マイク入力（`DefaultInput`）**: `cpal` 経由で OS の既定入力デバイスを開く（専用スレッド `lectra-audio-device`、起動タイムアウト 15 秒）。`F32` / `I16` / `I32` / `U16` を `f32` に変換して取り込む。
- **Zoom プロセス音声（`ProcessLoopback`）**: Zoom プロセスツリーの出力音声だけを取得し、他アプリ・システム音・自分のマイク音声を混入させない。
  - **macOS 14.2 以降**: Core Audio Process Tap（`macos_bridge.m`）。`us.zoom.*` または対象 PID の子孫（最大深さ 8、自プロセス除外）を対象にした非公開 `CATapDescription`（`CATapUnmuted`）とハードウェアサブデバイスを持たない非公開アグリゲートデバイスを作成し、ヘッドセットマイクの混入を防ぐ。`kAudioHardwarePropertyProcessObjectList` 監視で Zoom の子プロセス追加にも追従する。実時間に対して 400 ms 以上遅延した場合は無音で補完（1 ティック最大 2 秒）。macOS 14.2 未満では利用不可。
  - **Windows**: WASAPI Application Process Loopback（48 kHz ステレオ F32、共有イベント駆動、`autoconvert: true`）。実時間に対して 200 ms 以上遅延した場合は無音で補完。
  - **Linux**: `pactl list sink-inputs` で Zoom のストリームを特定し、`parec --monitor-stream` で取得（切断時は 500 ms ごとに再接続、200 ms 以上遅延で無音補完）。

### 収録パイプラインと原本保存
- コールバックから `mpsc::sync_channel`（容量 512）で非同期に渡し、専用スレッド `lectra-audio-pipeline` でモノラル化・16 kHz 線形補間リサンプリング・`i16` PCM 化を行う。
- **30 秒チャンク（480,000 サンプル）** ごとに Ogg Opus（48 kbps、20 ms フレーム、`OPUS_APPLICATION_AUDIO`）へエンコードして永続化する。Ogg の 48 kHz granule position と `pre_skip` 補正により、デコード時のサンプル数と時刻を正確に保つ。
- 過去の `.wav` チャンクも透過的に読み込める（後方互換）。
- 一時停止時は未保存バッファをフラッシュして保存したうえで、一時停止中に届いた音声を破棄し、再開時に停止時間を次チャンクの `gap_before_ms` に記録する。チャンク保存に失敗してもタイムライン時刻を進め、時刻の重複を防ぐ。

### OS 権限（`permissions.rs`）
- 対象：`microphone`、`audio_capture`、`screen_recording`、`accessibility`。
- **macOS**:
  - `microphone`: `AVCaptureDevice` で状態確認・要求（不明時は 300 ms の `cpal` プローブにフォールバック）。
  - `audio_capture`: システム音声収録のみ権限。公開の事前確認 API が存在しないため、非公開 `TCC.framework` の `TCCAccessPreflight("kTCCServiceAudioCapture")` を動的ロードして確認する（利用不可時は未確認扱い）。要求時は 250 ms の一時的な Process Tap を起動してシステムダイアログを出す。
  - `screen_recording`: `CGPreflightScreenCaptureAccess` / `CGRequestScreenCaptureAccess`（他アプリのウィンドウタイトル取得に必要、新規許可は再起動後に有効）。
  - `accessibility`: `AXIsProcessTrusted`（Zoom 入室前ダイアログの自動操作に必要）。
  - システム設定画面は許可リスト済みの `x-apple.systempreferences:` URL のみ開く。
- **Windows / Linux**: `audio_capture` / `screen_recording` / `accessibility` は常に許可扱い。`microphone` は要求時に 300 ms の `cpal` プローブを行う。

## 2. 録音ライフサイクル・再生・ファイル取り込み

### 状態遷移（`recorder.rs`）
- `Idle → Detecting | Recording`
- `Detecting → Recording | Idle`
- `Recording ↔ Paused`
- `Recording | Paused → Finalizing → Finalized → Idle`
- `Recording | Paused | Finalizing → Interrupted → Idle`
- `Idle` または `Finalized` への遷移でアクティブセッション・会議 ID・切断時刻をクリアする。クラッシュや中断時は `Interrupted` となり、永続化済みの 30 秒チャンクはディスクに残る。

### 録音 UI とライブ波形（`HomePage.tsx`, `RecordingMonitor.tsx`, `LiveWaveform.tsx`）
- タイトル・科目・収録ソース（Zoom / マイク。Zoom 音声取得に対応していれば既定は Zoom）を選択し、録音中・一時停止中は入力をロックする。
- 録音中のセッションカードは開けない（`is-recording-disabled`）。
- バックエンドは 80 ms ごとの RMS（`-60..0 dBFS` を `0..1` に正規化）を最大 128 本（約 10.2 秒）リングバッファに保持し、UI は録音中のみ 80 ms 間隔でポーリングして描画する。

### 再生タイムラインと波形（`session_audio.rs`, `playback_timeline.rs`, `PlaybackWaveform.tsx`）
- **録音セッション**: 複数のチャンクまたは単一 `.opus` チャンクは、全尺 WAV をディスクに展開せず、仮想 WAV タイムライン（`lectra-audio` URI スキームによるバイトレンジ配信、オープンレンジ上限 4 MiB）でオンデマンド再生する。
  - チャンク間の 20 ms 超のギャップは無音で補完（上限 6 時間）、複数トラック（Zoom + マイク等）は `i16` クランプで加算合成する。
  - 破損・欠落チャンクがある場合は該当区間を無音で代替し、`damaged_chunks` に記録してキャッシュをスキップする（全チャンク読込不可時のみエラー）。
  - デコード済みチャンクは全体で最大 8 チャンク（約 8 MB）を FIFO キャッシュする。セッションごとのレイアウトと波形ピーク（4,096 点）は `<fingerprint>.json` にキャッシュする。
- **取り込みファイル**: 単一 `.m4a` / `.mov` は再生前に macOS では `afconvert`、Windows / Linux では `ffmpeg` で 16 kHz モノラル WAV に変換してキャッシュする（上限 768 MiB）。変換に失敗したその他の形式は原本をそのまま配信する。
- **波形 UI**: バックエンドの 4,096 点ピーク（または圧縮音声フォールバック時はブラウザ側 `OfflineAudioContext` で最大 32,768 点）を表示。1x / 4x / 16x / 64x のズーム（表示尺に応じて利用可能倍率を制限）、ミニマップ、キーボードシーク（矢印 ±5 秒、Shift+矢印 ±15 秒、Home/End）に対応。

### ファイル取り込み（`audio_import.rs`）
- 対応拡張子：`wav`, `wave`, `flac`, `mp3`, `ogg`, `m4a`, `mp4`（内部的に `M4a` 扱い）, `mov`, `aac`。
- 検証：拡張子許可リスト → 通常ファイル・サイズ範囲（64 B 〜 4 GiB） → 先頭 64 KiB のマジックバイト照合 → ヘッダ解析（`m4a` / `mov` は音声トラックが無い動画のみのファイルを `NoAudioTrack` で拒否、`ogg` は Ogg Vorbis パケットを要求）。
- 原本ファイルを一切改変せずコピーし、SHA-256 で整合性検証してから `Finalized` セッションを作成する。失敗時は途中のセッションを物理削除する。
- UI ではファイル選択ダイアログとウィンドウへのドラッグ＆ドロップ（複数ファイル時は最初のエラーで中断）に対応する。

## 3. 録音中のリアルタイム字幕・ライブ Q&A

### 音声バッファとモデル切替（`audio_capture.rs`, `live_recording.rs`）
- 16 kHz モノラル音声を 32 秒のリングバッファに蓄積し、UI が 250 ms 間隔（エラー時は 4 秒へバックオフ）で `poll_live_transcript` を呼ぶ。重複実行は `try_lock` でスキップする。`settings.live_transcription_enabled` が無効なら動作しない。
- **Moonshine モデル**: ストリーミング方式。0.35 秒以上溜まるごとに未読サンプルを逐次投入し、確定行はそのままコミット、未確定行は安定化処理にかける。
- **CrispASR モデル**: ウィンドウ方式（最大 8 秒）。0.6 秒以上かつ前回から 0.35 秒増えるごとに暫定推論を実行し、無音（末尾 0.45 秒の RMS < 200）または 8 秒到達・一時停止で確定する。50 ms サブフレームの最大 RMS が 200 未満の無音区間は推論をスキップし、文字起こしジョブ実行中は `busy` ステータスを返す。

### 字幕安定化と表示（`live_recording.rs`, `LiveTranscriptPanel.tsx`）
- **LocalAgreement-2**: 連続する 2 回の推論結果の共通接頭辞を確定文字列に昇格する（ASCII は単語境界まで戻し、日本語等の CJK は文字単位で確定）。一度確定した文字列は、別の結果が 2 回連続で一致した場合のみ書き換える。録音中の全セグメント（各 1,000 文字）をメモリに保持し、画面にも全部表示する。確定したセグメントは変わらないため、ポーリングでは画面がまだ持っていない分だけを送る。表示は新しい文字に追従し、利用者が上へスクロールすると止まり、下端へ戻ると再開する。
- **フロー表示**: 前回テキストとの差分を LCS で整列し、新規文字をポーリング間隔に合わせて滑らかに流し込み、削除された文字は 300 ms かけてフェードアウトする。
- **ライブ Q&A（`ask_live_recording`, `live_ask.rs`）**: 録音開始からの内容を質問できる（1〜1,000 文字）。質問した時点の字幕を対象にし、直前のやり取り（最大 8 件・6,000 文字）を引き継ぐ。やり取りはメモリにだけ持ち、録音が終われば消える。画面には調べている内容、使用トークン数、根拠の時刻、停止ボタンを出す。停止は、ほかの処理の順番待ち中や内蔵 AI の生成中でもすぐに効く（内蔵 AI は接続を閉じて生成をやめさせる）。録音が終わった質問は中止し、字幕を送らない。
  - **クラウド**: 直近の字幕（約 3,000 文字）を渡し、それより前は AI がツール `search_live`（語で検索）と `read_live`（時刻を指定して読む）で調べる。普段の質問の送信量を小さく保つため。ツールは 1 問 3 回まで、読むのは合計 60,000 文字まで（90 分の講義を通して読める量）。
  - 過去の回答は会話の履歴ではなく質問内の参考引用として渡し、質問を末尾に置く。会話の履歴として渡すと、小型モデルが字幕を読み直さず前の回答だけで「流れ」をまとめ、「それ」の指す先も取り違えた。
  - **内蔵 llama.cpp と、ツール非対応のクラウドモデル**: 直近の字幕（約 5,000 文字）と、質問の語に一致する古い発言（約 3,000 文字）を渡して 1 回で答える。流れ全体を聞く質問には弱い。クラウドでは「検索結果だけで回答」と表示する。内蔵モデルは `max_tokens: 1024`, `temperature: 0.2`, 思考オフ, タイムアウト 180 秒。
  - ツールを使う質問は API を複数回呼ぶ。1 分あたりの回数制限がある接続先では、設定のレート制限を指定しないと HTTP 429 になる。
  - **採らなかった方式**: 全文を毎回送る（トークン消費が大きい）、古い部分を要約して持つ（細部が落ち、作る待ち時間がある）。

## 4. Zoom 連携

### 会議ウィンドウ検知（`zoom_window.rs`, `macos_bridge.m`）
- ポーリングは読み取り専用かつ受動的に行う（AppleScript 等の権限ダイアログを出さない）。
  - **macOS**: `CGWindowListCopyWindowInfo`（通常レイヤーのみ）。固有の会議タイトルは会議用ヘルパープロセス `us.zoom.CptHost` が稼働している間のみ会議中とみなす。
  - **Windows**: `CreateToolhelp32Snapshot` で `zoom.exe` のルート PID を特定し、`EnumWindows` で `ZPContentViewWndClass` / `ConfMultiTabContentWndClass` の可視ウィンドウを検知する。Zoom は会議中でも会議ウィンドウを隠す（最小化して小さい映像窓にした時や画面共有中）ため、非表示の会議ウィンドウも、タイトルが会議名（`Zoom ミーティング` など）なら会議中とみなす。退出後に Zoom が非表示で先読みしておく同じクラスのウィンドウは、タイトルが `Zoom Workplace` なので除外される。可視ウィンドウだけを見る方式は、最小化しただけで自動録音が止まるため採らない。
  - **Linux**: `/proc` + `wmctrl -lpx`（Wayland 等で `wmctrl` 不可時はタイトル取得不可として扱う）。
- ロビー・設定・チャット・待機室・ビデオプレビュー等の非会議ウィンドウは除外する。**入室前（プレビュー・待機室）ウィンドウが 1 つでも存在する場合は `in_meeting` を `false` にし、誤開始を防ぐ。** 自動録音の開始には画面に出ている会議ウィンドウが必要で、隠れたウィンドウだけでは始めない。開始済みの録音は、会議ウィンドウが（隠れていても、入室前ウィンドウと同時でも）残っている限り続ける。会議中に参加ダイアログを開いただけで録音が終わらないようにするためである。ブレイクアウトルームの移動中は会議ウィンドウがなくなり得るので、移動中の画面（Windows の `zWaitingBOAnimationWnd` / `zNewBOAnimationWnd`）が出ている間も録音を続ける（開始はしない）。
- 会議タイトルは登録済み科目と正規化部分一致（`name` > `code` > `tags`、同順位は最長一致）で自動紐付けする。汎用タイトル（`Zoom Meeting` 等）や 2 文字未満のキーは一致対象外。

### 自動録音（`zoom_auto.rs`）
- バックグラウンドループが 3 秒ごとに検知状態を更新し、変化があれば `zoom-detection-updated` イベントを発行する（自動録音 OFF でも UI 表示用に動作）。
- `zoom_auto_start`（初期 OFF）が ON で、会議中・`Idle`・抑止フラグ OFF のとき Zoom 音声で録音を開始する。タイトル優先順位は「現在時刻に該当する時間割の授業（15 分前から）」>「Zoom ウィンドウの固有タイトル（自動入力 ON 時）」>「日時付き汎用タイトル」。
- `zoom_auto_stop` が ON のとき、会議が消えると猶予時間（既定 30 秒、`reconnect_grace_ms`）の間は自動一時停止して再接続を待つ（ユーザーが手動一時停止していた場合は維持）。猶予内に復帰すれば自動再開し、超過すれば録音を終了して後処理（文字起こし・要約）を起動する。
- **授業後も開いたままの会議**: ホストが会議を閉じないと、会議は授業の後も（同じ URL を使う次の授業まで）残る。`zoom_auto_stop` が ON のとき、録音開始時の時間割の授業（開始 15 分前から）が終了時刻を過ぎ、Zoom 音声が 5 分間無音（-50 dBFS 以下）なら録音を終了して後処理を起動する。音がある限り切らないので延長授業は残る。以後は同じ会議にいる間、Zoom 音声を保存せずに聞き、別の授業の時間帯（開始 15 分前から）に音が出たらその授業の録音を始める。会議を抜けると待機は解ける。時間割にない時間に始まり、授業の時間帯に一度も重ならない録音には適用しない。
  - **採らなかった方式**: ホストの退出を検知する（参加者一覧を開いていないと読み取れず、ホストを引き継いで抜ける場合もある）、授業の終了時刻だけで切る（延長授業が欠ける）。
- **ユーザー操作の尊重**: 手動開始した録音には干渉しない。自動録音中にユーザーが手動で停止・差し替えした場合や、音声取得失敗時は、その会議が終わるまで `suppressed` を立てて再開始ループを防ぐ。

### 自動参加と入室前ダイアログ操作（`zoom_join.rs`）
- `https://*.zoom.us/j/<9〜13桁>`（または `.zoom.com`）を `zoommtg://zoom.us/join?...` に変換して OS ハンドラで開き、失敗時は HTTPS URL にフォールバックする。
- `auto_confirm` 有効時（既定：`auto_confirm = true`, `mic_muted = true`, `video_off = true`）、最大 45 秒のウォッチャー（同時実行は 1 つのみ）がプレビュー画面のマイク・カメラ状態を設定に合わせて切り替え、「参加」および「コンピューターオーディオに参加」を自動押下する。
  - **Windows**: `zoom.exe` の可視ウィンドウに限定した COM MSAA（`IAccessible`）操作。カーソルを動かさずに実行し、入室 2 秒後にマイク状態を一度再確認する。
  - **macOS**: アクセシビリティ権限が既に許可済みの場合のみ `/usr/bin/osascript` で `zoom.us` を操作する（権限ダイアログは出さない）。
  - **Linux**: 未実装（URL を開くのみ）。

## 5. 時間割連携（コマあわせ JSON）

### 取り込みとプライバシー保護（`timetable.rs`）
- 「コマあわせ」のエクスポート JSON（複数時間割形式または単一時間割オブジェクト）を取り込み、`app_settings` の `"timetable"` キーに保存する。
- パース時にスケジュール以外の個人情報（アカウント情報、`onlinePassword`、メモ、フレンド、グループ）は破棄する。
- `onlineUrl` は `http://` / `https://` / `zoommtg://` のみ許可（最大 2,048 文字、空白・制御文字・`@` ユーザー情報禁止、`looks_like_secret` に該当する場合は拒否）。
- 休講日（`notes[kind=="cancel"]`）や振替（`moves`）、隔週（`odd` / `even`）を考慮して学期内の各回の授業日程・回数（`{科目名} #{回数}`）を算出する。

### 自動タイトル・自動参加・自動録音（`timetable.rs`, `zoom_auto.rs`, `HomePage.tsx`）
- **自動タイトル**: 開始 15 分前から授業終了まで該当授業を検出し、録音待機中かつタイトル欄が空なら自動でタイトルと一致科目をセットする（Zoom ウィンドウタイトルより優先）。
- **時間割自動参加（`timetable_auto_join`、初期 OFF）**: 開始 `0〜30` 分前（設定値）に、オンライン URL があり除外科目でなく未入室かつ当該回（`YYYY-MM-DD:period:title`）が未試行であれば自動参加を実行する。
- **時間割自動録音（`timetable_auto_start`、初期 OFF）**: 授業開始時刻（リード 0 分）で録音を開始し、終了時刻で停止・後処理を起動する。オンライン授業は Zoom 音声を試み、`zoom_capture_source` が Zoom の PID を取得できない場合のみ現在はマイク入力にフォールバックする（ただしこのフォールバックは意図された仕様ではない）。PID 取得後に音声取得の起動が失敗した場合はマイクへ切り替えずエラーとなり、その回の終了まで再開始を抑止する。対面授業はマイク入力を使用する。手動停止時もその回の終了まで再開始を抑止する。
