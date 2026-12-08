import React, { useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Mic,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  AlertTriangle,
} from "lucide-react";
import {
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  SelfTestResult,
} from "../api/client";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { Locale } from "../i18n";

interface OnboardingPageProps {
  locale: Locale;
  theme: "light" | "dark";
  precheck: EnvironmentPrecheck;
  models: ModelItem[];
  settings: LocalSettingsState;
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
  onChangeLocale: (locale: Locale) => void;
  onChangeTheme: (theme: "light" | "dark") => void;
  onRefreshPrecheck: () => void;
  onDownloadModel: (modelId: string, sourceUrl?: string, expectedSha256?: string) => void;
  onDownloadPreset: (modelIds: string[]) => void;
  onCancelDownload: (modelId: string) => void;
  onVerifyModel: (modelId: string) => void;
  onDeleteModel: (modelId: string) => void;
  onSelfTestModel: (modelId: string) => void;
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onComplete: () => void;
  onCloseReopen?: () => void;
}

export const OnboardingPage: React.FC<OnboardingPageProps> = ({
  locale,
  theme,
  precheck,
  models,
  settings,
  selfTestByModel,
  testingModelId,
  onChangeLocale,
  onChangeTheme,
  onRefreshPrecheck,
  onDownloadModel,
  onDownloadPreset,
  onCancelDownload,
  onVerifyModel,
  onDeleteModel,
  onSelfTestModel,
  onUpdateSettings,
  onComplete,
  onCloseReopen,
}) => {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const isJa = locale === "ja";

  const installedCount = models.filter((m) => m.state === "installed").length;

  const steps = [
    { id: 1 as const, label: isJa ? "1. 原則・表示" : "1. Principles" },
    { id: 2 as const, label: isJa ? "2. 環境チェック" : "2. System Check" },
    { id: 3 as const, label: isJa ? "3. モデル取得" : "3. Download Models" },
    { id: 4 as const, label: isJa ? "4. 動作テスト・完了" : "4. Verify & Finish" },
  ];

  return (
    <div className="stack" style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Stepper Header */}
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              {isJa ? "Lectra 初期セットアップ" : "Lectra Initial Setup"}
            </h2>
            <div className="muted" style={{ marginTop: 2 }}>
              {isJa
                ? "モデル取得・権限確認・動作テストをアプリ内で完結できます。ダウンロードできなくても録音のみで開始可能です。"
                : "Download models, verify permissions, and run a self-test in-app. You can also start in recording-only mode offline."}
            </div>
          </div>
          <div className="row">
            {onCloseReopen && (
              <button className="btn btn-sm" onClick={onCloseReopen}>
                {isJa ? "アプリに戻る" : "Back to App"}
              </button>
            )}
            <button className="btn btn-sm btn-ghost" onClick={onComplete}>
              {isJa ? "スキップして録音から始める" : "Skip & Start Recording"}
            </button>
          </div>
        </div>

        <div className="grid-2" style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>
          {steps.map((s) => (
            <button
              key={s.id}
              onClick={() => setStep(s.id)}
              className="btn btn-sm"
              style={{
                justifyContent: "flex-start",
                borderColor: step === s.id ? "var(--accent)" : "var(--border)",
                background: step === s.id ? "var(--accent-soft)" : "var(--bg-app)",
                color: step === s.id ? "var(--accent-text)" : "var(--text-secondary)",
                fontWeight: step === s.id ? 600 : 500,
              }}
            >
              {step > s.id && <CheckCircle2 size={13} style={{ color: "var(--success)" }} />}
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      </section>

      {/* Step 1: Principles & Theme */}
      {step === 1 && (
        <section className="card stack">
          <h3 className="card-title">
            <ShieldCheck size={16} />
            {isJa ? "Lectra の動作原則（ローカルファースト）" : "Lectra Principles (Local-First)"}
          </h3>
          <div className="grid-3">
            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong>{isJa ? "単体完結・オフライン" : "Standalone & Offline"}</strong>
              <p className="muted" style={{ marginBottom: 0 }}>
                {isJa
                  ? "サーバーPC・アカウント登録・クラウドは不要。モデル取得後はネット切断でも録音〜要約・検索・出力が可能です。"
                  : "No server PC, account, or cloud required. Recording, ASR, summary, search, and export work fully offline."}
              </p>
            </div>
            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong>{isJa ? "原本不変（Verbatim）" : "Immutable Verbatim"}</strong>
              <p className="muted" style={{ marginBottom: 0 }}>
                {isJa
                  ? "元音声と未編集の認識結果を原本として保護し、編集や要約は常に派生版として分離保存します。"
                  : "Raw audio and unedited transcripts stay untouched; edits and summaries are stored as separate revisions."}
              </p>
            </div>
            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong>{isJa ? "すべて初期 OFF" : "Default-Deny Privacy"}</strong>
              <p className="muted" style={{ marginBottom: 0 }}>
                {isJa
                  ? "Zoom自動録音・マイク録音・外部AI・サーバー同期は初期OFF。許可された会議と範囲のみ記録します。"
                  : "Auto-recording, mic capture, cloud AI, and server sync default to OFF until explicitly permitted."}
              </p>
            </div>
          </div>

          <div className="grid-2" style={{ marginTop: 6 }}>
            <div>
              <label className="muted">{isJa ? "表示言語" : "Language"}</label>
              <div className="row" style={{ marginTop: 6 }}>
                <button
                  className={`btn btn-sm ${locale === "ja" ? "btn-primary" : ""}`}
                  onClick={() => onChangeLocale("ja")}
                >
                  日本語
                </button>
                <button
                  className={`btn btn-sm ${locale === "en" ? "btn-primary" : ""}`}
                  onClick={() => onChangeLocale("en")}
                >
                  English
                </button>
              </div>
            </div>
            <div>
              <label className="muted">{isJa ? "外観テーマ" : "Theme"}</label>
              <div className="row" style={{ marginTop: 6 }}>
                <button
                  className={`btn btn-sm ${theme === "light" ? "btn-primary" : ""}`}
                  onClick={() => onChangeTheme("light")}
                >
                  Light
                </button>
                <button
                  className={`btn btn-sm ${theme === "dark" ? "btn-primary" : ""}`}
                  onClick={() => onChangeTheme("dark")}
                >
                  Dark
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Step 2: Environment Precheck */}
      {step === 2 && (
        <section className="card stack">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">
              <Cpu size={16} />
              {isJa ? "システム・権限・保存容量の事前チェック" : "System, Permissions & Disk Pre-Check"}
            </h3>
            <button className="btn btn-sm" onClick={onRefreshPrecheck}>
              <RefreshCw size={13} />
              {isJa ? "再チェック" : "Re-check"}
            </button>
          </div>

          <div className="grid-2">
            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{isJa ? "プラットフォーム" : "Platform"}</strong>
                <span className="status-pill local">{precheck.platform_label}</span>
              </div>
              <div className="muted mono" style={{ marginTop: 6 }}>
                {precheck.recommended_tier_hint}
              </div>
            </div>

            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>
                  <HardDrive size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                  {isJa ? "保存先・空き容量" : "Storage & Free Space"}
                </strong>
                <span className={`status-pill ${precheck.disk_free_gb >= 12 ? "local" : "warning"}`}>
                  {precheck.disk_free_gb.toFixed(1)} GB {isJa ? "空き" : "free"}
                </span>
              </div>
              <div className="muted mono" style={{ marginTop: 6, wordBreak: "break-all" }}>
                {precheck.models_dir}
              </div>
            </div>

            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{isJa ? "OS 音声取得権限" : "OS Audio Capture Permission"}</strong>
                <span className={`status-pill ${precheck.audio_permission_ok ? "local" : "warning"}`}>
                  {precheck.audio_permission_label}
                </span>
              </div>
              <div className="muted" style={{ marginTop: 6 }}>
                {isJa
                  ? "macOS Core Audio Process Tap / Windows WASAPI Process Loopback を使用します。"
                  : "Uses macOS Core Audio Process Tap or Windows WASAPI Process Loopback."}
              </div>
            </div>

            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>Zoom Plugin SDK / Worker</strong>
                <span className={`status-pill ${precheck.zoom_sdk_ready ? "local" : "warning"}`}>
                  {precheck.zoom_sdk_ready ? "SDK Ready" : isJa ? "手動モード待機" : "Manual Fallback"}
                </span>
              </div>
              <div className="muted" style={{ marginTop: 6 }}>
                {precheck.worker_available
                  ? isJa
                    ? "ローカル推論ワーカー利用可能（プロセス分離済）"
                    : "Isolated local inference worker ready"
                  : isJa
                    ? "ワーカー未接続：録音とファイル保存は利用可能です"
                    : "Worker unavailable: recording & storage remain available"}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Step 3: In-App Model Downloader */}
      {step === 3 && (
        <section className="card stack">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h3 className="card-title">
              <Download size={16} />
              {isJa ? "モデルのアプリ内ダウンロード・ハッシュ検証" : "In-App Model Download & Verification"}
            </h3>
            <span className="tag accent">
              {installedCount} / {models.length} {isJa ? "導入済" : "installed"}
            </span>
          </div>

          {/* Quick Bundle Recommendations */}
          <div className="grid-3">
            <button
              className="card"
              style={{ textAlign: "left", padding: 12, cursor: "pointer", background: "var(--bg-app)" }}
              onClick={() =>
                onDownloadPreset(["cohere-transcribe-2.0", "qwen2.5:7b-instruct-q4", "bge-m3"])
              }
            >
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: 13 }}>{isJa ? "標準おすすめセット" : "Standard Bundle"}</strong>
                <Sparkles size={14} style={{ color: "var(--accent)" }} />
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                {isJa
                  ? "RAM 16GB+ 向け: Cohere 2B + Qwen 7B + BGE-M3 (~10.1 GB)"
                  : "16GB+ RAM: Cohere 2B + Qwen 7B + BGE-M3 (~10.1 GB)"}
              </div>
            </button>

            <button
              className="card"
              style={{ textAlign: "left", padding: 12, cursor: "pointer", background: "var(--bg-app)" }}
              onClick={() =>
                onDownloadPreset(["cohere-transcribe-2.0-nano", "gemma3:4b-it-q4", "bge-m3"])
              }
            >
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: 13 }}>{isJa ? "軽量・省メモリセット" : "Lightweight Bundle"}</strong>
                <Cpu size={14} style={{ color: "var(--success)" }} />
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                {isJa
                  ? "CPU / 低メモリ向け: Cohere Nano + Gemma 4B + BGE-M3 (~4.9 GB)"
                  : "Low RAM / CPU: Cohere Nano + Gemma 4B + BGE-M3 (~4.9 GB)"}
              </div>
            </button>

            <button
              className="card"
              style={{ textAlign: "left", padding: 12, cursor: "pointer", background: "var(--bg-app)" }}
              onClick={() => setStep(4)}
            >
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: 13 }}>{isJa ? "後で取得（録音のみ）" : "Recording Only"}</strong>
                <Mic size={14} style={{ color: "var(--text-muted)" }} />
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                {isJa
                  ? "今すぐダウンロードせず録音だけ開始。後から設定画面で追加可能。"
                  : "Start recording right away without models. Download anytime in Settings."}
              </div>
            </button>
          </div>

          <ModelDownloaderPanel
            locale={locale}
            models={models}
            selfTestByModel={selfTestByModel}
            testingModelId={testingModelId}
            onDownload={onDownloadModel}
            onCancel={onCancelDownload}
            onVerify={onVerifyModel}
            onDelete={onDeleteModel}
            onSelfTest={onSelfTestModel}
          />
        </section>
      )}

      {/* Step 4: Self-test & Initial Recording Rules */}
      {step === 4 && (
        <section className="card stack">
          <h3 className="card-title">
            <PlayCircle size={16} />
            {isJa ? "短い音声の動作テスト & 初期録音ルール" : "Short Audio Self-Test & Recording Rules"}
          </h3>

          {installedCount === 0 ? (
            <div className="status-pill warning" style={{ borderRadius: 8 }}>
              <AlertTriangle size={14} />
              {isJa
                ? "モデルはまだ導入されていませんが、録音と原本保存はオフラインでそのまま開始できます。"
                : "No models installed yet. You can still record and save audio offline and add models later."}
            </div>
          ) : (
            <div className="row">
              {models
                .filter((m) => m.state === "installed")
                .map((m) => (
                  <button
                    key={m.model_id}
                    className="btn btn-sm"
                    disabled={testingModelId === m.model_id}
                    onClick={() => onSelfTestModel(m.model_id)}
                  >
                    <PlayCircle size={13} />
                    {m.display_name} {isJa ? "をテスト" : "Test"}
                  </button>
                ))}
            </div>
          )}

          {Object.entries(selfTestByModel).map(([modelId, res]) =>
            res ? (
              <div
                key={modelId}
                className={`status-pill ${res.ok ? "local" : "warning"}`}
                style={{ borderRadius: 8 }}
              >
                <ShieldCheck size={14} />
                <span className="mono">{modelId}:</span> {res.message} ({res.elapsed_ms} ms)
              </div>
            ) : null
          )}

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa ? "Zoom 会議参加時の自動録音（既定 OFF）" : "Zoom Auto-Record on Permitted Meetings (Default OFF)"}
                </div>
                <div className="muted">
                  {isJa ? "録音が許可された会議のみ対象にします。" : "Only permitted meetings are recorded."}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.autoRecordZoom}
                onChange={() => onUpdateSettings({ autoRecordZoom: !settings.autoRecordZoom })}
              />
            </label>
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa ? "自分のマイクを別トラックで録音（既定 OFF）" : "Capture Own Mic on Separate Track (Default OFF)"}
                </div>
                <div className="muted">
                  {isJa ? "二重録音防止のためヘッドセット利用時のみ推奨。" : "Headset recommended to avoid speaker echo."}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.captureMic}
                onChange={() => onUpdateSettings({ captureMic: !settings.captureMic })}
              />
            </label>
          </div>
        </section>
      )}

      {/* Footer Navigation */}
      <div className="row" style={{ justifyContent: "space-between" }}>
        <button
          className="btn"
          disabled={step === 1}
          onClick={() => setStep((s) => Math.max(1, s - 1) as 1 | 2 | 3 | 4)}
        >
          <ArrowLeft size={14} />
          {isJa ? "戻る" : "Back"}
        </button>

        {step < 4 ? (
          <button
            className="btn btn-primary"
            onClick={() => setStep((s) => Math.min(4, s + 1) as 1 | 2 | 3 | 4)}
          >
            {isJa ? "次へ" : "Next"}
            <ArrowRight size={14} />
          </button>
        ) : (
          <button className="btn btn-primary" onClick={onComplete}>
            <CheckCircle2 size={14} />
            {isJa ? "セットアップを完了して Lectra を開く" : "Finish Setup & Open Lectra"}
          </button>
        )}
      </div>
    </div>
  );
};
