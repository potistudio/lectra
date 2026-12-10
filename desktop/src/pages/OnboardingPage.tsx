import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cpu,
  ExternalLink,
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
import { StorageLocationsCard } from "../components/StorageLocationsCard";
import { OllamaSetupProgress, SummaryEngineCard } from "../components/SummaryEngineCard";
import { useOllamaSetup } from "../hooks/useOllamaSetup";

interface OnboardingPageProps {
  /** Zoom audio can be recorded on this OS (auto start / mic track need it). */
  zoomCaptureSupported: boolean;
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

type Step = 1 | 2 | 3 | 4 | 5;
/** Pulled through Ollama together with the summary LLM (semantic search). */
const OLLAMA_EMBEDDING_MODEL = "qwen3-embedding:0.6b";

export const OnboardingPage: React.FC<OnboardingPageProps> = ({
  locale,
  zoomCaptureSupported,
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
  const [step, setStep] = useState<Step>(1);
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
    { id: 5 as const, label: t.onboarding.step5 },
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

  const activeBundleAsrId =
    selectedProfile === "local_standard"
      ? "cohere-transcribe-2.0"
      : selectedProfile === "local_light"
        ? "cohere-transcribe-2.0-nano"
        : null;
  // "Recording only" downloads nothing; otherwise the ASR model plus, for Ollama summaries,
  // the chosen LLM and the embedding model.
  const targetBundleIds = activeBundleAsrId
    ? [
        activeBundleAsrId,
        ...(settings.summaryEngine === "ollama" ? [settings.defaultLlmModel, OLLAMA_EMBEDDING_MODEL] : []),
      ]
    : [];
  const activeBundleAsrModel = activeBundleAsrId
    ? models.find((m) => m.model_id === activeBundleAsrId) ?? null
    : null;
  const activeBundleAsrQuant = activeBundleAsrId
    ? asrQuantByModel[activeBundleAsrId] ??
      activeBundleAsrModel?.selected_quantization ??
      recommendedQuant
    : recommendedQuant;

  // Ollama models can only be pulled once Ollama runs: install/start it first, then pull them.
  const bundleOllamaIds = targetBundleIds.filter((id) => id !== activeBundleAsrId);
  const pendingOllamaIds = useRef<string[]>([]);
  const ollamaSetup = useOllamaSetup(() => {
    if (pendingOllamaIds.current.length > 0) onDownloadPreset(pendingOllamaIds.current);
    pendingOllamaIds.current = [];
  });
  const needsOllama = bundleOllamaIds.length > 0 && ollamaSetup.status !== null && !ollamaSetup.status.running;
  const startBundle = async () => {
    const quants = activeBundleAsrId ? { [activeBundleAsrId]: activeBundleAsrQuant } : undefined;
    if (needsOllama && ollamaSetup.status?.supported) {
      if (activeBundleAsrId) onDownloadPreset([activeBundleAsrId], quants);
      pendingOllamaIds.current = bundleOllamaIds;
      await ollamaSetup.start();
    } else {
      onDownloadPreset(targetBundleIds, quants);
    }
  };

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
                  {isJa ? "マイク" : "Microphone"}
                </strong>
                <span
                  className={`status-pill ${
                    permissionResult?.status === "granted" || precheck.audio_permission_ok
                      ? "local"
                      : "warning"
                  }`}
                >
                  {permissionResult?.status === "granted" || precheck.audio_permission_ok
                    ? t.onboarding.micGranted
                    : t.onboarding.micUnchecked}
                </span>
              </div>
              {permissionResult && permissionResult.status !== "granted" && (
                <div className="muted">{t.onboarding.micReasons[permissionResult.reason] ?? ""}</div>
              )}
              <div className="row">
                <button className="btn btn-primary btn-sm" onClick={onRequestMicPermission}>
                  <Mic size={13} />
                  {isJa ? "許可する" : "Allow"}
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
                <strong>{isJa ? "システム音声・画面収録" : "System Audio & Screen Recording"}</strong>
                <span className="status-pill">{precheck.platform_label}</span>
              </div>
              <div className="muted">
                {isJa
                  ? "Zoom の音声と会議名の取得に使います。"
                  : "Used to capture Zoom audio and the meeting name."}
              </div>
              <div className="row">
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenPrivacySettings("audio_capture")}
                >
                  <ExternalLink size={12} />
                  {isJa ? "システム音声の設定" : "System Audio Settings"}
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenPrivacySettings("screen_recording")}
                >
                  <ExternalLink size={12} />
                  {isJa ? "画面収録の設定" : "Screen Recording Settings"}
                </button>
              </div>
            </div>
            </>
            )}

            {/* Storage locations (recordings / models), changeable */}
            <StorageLocationsCard locale={locale} />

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
          <h3 className="card-title">
            <Sparkles size={16} aria-hidden="true" />
            {t.onboarding.asrModelTitle}
          </h3>

          <div className="grid-2" style={{ gap: 12 }}>
            {(
              [
                {
                  id: "local_standard" as AiProfile,
                  title: isJa ? "標準" : "Standard",
                  badge: isRecommendedProfile("local_standard")
                    ? t.onboarding.recommendedByEngine
                    : "GPU / RAM 8GB+",
                  desc: t.onboarding.standardDesc,
                  icon: <Sparkles size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />,
                },
                {
                  id: "local_light" as AiProfile,
                  title: isJa ? "軽量" : "Light",
                  badge: isRecommendedProfile("local_light")
                    ? t.onboarding.recommendedByEngine
                    : isJa
                      ? "CPU・省メモリ"
                      : "CPU / Low RAM",
                  desc: t.onboarding.lightDesc,
                  icon: <Cpu size={15} aria-hidden="true" style={{ color: "var(--success)" }} />,
                },
                {
                  id: "recording_only" as AiProfile,
                  title: isJa ? "録音のみ" : "Recording Only",
                  badge: "",
                  desc: isJa ? "文字起こしモデルは後で取得します。" : "Get a transcription model later.",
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
                    {card.badge && <span className={`tag ${recommended ? "accent" : ""}`}>{card.badge}</span>}
                  </div>
                  <div className="muted">{card.desc}</div>
                </button>
              );
            })}
          </div>

          {activeBundleAsrModel && activeBundleAsrModel.available_quantizations.length > 1 && (
            <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
              <strong style={{ fontSize: 13 }}>
                {activeBundleAsrModel.display_name}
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
                  ? "閉じる"
                  : "Close"
                : isJa
                  ? "モデルを個別に選ぶ"
                  : "Pick Models Individually"}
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

      {/* Step 4: Summary engine (Ollama / cloud API / none) */}
      {step === 4 && (
        <section className="card stack">
          <h3 className="card-title">
            <Sparkles size={16} aria-hidden="true" />
            {t.summaryEngine.title}
          </h3>
          <SummaryEngineCard
            locale={locale}
            settings={settings}
            models={models}
            onUpdateSettings={onUpdateSettings}
            onDownloadModel={(id) => onDownloadModel(id)}
          />
        </section>
      )}

      {/* Step 5: Download Selected Bundle + Zoom Auto-Title & Finish */}
      {step === 5 && (
        <section className="card stack">
          <h3 className="card-title">
            <CheckCircle2 size={16} aria-hidden="true" />
            {isJa ? "仕上げ" : "Finish"}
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
                    {selectedProfile === "local_standard" ? (isJa ? "標準" : "Standard") : isJa ? "軽量" : "Light"}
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
                  disabled={ollamaSetup.active}
                  onClick={() => void startBundle()}
                >
                  {isJa ? "まとめて取得" : "Download All"}
                </button>
              </div>
              {needsOllama && ollamaSetup.status && <OllamaSetupProgress locale={locale} setup={ollamaSetup} />}
              {needsOllama && <div className="muted">{t.summaryEngine.bundleNoteOllama}</div>}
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
                    {m.display_name} {isJa ? "動作チェック" : "Check"}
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
                  {isJa ? "Zoom の会議名をタイトルに使う" : "Use the Zoom meeting name as the title"}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.zoomAutoFillTitle}
                onChange={() => onUpdateSettings({ zoomAutoFillTitle: !settings.zoomAutoFillTitle })}
              />
            </label>
            <label className="toggle-row" style={{ cursor: zoomCaptureSupported ? "pointer" : "not-allowed" }}>
              <div>
                <div style={{ fontWeight: 500 }}>{t.zoomAuto.autoStartLabel}</div>
                <div className="muted">
                  {zoomCaptureSupported ? t.zoomAuto.autoStartHint : t.zoomAuto.unsupportedNote}
                </div>
              </div>
              <input
                type="checkbox"
                disabled={!zoomCaptureSupported}
                checked={settings.zoomAutoStart}
                onChange={() =>
                  onUpdateSettings({
                    zoomAutoStart: !settings.zoomAutoStart,
                    autoRecordZoom: !settings.zoomAutoStart,
                  })
                }
              />
            </label>
            <label className="toggle-row" style={{ cursor: zoomCaptureSupported ? "pointer" : "not-allowed" }}>
              <div>
                <div style={{ fontWeight: 500 }}>{t.zoomAuto.micTrackLabel}</div>
                <div className="muted">
                  {zoomCaptureSupported ? t.zoomAuto.micTrackHint : t.zoomAuto.unsupportedNote}
                </div>
              </div>
              <input
                type="checkbox"
                disabled={!zoomCaptureSupported}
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
          onClick={() => setStep((s) => Math.max(1, s - 1) as Step)}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          {isJa ? "戻る" : "Back"}
        </button>

        {step < 5 ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setStep((s) => Math.min(5, s + 1) as Step)}
          >
            {isJa ? "次へ" : "Next"}
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={onComplete}>
            <CheckCircle2 size={14} aria-hidden="true" />
            {isJa ? "完了" : "Done"}
          </button>
        )}
      </div>
    </div>
  );
};
