import React, { useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cloud,
  Cpu,
  ExternalLink,
  HardDrive,
  Mic,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Sparkles,
} from "lucide-react";
import {
  AiProfile,
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  PermissionActionResult,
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
  permissionResult: PermissionActionResult | null;
  onChangeLocale: (locale: Locale) => void;
  onChangeTheme: (theme: "light" | "dark") => void;
  onRefreshPrecheck: () => void;
  onRequestMicPermission: () => void;
  onOpenPrivacySettings: (kind: "microphone" | "audio_capture" | "screen_recording") => void;
  onDownloadModel: (
    modelId: string,
    quantization?: string,
    sourceUrl?: string,
    expectedSha256?: string
  ) => void;
  onDownloadPreset: (modelIds: string[]) => void;
  onCancelDownload: (modelId: string) => void;
  onVerifyModel: (modelId: string) => void;
  onDeleteModel: (modelId: string) => void;
  onSelfTestModel: (modelId: string) => void;
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onComplete: () => void;
  onCloseReopen?: () => void;
}

const STANDARD_BUNDLE = ["cohere-transcribe-2.0", "qwen3.5:9b", "qwen3-embedding:0.6b"];
const LIGHT_BUNDLE = ["cohere-transcribe-2.0-nano", "qwen3.5:4b", "qwen3-embedding:0.6b"];

export const OnboardingPage: React.FC<OnboardingPageProps> = ({
  locale,
  theme,
  precheck,
  models,
  settings,
  selfTestByModel,
  testingModelId,
  permissionResult,
  onChangeLocale,
  onChangeTheme,
  onRefreshPrecheck,
  onRequestMicPermission,
  onOpenPrivacySettings,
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
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [showCustomModels, setShowCustomModels] = useState(false);
  const isJa = locale === "ja";

  const selectedProfile: AiProfile = settings.aiProfile;
  const installedCount = models.filter((m) => m.state === "installed").length;

  const steps = [
    { id: 1 as const, label: isJa ? "1. 環境・権限チェック" : "1. System & Permissions" },
    { id: 2 as const, label: isJa ? "2. モデル・AI構成" : "2. Model & AI Setup" },
    { id: 3 as const, label: isJa ? "3. 準備・録音ルール" : "3. Ready & Recording" },
  ];

  const selectProfile = (profile: AiProfile) => {
    if (profile === "local_standard") {
      onUpdateSettings({
        aiProfile: profile,
        defaultAsrModel: "cohere-transcribe-2.0",
        defaultLlmModel: "qwen3.5:9b",
      });
    } else if (profile === "local_light") {
      onUpdateSettings({
        aiProfile: profile,
        defaultAsrModel: "cohere-transcribe-2.0-nano",
        defaultLlmModel: "qwen3.5:4b",
      });
    } else {
      onUpdateSettings({ aiProfile: profile });
    }
  };

  const targetBundleIds =
    selectedProfile === "local_standard"
      ? STANDARD_BUNDLE
      : selectedProfile === "local_light"
        ? LIGHT_BUNDLE
        : [];

  return (
    <div className="stack" style={{ maxWidth: 920, margin: "0 auto" }}>
      {/* Stepper Header: only allow going BACK to completed steps, never skipping forward */}
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              {isJa ? "Lectra 初期セットアップ" : "Lectra Setup"}
            </h2>
            <div className="muted" style={{ marginTop: 2 }}>
              {isJa
                ? "環境チェックと使用するAI構成を選んで開始します。"
                : "Check permissions and choose your transcription & summary setup."}
            </div>
          </div>
          {onCloseReopen && (
            <button className="btn btn-sm" onClick={onCloseReopen}>
              {isJa ? "アプリに戻る" : "Back to App"}
            </button>
          )}
        </div>

        <div className="grid-3" style={{ gap: 8 }}>
          {steps.map((s) => {
            const isCurrent = step === s.id;
            const isCompleted = step > s.id;
            const canClick = isCompleted; // strictly disallow skipping ahead
            return (
              <button
                key={s.id}
                disabled={!canClick && !isCurrent}
                onClick={() => canClick && setStep(s.id)}
                className="btn btn-sm"
                style={{
                  justifyContent: "flex-start",
                  borderColor: isCurrent ? "var(--accent)" : "var(--border)",
                  background: isCurrent ? "var(--accent-soft)" : "var(--bg-app)",
                  color: isCurrent
                    ? "var(--accent-text)"
                    : isCompleted
                      ? "var(--text-primary)"
                      : "var(--text-muted)",
                  fontWeight: isCurrent ? 600 : 500,
                  cursor: canClick ? "pointer" : "default",
                  opacity: !canClick && !isCurrent ? 0.6 : 1,
                }}
              >
                {isCompleted && <CheckCircle2 size={13} style={{ color: "var(--success)" }} />}
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Step 1: Language/Theme + Environment & Native Permission Request */}
      {step === 1 && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3 className="card-title">
              <Cpu size={16} />
              {isJa ? "環境・権限チェック" : "System & Permissions"}
            </h3>
            <button className="btn btn-sm" onClick={onRefreshPrecheck}>
              <RefreshCw size={13} />
              {isJa ? "再チェック" : "Re-check"}
            </button>
          </div>

          <div className="grid-2">
            {/* Microphone Permission + Direct Request Button */}
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>
                  <Mic size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                  {isJa ? "マイク・音声権限" : "Microphone & Audio Permission"}
                </strong>
                <span
                  className={`status-pill ${
                    permissionResult?.status === "granted" || precheck.audio_permission_ok
                      ? "local"
                      : "warning"
                  }`}
                >
                  {permissionResult?.status === "granted"
                    ? isJa
                      ? "許可済み"
                      : "Granted"
                    : precheck.audio_permission_label}
                </span>
              </div>
              <div className="muted">
                {permissionResult?.message ??
                  (isJa
                    ? "下のボタンから macOS の権限許可ダイアログを呼び出せます。"
                    : "Trigger the OS permission prompt below before recording.")}
              </div>
              <div className="row">
                <button className="btn btn-primary btn-sm" onClick={onRequestMicPermission}>
                  <Mic size={13} />
                  {isJa ? "マイク権限を許可する" : "Request Microphone Access"}
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenPrivacySettings("microphone")}
                >
                  <ExternalLink size={12} />
                  {isJa ? "システム設定を開く" : "Open System Settings"}
                </button>
              </div>
            </div>

            {/* System Audio / Screen Recording for Zoom Capture & Window Titles */}
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{isJa ? "システム音声・Zoomウィンドウ検知" : "System Audio & Zoom Detection"}</strong>
                <span className="status-pill">{precheck.platform_label}</span>
              </div>
              <div className="muted">
                {isJa
                  ? "Zoom の講義音声やウィンドウタイトル（授業名）の取得には、システム設定で音声収録・画面収録の許可が必要です。"
                  : "System audio capture and Zoom window title reading use macOS Privacy settings."}
              </div>
              <div className="row">
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenPrivacySettings("audio_capture")}
                >
                  <ExternalLink size={12} />
                  {isJa ? "音声収録の権限を開く" : "Audio Capture Settings"}
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenPrivacySettings("screen_recording")}
                >
                  <ExternalLink size={12} />
                  {isJa ? "画面収録の権限を開く" : "Screen Recording"}
                </button>
              </div>
            </div>

            {/* Storage */}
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

            {/* Display Preferences */}
            <div className="card" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong style={{ display: "block", marginBottom: 8 }}>
                {isJa ? "表示設定" : "Appearance"}
              </strong>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div className="row">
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
                <div className="row">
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
          </div>
        </section>
      )}

      {/* Step 2: 4-Option Profile Selection + Expandable Custom Per-Purpose Model Selector */}
      {step === 2 && (
        <section className="card stack">
          <div>
            <h3 className="card-title">
              <Sparkles size={16} />
              {isJa ? "文字起こし・要約の方式を選択" : "Choose Transcription & Summary Setup"}
            </h3>
            <div className="muted" style={{ marginTop: 4 }}>
              {isJa
                ? "後から設定画面でいつでも変更できます。"
                : "You can change this anytime in Settings."}
            </div>
          </div>

          <div className="grid-2" style={{ gap: 12 }}>
            {(
              [
                {
                  id: "local_standard" as AiProfile,
                  title: isJa ? "標準（ローカル推奨）" : "Standard (Local Recommended)",
                  badge: "RAM 16GB+",
                  desc: isJa
                    ? "Cohere Transcribe 2 (8-bit) + Qwen 3.5 9B (Q4) + Embedding（約 9.0 GB）"
                    : "Cohere Transcribe 2 (8-bit) + Qwen 3.5 9B (Q4) + Embedding (~9.0 GB)",
                  icon: <Sparkles size={15} style={{ color: "var(--accent)" }} />,
                },
                {
                  id: "local_light" as AiProfile,
                  title: isJa ? "軽量（省メモリローカル）" : "Lightweight (Low RAM Local)",
                  badge: isJa ? "高速・省メモリ" : "Fast / Low RAM",
                  desc: isJa
                    ? "Cohere Nano (8-bit) + Qwen 3.5 4B (Q4) + Embedding（約 3.9 GB）"
                    : "Cohere Nano (8-bit) + Qwen 3.5 4B (Q4) + Embedding (~3.9 GB)",
                  icon: <Cpu size={15} style={{ color: "var(--success)" }} />,
                },
                {
                  id: "cloud_api" as AiProfile,
                  title: isJa ? "クラウド API を使う" : "Use Cloud API",
                  badge: isJa ? "モデルDL不要" : "No Model Download",
                  desc: isJa
                    ? "OpenAI / Anthropic / Gemini / OpenRouter 等の API 経由で要約・チャットを利用"
                    : "Use OpenAI, Anthropic, Gemini, or OpenRouter API for summaries & chat",
                  icon: <Cloud size={15} style={{ color: "var(--accent)" }} />,
                },
                {
                  id: "recording_only" as AiProfile,
                  title: isJa ? "録音のみ（後で設定）" : "Recording Only (Configure Later)",
                  badge: isJa ? "すぐ開始" : "Quick Start",
                  desc: isJa
                    ? "まずは講義の録音とファイル保存だけ開始。モデルは後から追加できます。"
                    : "Start with recording & audio archiving only. Add models later.",
                  icon: <Mic size={15} style={{ color: "var(--text-muted)" }} />,
                },
              ] as const
            ).map((card) => {
              const active = selectedProfile === card.id;
              return (
                <button
                  key={card.id}
                  className="card"
                  onClick={() => selectProfile(card.id)}
                  style={{
                    textAlign: "left",
                    padding: 15,
                    cursor: "pointer",
                    borderColor: active ? "var(--accent)" : "var(--border)",
                    background: active ? "var(--accent-soft)" : "var(--bg-app)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <span className="row" style={{ fontWeight: 700, fontSize: 14 }}>
                      {card.icon}
                      {card.title}
                    </span>
                    <span className="tag">{card.badge}</span>
                  </div>
                  <div className="muted">{card.desc}</div>
                </button>
              );
            })}
          </div>

          {selectedProfile === "cloud_api" && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong style={{ fontSize: 13 }}>
                {isJa ? "クラウド API 設定（API キーは別途セキュア保管）" : "Cloud API Settings"}
              </strong>
              <div className="grid-2">
                <div>
                  <label className="muted">Provider</label>
                  <select
                    className="select"
                    value={settings.cloudProvider}
                    onChange={(e) => onUpdateSettings({ cloudProvider: e.target.value })}
                  >
                    <option value="openai">OpenAI API</option>
                    <option value="anthropic">Anthropic API</option>
                    <option value="gemini">Google Gemini API</option>
                    <option value="openrouter">OpenRouter</option>
                  </select>
                </div>
                <div>
                  <label className="muted">Model ID</label>
                  <input
                    className="input mono"
                    value={settings.cloudModelId}
                    onChange={(e) => onUpdateSettings({ cloudModelId: e.target.value })}
                    placeholder="gpt-4.1-mini / claude-sonnet / gemini-2.5-flash"
                  />
                </div>
              </div>
              <div className="muted">
                {isJa
                  ? "※ セッションごとに外部送信の許可フラグを ON にした講義のみ API へ送信されます。"
                  : "Data is sent only for sessions where cloud AI is explicitly enabled."}
              </div>
            </div>
          )}

          {/* Custom Model Picker Toggle at Bottom */}
          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
            <button
              className="btn btn-sm"
              onClick={() => {
                setShowCustomModels((v) => !v);
                if (!showCustomModels) onUpdateSettings({ aiProfile: "custom" });
              }}
            >
              <Sliders size={13} />
              {showCustomModels
                ? isJa
                  ? "カスタム一覧を閉じる"
                  : "Hide Custom Models"
                : isJa
                  ? "カスタム（用途別にモデルを個別に選ぶ）"
                  : "Custom (Pick Models by Purpose)"}
            </button>
          </div>

          {showCustomModels && (
            <div style={{ marginTop: 4 }}>
              <ModelDownloaderPanel
                locale={locale}
                models={models}
                selfTestByModel={selfTestByModel}
                testingModelId={testingModelId}
                initialCategory="asr"
                onDownload={onDownloadModel}
                onCancel={onCancelDownload}
                onVerify={onVerifyModel}
                onDelete={onDeleteModel}
                onSelfTest={onSelfTestModel}
              />
            </div>
          )}
        </section>
      )}

      {/* Step 3: Download Selected Bundle + Zoom Auto-Title & Finish */}
      {step === 3 && (
        <section className="card stack">
          <h3 className="card-title">
            <CheckCircle2 size={16} />
            {isJa ? "モデルの取得と録音ルールの確認" : "Download Models & Recording Rules"}
          </h3>

          {targetBundleIds.length > 0 && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div>
                  <strong>
                    {selectedProfile === "local_standard"
                      ? isJa
                        ? "選択中：標準（ローカル推奨）"
                        : "Selected: Standard Local"
                      : isJa
                        ? "選択中：軽量（省メモリローカル）"
                        : "Selected: Lightweight Local"}
                  </strong>
                  <div className="muted mono">{targetBundleIds.join(" · ")}</div>
                </div>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => onDownloadPreset(targetBundleIds)}
                >
                  {isJa ? "選択セットを取得開始" : "Start Bundle Download"}
                </button>
              </div>
              <div className="muted">
                {isJa
                  ? "※ Ollama モデル（Qwen3 / Embedding）はローカルの Ollama が起動していればそのまま取得されます。後回しにして開始することも可能です。"
                  : "Ollama models pull directly when local Ollama is running. You can also finish now and download later."}
              </div>
            </div>
          )}

          {installedCount > 0 && (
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

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa
                    ? "Zoom のウィンドウ名から授業名を自動入力する"
                    : "Auto-fill lecture title from Zoom window title"}
                </div>
                <div className="muted">
                  {isJa
                    ? "会議ウィンドウのタイトルを整形し、登録済みの科目も自動で割り当てます。"
                    : "Extracts meeting title and matches registered courses automatically."}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.zoomAutoFillTitle}
                onChange={() => onUpdateSettings({ zoomAutoFillTitle: !settings.zoomAutoFillTitle })}
              />
            </label>
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa
                    ? "Zoom 会議参加を検知したら自動で録音を開始（既定 OFF）"
                    : "Auto-start recording when Zoom meeting joins (Default OFF)"}
                </div>
                <div className="muted">
                  {isJa
                    ? "Zoom のホーム画面だけでは開始せず、会議ウィンドウを検知した時のみ動作します。"
                    : "Never starts on the Zoom lobby window; only triggers on active meetings."}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.zoomAutoStart}
                onChange={() =>
                  onUpdateSettings({
                    zoomAutoStart: !settings.zoomAutoStart,
                    autoRecordZoom: !settings.zoomAutoStart,
                  })
                }
              />
            </label>
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa
                    ? "自分のマイクを別トラックで録音（既定 OFF）"
                    : "Capture own microphone on separate track (Default OFF)"}
                </div>
                <div className="muted">
                  {isJa
                    ? "ヘッドセット利用時におすすめです。"
                    : "Recommended when using a headset."}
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
          onClick={() => setStep((s) => Math.max(1, s - 1) as 1 | 2 | 3)}
        >
          <ArrowLeft size={14} />
          {isJa ? "戻る" : "Back"}
        </button>

        {step < 3 ? (
          <button
            className="btn btn-primary"
            onClick={() => setStep((s) => Math.min(3, s + 1) as 1 | 2 | 3)}
          >
            {isJa ? "次へ" : "Next"}
            <ArrowRight size={14} />
          </button>
        ) : (
          <button className="btn btn-primary" onClick={onComplete}>
            <CheckCircle2 size={14} />
            {isJa ? "セットアップを完了して開始" : "Finish Setup"}
          </button>
        )}
      </div>
    </div>
  );
};
