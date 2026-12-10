import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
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
  AsrRuntimeDetection,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  PermissionActionResult,
  SelfTestResult,
} from "../api/client";
import { AsrRuntimePanel } from "../components/AsrRuntimePanel";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { QuantizationSelector } from "../components/QuantizationSelector";
import { Locale, getMessages } from "../i18n";

interface OnboardingPageProps {
  locale: Locale;
  theme: "light" | "dark";
  precheck: EnvironmentPrecheck;
  models: ModelItem[];
  settings: LocalSettingsState;
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
  permissionResult: PermissionActionResult | null;
  asrRuntimeDetection: AsrRuntimeDetection | null;
  detectingAsrRuntime: boolean;
  asrRuntimeDetectError: string | null;
  asrRuntimeStatus: AsrRuntimeStatus | null;
  runningRuntimeSelfTest: boolean;
  asrRuntimeActionError: string | null;
  recommendedAsrModelId: string | null;
  onDetectAsrRuntime: () => void;
  onInstallAsrRuntime: (variant?: AsrRuntimeVariant) => void;
  onCancelAsrRuntimeInstall: () => void;
  onRunAsrRuntimeSelfTest: () => void;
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
  onDownloadPreset: (modelIds: string[], quantizations?: Record<string, string>) => void;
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
  asrRuntimeDetection,
  detectingAsrRuntime,
  asrRuntimeDetectError,
  asrRuntimeStatus,
  runningRuntimeSelfTest,
  asrRuntimeActionError,
  recommendedAsrModelId,
  onDetectAsrRuntime,
  onInstallAsrRuntime,
  onCancelAsrRuntimeInstall,
  onRunAsrRuntimeSelfTest,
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
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [showCustomModels, setShowCustomModels] = useState(false);
  const [profileTouched, setProfileTouched] = useState(false);
  const [asrQuantByModel, setAsrQuantByModel] = useState<Record<string, string>>({});
  const isJa = locale === "ja";
  const t = getMessages(locale);

  const selectedProfile: AiProfile = settings.aiProfile;
  const installedCount = models.filter((m) => m.state === "installed").length;
  const recommendedQuant = asrRuntimeDetection?.recommended_quantization ?? "q8_0";

  // Keep local profile aligned with the installed/detected engine until the user picks manually.
  useEffect(() => {
    if (profileTouched || !recommendedAsrModelId) return;
    const isNano = recommendedAsrModelId === "cohere-transcribe-2.0-nano";
    const expectedProfile: AiProfile = isNano ? "local_light" : "local_standard";
    const expectedAsr = isNano ? "cohere-transcribe-2.0-nano" : "cohere-transcribe-2.0";
    const expectedLlm = isNano ? "qwen3.5:4b" : "qwen3.5:9b";
    if (settings.aiProfile !== expectedProfile || settings.defaultAsrModel !== expectedAsr) {
      onUpdateSettings({
        aiProfile: expectedProfile,
        defaultAsrModel: expectedAsr,
        defaultLlmModel: expectedLlm,
      });
    }
  }, [profileTouched, recommendedAsrModelId, settings.aiProfile, settings.defaultAsrModel, onUpdateSettings]);

  const steps = [
    { id: 1 as const, label: precheck.is_macos ? t.onboarding.step1 : t.onboarding.step1NoPermissions },
    { id: 2 as const, label: t.onboarding.step2 },
    { id: 3 as const, label: t.onboarding.step3 },
    { id: 4 as const, label: t.onboarding.step4 },
  ];

  const selectProfile = (profile: AiProfile) => {
    setProfileTouched(true);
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

  const activeBundleAsrId =
    selectedProfile === "local_standard"
      ? "cohere-transcribe-2.0"
      : selectedProfile === "local_light"
        ? "cohere-transcribe-2.0-nano"
        : null;
  const activeBundleAsrModel = activeBundleAsrId
    ? models.find((m) => m.model_id === activeBundleAsrId) ?? null
    : null;
  const activeBundleAsrQuant = activeBundleAsrId
    ? asrQuantByModel[activeBundleAsrId] ??
      activeBundleAsrModel?.selected_quantization ??
      recommendedQuant
    : recommendedQuant;

  const isRecommendedProfile = (id: AiProfile): boolean => {
    if (!recommendedAsrModelId) return id === "local_standard";
    if (recommendedAsrModelId === "cohere-transcribe-2.0-nano") return id === "local_light";
    return id === "local_standard";
  };

  return (
    <div className="stack" style={{ maxWidth: 920, margin: "0 auto" }}>
      {/* Stepper Header: only allow going BACK to completed steps, never skipping forward */}
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>{t.onboarding.title}</h2>
            <div className="muted" style={{ marginTop: 2 }}>{t.onboarding.subtitle}</div>
          </div>
          {onCloseReopen && (
            <button type="button" className="btn btn-sm" onClick={onCloseReopen}>
              {t.onboarding.backToApp}
            </button>
          )}
        </div>

        <div className="grid-4">
          {steps.map((s) => {
            const isCurrent = step === s.id;
            const isCompleted = step > s.id;
            const canClick = isCompleted; // strictly disallow skipping ahead
            return (
              <button
                key={s.id}
                type="button"
                disabled={!canClick && !isCurrent}
                aria-current={isCurrent ? "step" : undefined}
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
                {isCompleted && <CheckCircle2 size={13} aria-hidden="true" style={{ color: "var(--success)" }} />}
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
              {precheck.is_macos ? t.onboarding.envCheckTitle : t.onboarding.envCheckTitleNoPermissions}
            </h3>
            <button className="btn btn-sm" onClick={onRefreshPrecheck}>
              <RefreshCw size={13} />
              {isJa ? "再チェック" : "Re-check"}
            </button>
          </div>

          <div className="grid-2">
            {/* macOS-only: microphone dialog + audio capture / screen recording panes */}
            {precheck.is_macos && (
            <>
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
            </>
            )}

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

      {/* Step 2: Runtime (CrispASR) */}
      {step === 2 && (
        <section className="card stack">
          <AsrRuntimePanel
            locale={locale}
            mode="onboarding"
            detection={asrRuntimeDetection}
            detecting={detectingAsrRuntime}
            detectError={asrRuntimeDetectError}
            status={asrRuntimeStatus}
            runningSelfTest={runningRuntimeSelfTest}
            actionError={asrRuntimeActionError}
            onDetect={onDetectAsrRuntime}
            onInstall={onInstallAsrRuntime}
            onCancelInstall={onCancelAsrRuntimeInstall}
            onRunSelfTest={onRunAsrRuntimeSelfTest}
          />
        </section>
      )}

      {/* Step 3: 4-Option Profile Selection + ASR Quantization Numbers + Custom Model Picker */}
      {step === 3 && (
        <section className="card stack">
          <div>
            <h3 className="card-title">
              <Sparkles size={16} aria-hidden="true" />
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
                  title: isJa ? "標準（2B 高精度モデル）" : "Standard (2B High Accuracy)",
                  badge: isRecommendedProfile("local_standard")
                    ? t.onboarding.recommendedByEngine
                    : "GPU / RAM 8GB+",
                  desc: t.onboarding.standardDesc,
                  icon: <Sparkles size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />,
                },
                {
                  id: "local_light" as AiProfile,
                  title: isJa ? "軽量（Nano 省メモリモデル）" : "Lightweight (Nano Low RAM)",
                  badge: isRecommendedProfile("local_light")
                    ? t.onboarding.recommendedByEngine
                    : isJa
                      ? "CPU・省メモリ"
                      : "CPU / Low RAM",
                  desc: t.onboarding.lightDesc,
                  icon: <Cpu size={15} aria-hidden="true" style={{ color: "var(--success)" }} />,
                },
                {
                  id: "cloud_api" as AiProfile,
                  title: isJa ? "クラウド API を使う" : "Use Cloud API",
                  badge: isJa ? "モデルDL不要" : "No Model Download",
                  desc: isJa
                    ? "OpenAI / Anthropic / Gemini / OpenRouter 等の API 経由で要約・チャットを利用"
                    : "Use OpenAI, Anthropic, Gemini, or OpenRouter API for summaries & chat",
                  icon: <Cloud size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />,
                },
                {
                  id: "recording_only" as AiProfile,
                  title: isJa ? "録音のみ（後で設定）" : "Recording Only (Configure Later)",
                  badge: isJa ? "すぐ開始" : "Quick Start",
                  desc: isJa
                    ? "まずは講義の録音とファイル保存だけ開始。モデルは後から追加できます。"
                    : "Start with recording & audio archiving only. Add models later.",
                  icon: <Mic size={15} aria-hidden="true" style={{ color: "var(--text-muted)" }} />,
                },
              ] as const
            ).map((card) => {
              const active = selectedProfile === card.id;
              const recommended = isRecommendedProfile(card.id);
              return (
                <button
                  key={card.id}
                  type="button"
                  aria-pressed={active}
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
                    <span className={`tag ${recommended ? "accent" : ""}`}>{card.badge}</span>
                  </div>
                  <div className="muted">{card.desc}</div>
                </button>
              );
            })}
          </div>

          {activeBundleAsrModel && activeBundleAsrModel.available_quantizations.length > 1 && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
              <strong style={{ fontSize: 13 }}>
                {t.onboarding.asrQuantHeading} · {activeBundleAsrModel.display_name}
              </strong>
              <QuantizationSelector
                locale={locale}
                modelId={`onboarding-${activeBundleAsrModel.model_id}`}
                options={activeBundleAsrModel.available_quantizations}
                value={activeBundleAsrQuant}
                onChange={(quantId) =>
                  setAsrQuantByModel((prev) => ({ ...prev, [activeBundleAsrModel.model_id]: quantId }))
                }
              />
            </div>
          )}

          {selectedProfile === "cloud_api" && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14 }}>
              <strong style={{ fontSize: 13 }}>
                {isJa ? "クラウド API 設定（API キーは別途セキュア保管）" : "Cloud API Settings"}
              </strong>
              <div className="grid-2">
                <div>
                  <label htmlFor="onboarding-cloud-provider" className="muted" style={{ display: "block", marginBottom: 3 }}>
                    Provider
                  </label>
                  <select
                    id="onboarding-cloud-provider"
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
                  <label htmlFor="onboarding-cloud-model" className="muted" style={{ display: "block", marginBottom: 3 }}>
                    Model ID
                  </label>
                  <input
                    id="onboarding-cloud-model"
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
              type="button"
              className="btn btn-sm"
              aria-expanded={showCustomModels}
              onClick={() => {
                setShowCustomModels((v) => !v);
                if (!showCustomModels) {
                  setProfileTouched(true);
                  onUpdateSettings({ aiProfile: "custom" });
                }
              }}
            >
              <Sliders size={13} aria-hidden="true" />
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
                recommendedAsrModelId={recommendedAsrModelId}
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

      {/* Step 4: Download Selected Bundle + Zoom Auto-Title & Finish */}
      {step === 4 && (
        <section className="card stack">
          <h3 className="card-title">
            <CheckCircle2 size={16} aria-hidden="true" />
            {isJa ? "モデルの取得と録音ルールの確認" : "Download Models & Recording Rules"}
          </h3>

          {asrRuntimeStatus?.state !== "installed" &&
            (selectedProfile === "local_standard" || selectedProfile === "local_light") && (
              <div className="callout warning" role="status">
                <AlertTriangle size={15} aria-hidden="true" />
                <span className="callout-body">{t.onboarding.engineNotReadyNote}</span>
              </div>
            )}

          {targetBundleIds.length > 0 && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div>
                  <strong>
                    {selectedProfile === "local_standard"
                      ? isJa
                        ? "選択中：標準（2B 高精度モデル）"
                        : "Selected: Standard (2B)"
                      : isJa
                        ? "選択中：軽量（Nano 省メモリモデル）"
                        : "Selected: Lightweight (Nano)"}
                  </strong>
                  <div className="muted mono">
                    {targetBundleIds
                      .map((id) =>
                        id === activeBundleAsrId ? `${id} (${activeBundleAsrQuant})` : id
                      )
                      .join(" · ")}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    onDownloadPreset(
                      targetBundleIds,
                      activeBundleAsrId ? { [activeBundleAsrId]: activeBundleAsrQuant } : undefined
                    )
                  }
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
          type="button"
          className="btn"
          disabled={step === 1}
          onClick={() => setStep((s) => Math.max(1, s - 1) as 1 | 2 | 3 | 4)}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          {isJa ? "戻る" : "Back"}
        </button>

        {step < 4 ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setStep((s) => Math.min(4, s + 1) as 1 | 2 | 3 | 4)}
          >
            {isJa ? "次へ" : "Next"}
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={onComplete}>
            <CheckCircle2 size={14} aria-hidden="true" />
            {isJa ? "セットアップを完了して開始" : "Finish Setup"}
          </button>
        )}
      </div>
    </div>
  );
};
