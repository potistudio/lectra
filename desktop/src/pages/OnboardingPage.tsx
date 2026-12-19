import React, { useEffect, useState } from "react";
import { Banner, Button, Divider, ProgressIndicator, Steps, Switch } from "@serendie/ui";
import {
  AiProfile,
  AsrRuntimeDetection,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  PermissionActionResult,
  PrivacySettingsKind,
  SelfTestResult,
  defaultLlmFor,
} from "../api/client";
import { AsrRuntimePanel } from "../components/AsrRuntimePanel";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { QuantizationSelector } from "../components/QuantizationSelector";
import { Locale, getMessages } from "../i18n";
import { StorageLocationsCard } from "../components/StorageLocationsCard";
import { LlmRuntimeProgress, SummaryEngineCard } from "../components/SummaryEngineCard";
import { useLlmRuntime } from "../hooks/useLlmRuntime";
import { StatusBadge, SymIcon, SymbolName } from "../components/SerendieControls";

interface OnboardingPageProps {
  /** Zoom audio can be recorded on this OS (auto start / mic track need it). */
  zoomCaptureSupported: boolean;
  locale: Locale;
  theme: "light" | "dark";
  precheck: EnvironmentPrecheck;
  models: ModelItem[];
  pendingDownloads: string[];
  startingRuntimeInstall: boolean;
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
  onOpenPrivacySettings: (kind: PrivacySettingsKind) => void;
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

const ONBOARDING_RESUME_KEY = "lectra.onboardingResume.v1";

export interface OnboardingResumeState {
  step: Step;
  reopened?: boolean;
  profileTouched?: boolean;
  asrQuantByModel?: Record<string, string>;
}

export function readOnboardingResumeState(): OnboardingResumeState | null {
  try {
    const raw = window.localStorage.getItem(ONBOARDING_RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnboardingResumeState>;
    const step = parsed.step;
    if (step !== 1 && step !== 2 && step !== 3 && step !== 4 && step !== 5) return null;
    return {
      step,
      reopened: Boolean(parsed.reopened),
      profileTouched: Boolean(parsed.profileTouched),
      asrQuantByModel:
        parsed.asrQuantByModel && typeof parsed.asrQuantByModel === "object"
          ? parsed.asrQuantByModel
          : undefined,
    };
  } catch {
    return null;
  }
}

export function clearOnboardingResumeState(): void {
  try {
    window.localStorage.removeItem(ONBOARDING_RESUME_KEY);
  } catch {
    // Ignore storage errors
  }
}

export const OnboardingPage: React.FC<OnboardingPageProps> = ({
  locale,
  zoomCaptureSupported,
  theme,
  precheck,
  models,
  pendingDownloads,
  startingRuntimeInstall,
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
  const savedResume = readOnboardingResumeState();
  const [step, setStep] = useState<Step>(savedResume?.step ?? 1);
  const [showCustomModels, setShowCustomModels] = useState(false);
  const [profileTouched, setProfileTouched] = useState(Boolean(savedResume?.profileTouched));
  const [asrQuantByModel, setAsrQuantByModel] = useState<Record<string, string>>(
    savedResume?.asrQuantByModel ?? {}
  );
  const [summarySetupActive, setSummarySetupActive] = useState(false);
  const isJa = locale === "ja";
  const t = getMessages(locale);

  // Persist onboarding step so if macOS restarts the app after granting Screen Recording /
  // Accessibility permissions, the wizard resumes cleanly from the exact same step.
  useEffect(() => {
    try {
      const payload: OnboardingResumeState = {
        step,
        reopened: Boolean(onCloseReopen),
        profileTouched,
        asrQuantByModel,
      };
      window.localStorage.setItem(ONBOARDING_RESUME_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }, [step, onCloseReopen, profileTouched, asrQuantByModel]);

  // Re-check macOS permissions automatically when returning from System Settings.
  useEffect(() => {
    if (!precheck.is_macos || step !== 1) return;
    const onFocus = () => onRefreshPrecheck();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [precheck.is_macos, step, onRefreshPrecheck]);

  const selectedProfile: AiProfile = settings.aiProfile;
  const installedCount = models.filter((m) => m.state === "installed").length;
  const recommendedQuant = asrRuntimeDetection?.recommended_quantization ?? "q8_0";

  // Keep local profile aligned with the installed/detected engine until the user picks manually.
  useEffect(() => {
    if (profileTouched || !recommendedAsrModelId) return;
    const isNano = recommendedAsrModelId === "cohere-transcribe-2.0-nano";
    const expectedProfile: AiProfile = isNano ? "local_light" : "local_standard";
    const expectedAsr = isNano ? "cohere-transcribe-2.0-nano" : "cohere-transcribe-2.0";
    const expectedLlm = defaultLlmFor(isNano);
    if (settings.aiProfile !== expectedProfile || settings.defaultAsrModel !== expectedAsr) {
      onUpdateSettings({
        aiProfile: expectedProfile,
        defaultAsrModel: expectedAsr,
        defaultLlmModel: expectedLlm,
      });
    }
  }, [
    profileTouched,
    recommendedAsrModelId,
    settings.aiProfile,
    settings.defaultAsrModel,
    onUpdateSettings,
  ]);

  const stepItems = [
    { title: precheck.is_macos ? t.onboarding.step1 : t.onboarding.step1NoPermissions },
    { title: t.onboarding.step2 },
    { title: t.onboarding.step3 },
    { title: t.onboarding.step4 },
    { title: t.onboarding.step5 },
  ];

  const selectProfile = (profile: AiProfile) => {
    setProfileTouched(true);
    if (profile === "local_standard") {
      onUpdateSettings({
        aiProfile: profile,
        defaultAsrModel: "cohere-transcribe-2.0",
        defaultLlmModel: defaultLlmFor(false),
      });
    } else if (profile === "local_light") {
      onUpdateSettings({
        aiProfile: profile,
        defaultAsrModel: "cohere-transcribe-2.0-nano",
        defaultLlmModel: defaultLlmFor(true),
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

  const targetBundleIds = activeBundleAsrId
    ? [
        ...new Set([activeBundleAsrId, settings.liveAsrModel]),
        ...(settings.summaryEngine === "builtin" ? [settings.defaultLlmModel] : []),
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

  const llmRuntime = useLlmRuntime();
  const needsLlmRuntime = !!activeBundleAsrId && settings.summaryEngine === "builtin" &&
    llmRuntime.status?.supported !== false;
  const runtimeState = asrRuntimeStatus?.state;
  const downloadsActive = startingRuntimeInstall || runningRuntimeSelfTest ||
    runtimeState === "downloading" || runtimeState === "verifying" || runtimeState === "extracting" ||
    summarySetupActive || llmRuntime.active || pendingDownloads.length > 0 ||
    models.some((model) => model.state === "downloading" || model.state === "verifying");
  const bundleReady = targetBundleIds.every((id) => {
    const model = models.find((item) => item.model_id === id);
    return model?.state === "installed" &&
      (id !== activeBundleAsrId || model.selected_quantization === activeBundleAsrQuant);
  });
  const finishReady = bundleReady && (!activeBundleAsrId || runtimeState === "installed") &&
    (!needsLlmRuntime || llmRuntime.installed);
  const startBundle = async () => {
    const quants = activeBundleAsrId ? { [activeBundleAsrId]: activeBundleAsrQuant } : undefined;
    if (needsLlmRuntime && !llmRuntime.installed) void llmRuntime.start();
    onDownloadPreset(targetBundleIds, quants);
  };

  const isRecommendedProfile = (id: AiProfile): boolean => {
    if (!recommendedAsrModelId) return id === "local_standard";
    if (recommendedAsrModelId === "cohere-transcribe-2.0-nano") return id === "local_light";
    return id === "local_standard";
  };

  const profileCards: {
    id: AiProfile;
    title: string;
    badge: string;
    desc: string;
    icon: SymbolName;
    iconTone: string;
  }[] = [
    {
      id: "local_standard",
      title: isJa ? "標準" : "Standard",
      badge: isRecommendedProfile("local_standard")
        ? t.onboarding.recommendedByEngine
        : "GPU / RAM 8GB+",
      desc: t.onboarding.standardDesc,
      icon: "star",
      iconTone: "sd-icon-primary",
    },
    {
      id: "local_light",
      title: isJa ? "軽量" : "Light",
      badge: isRecommendedProfile("local_light")
        ? t.onboarding.recommendedByEngine
        : isJa
          ? "CPU・省メモリ"
          : "CPU / Low RAM",
      desc: t.onboarding.lightDesc,
      icon: "cpu",
      iconTone: "sd-icon-positive",
    },
    {
      id: "recording_only",
      title: isJa ? "録音のみ" : "Recording Only",
      badge: "",
      desc: isJa ? "文字起こしモデルは後で取得します。" : "Get a transcription model later.",
      icon: "mic",
      iconTone: "sd-icon-muted",
    },
  ];

  return (
    <div className="stack">
      {/* Stepper Header: only allow going BACK to completed steps, never skipping forward */}
      <section className="card stack">
        <div className="row-between">
          <h2 className="page-heading">{t.onboarding.title}</h2>
          {onCloseReopen && (
            <Button styleType="outlined" size="small" disabled={downloadsActive} onClick={onCloseReopen}>
              {t.onboarding.backToApp}
            </Button>
          )}
        </div>

        <Steps
          items={stepItems}
          direction="horizontal"
          type="default"
          step={step - 1}
          onStepChange={(details) => {
            const targetStep = (details.step + 1) as Step;
            if (targetStep < step && !(step === 4 && summarySetupActive)) {
              setStep(targetStep);
            }
          }}
        />
      </section>

      {/* Step 1: Language/Theme + Environment & Native Permission Request */}
      {step === 1 && (
        <section className="card stack">
          <div className="row-between">
            <h3 className="card-title">
              <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
              {precheck.is_macos
                ? t.onboarding.envCheckTitle
                : t.onboarding.envCheckTitleNoPermissions}
            </h3>
            {precheck.is_macos && (
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="refresh" size="xs" />}
                onClick={onRefreshPrecheck}
              >
                {isJa ? "再チェック" : "Re-check"}
              </Button>
            )}
          </div>

          {precheck.is_macos && (
            <Banner
              type="information"
              title={isJa ? "macOS の権限について" : "macOS Permissions"}
              description={
                isJa
                  ? "権限を許可する際に macOS から「終了して再度開く」を求められても、再起動後はこの画面からそのまま再開できます。"
                  : "If macOS asks to Quit & Reopen after granting a permission, setup will automatically resume from this step."
              }
            />
          )}

          <div className="grid-2">
            {precheck.is_macos && (
              <>
                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="mic" size="sm" className="sd-icon-primary" />
                      {isJa ? "マイク" : "Microphone"}
                    </span>
                    <StatusBadge
                      tone={
                        permissionResult?.status === "granted" || precheck.audio_permission_ok
                          ? "positive"
                          : "notice"
                      }
                      size="small"
                    >
                      {permissionResult?.status === "granted" || precheck.audio_permission_ok
                        ? t.onboarding.micGranted
                        : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  {permissionResult && permissionResult.status !== "granted" && (
                    <div className="muted">
                      {t.onboarding.micReasons[permissionResult.reason] ?? ""}
                    </div>
                  )}
                  <div className="row">
                    <Button
                      styleType="filled"
                      size="small"
                      leftIcon={<SymIcon name="mic" size="xs" />}
                      onClick={onRequestMicPermission}
                    >
                      {isJa ? "許可する" : "Allow"}
                    </Button>
                    <Button
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="external-link" size="xs" />}
                      onClick={() => onOpenPrivacySettings("microphone")}
                    >
                      {isJa ? "システム設定を開く" : "Open System Settings"}
                    </Button>
                  </div>
                </div>

                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="section-label">
                      {isJa ? "システム音声・画面収録" : "System Audio & Screen Recording"}
                    </span>
                    <StatusBadge
                      tone={precheck.screen_recording_permission_ok ? "positive" : "notice"}
                      size="small"
                    >
                      {precheck.screen_recording_permission_ok
                        ? t.onboarding.micGranted
                        : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {isJa
                      ? "Zoom の音声と会議名の取得に使います。"
                      : "Used to capture Zoom audio and the meeting name."}
                  </div>
                  <div className="row">
                    <Button
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="external-link" size="xs" />}
                      onClick={() => onOpenPrivacySettings("audio_capture")}
                    >
                      {isJa ? "システム音声の設定" : "System Audio Settings"}
                    </Button>
                    <Button
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="external-link" size="xs" />}
                      onClick={() => onOpenPrivacySettings("screen_recording")}
                    >
                      {isJa ? "画面収録の設定" : "Screen Recording Settings"}
                    </Button>
                  </div>
                </div>

                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                      {isJa ? "アクセシビリティ（Zoom 自動参加）" : "Accessibility (Zoom Auto-Join)"}
                    </span>
                    <StatusBadge
                      tone={precheck.accessibility_permission_ok ? "positive" : "notice"}
                      size="small"
                    >
                      {precheck.accessibility_permission_ok
                        ? t.onboarding.micGranted
                        : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {isJa
                      ? "Zoom の参加確認画面を自動で進めるために使います。"
                      : "Used to automatically confirm Zoom pre-join dialogs."}
                  </div>
                  <div className="row">
                    <Button
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="external-link" size="xs" />}
                      onClick={() => onOpenPrivacySettings("accessibility")}
                    >
                      {isJa ? "アクセシビリティ設定を開く" : "Open Accessibility Settings"}
                    </Button>
                  </div>
                </div>
              </>
            )}

            <StorageLocationsCard locale={locale} />

            <div className="card-subtle stack-sm">
              <div className="section-label">{isJa ? "表示設定" : "Appearance"}</div>
              <div className="row-between">
                <div className="row">
                  <Button
                    styleType={locale === "ja" ? "filled" : "outlined"}
                    size="small"
                    onClick={() => onChangeLocale("ja")}
                  >
                    日本語
                  </Button>
                  <Button
                    styleType={locale === "en" ? "filled" : "outlined"}
                    size="small"
                    onClick={() => onChangeLocale("en")}
                  >
                    English
                  </Button>
                </div>
                <div className="row">
                  <Button
                    styleType={theme === "light" ? "filled" : "outlined"}
                    size="small"
                    onClick={() => onChangeTheme("light")}
                  >
                    Light
                  </Button>
                  <Button
                    styleType={theme === "dark" ? "filled" : "outlined"}
                    size="small"
                    onClick={() => onChangeTheme("dark")}
                  >
                    Dark
                  </Button>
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

      {/* Step 3: Profile Selection + ASR Quantization + Custom Model Picker */}
      {step === 3 && (
        <section className="card stack">
          <h3 className="card-title">
            <SymIcon name="star" size="sm" className="sd-icon-primary" />
            {t.onboarding.asrModelTitle}
          </h3>

          <div className="grid-3">
            {profileCards.map((card) => {
              const active = selectedProfile === card.id;
              const recommended = isRecommendedProfile(card.id);
              return (
                <button
                  key={card.id}
                  type="button"
                  aria-pressed={active}
                  className={`card-interactive stack-xs${active ? " selected" : ""}`}
                  onClick={() => selectProfile(card.id)}
                >
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name={card.icon} size="sm" className={card.iconTone} />
                      {card.title}
                    </span>
                    {card.badge && (
                      <StatusBadge tone={recommended ? "primary" : "neutral"} size="small">
                        {card.badge}
                      </StatusBadge>
                    )}
                  </div>
                  <div className="muted">{card.desc}</div>
                </button>
              );
            })}
          </div>

          {activeBundleAsrModel && activeBundleAsrModel.available_quantizations.length > 1 && (
            <div className="card-subtle stack-sm">
              <strong className="section-label">{activeBundleAsrModel.display_name}</strong>
              <QuantizationSelector
                locale={locale}
                modelId={`onboarding-${activeBundleAsrModel.model_id}`}
                options={activeBundleAsrModel.available_quantizations}
                value={activeBundleAsrQuant}
                onChange={(quantId) =>
                  setAsrQuantByModel((prev) => ({
                    ...prev,
                    [activeBundleAsrModel.model_id]: quantId,
                  }))
                }
              />
            </div>
          )}

          <Divider color="light" />

          <div>
            <Button
              type="button"
              styleType="outlined"
              size="small"
              aria-expanded={showCustomModels}
              leftIcon={<SymIcon name="slider-horizontal" size="xs" />}
              onClick={() => {
                setShowCustomModels((v) => !v);
                if (!showCustomModels) {
                  setProfileTouched(true);
                  onUpdateSettings({ aiProfile: "custom" });
                }
              }}
            >
              {showCustomModels
                ? isJa
                  ? "閉じる"
                  : "Close"
                : isJa
                  ? "モデルを個別に選ぶ"
                  : "Pick Models Individually"}
            </Button>
          </div>

          {showCustomModels && (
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
          )}
        </section>
      )}

      {/* Step 4: Summary engine */}
      {step === 4 && (
        <section className="card stack">
          <h3 className="card-title">
            <SymIcon name="star" size="sm" className="sd-icon-primary" />
            {t.summaryEngine.title}
          </h3>
          <SummaryEngineCard
            locale={locale}
            settings={settings}
            models={models}
            onUpdateSettings={onUpdateSettings}
            onDownloadModel={(id) => onDownloadModel(id)}
            onSetupActiveChange={setSummarySetupActive}
          />
        </section>
      )}

      {/* Step 5: Download Selected Bundle + Zoom Auto-Title & Finish */}
      {step === 5 && (
        <section className="card stack">
          <h3 className="card-title">
            <SymIcon name="check-circle" size="sm" className="sd-icon-positive" />
            {isJa ? "仕上げ" : "Finish"}
          </h3>

          {asrRuntimeStatus?.state !== "installed" &&
            (selectedProfile === "local_standard" || selectedProfile === "local_light") && (
              <Banner
                type="warning"
                title={isJa ? "音声認識エンジン未導入" : "ASR Engine Not Ready"}
                description={t.onboarding.engineNotReadyNote}
              />
            )}

          {targetBundleIds.length > 0 && (
            <div className="card-subtle stack-sm">
              <div className="row-between">
                <div className="stack-xs">
                  <strong className="section-label">
                    {selectedProfile === "local_standard"
                      ? isJa
                        ? "標準"
                        : "Standard"
                      : isJa
                        ? "軽量"
                        : "Light"}
                  </strong>
                </div>
                <Button
                  type="button"
                  styleType="filled"
                  size="small"
                  disabled={downloadsActive || (bundleReady && (!needsLlmRuntime || llmRuntime.installed))}
                  leftIcon={<SymIcon name="download" size="xs" />}
                  onClick={() => void startBundle()}
                >
                  {downloadsActive ? t.onboarding.downloadsInProgress : t.onboarding.downloadBundle}
                </Button>
              </div>
              <ul className="stack-sm bundle-downloads">
                {targetBundleIds.map((id) => {
                  const model = models.find((item) => item.model_id === id);
                  const starting = pendingDownloads.includes(id);
                  const downloading = model?.state === "downloading";
                  const percent = Math.round((model?.progress ?? 0) * 100);
                  const state = id === activeBundleAsrId && model?.state === "installed" &&
                    model.selected_quantization !== activeBundleAsrQuant ? "not_installed" : model?.state;
                  const name = model?.display_name ?? id;
                  return (
                    <li key={id} className="stack-xs">
                      <div className="row-between">
                        <span>
                          {name}{id === activeBundleAsrId ? ` (${activeBundleAsrQuant})` : ""}
                          {id === settings.liveAsrModel && id !== activeBundleAsrId && ` · ${t.liveRecording.title}`}
                        </span>
                        <span className="muted tabular-nums">
                          {starting ? t.onboarding.downloadStarting : t.models.states[state ?? "not_installed"]}
                          {downloading && !starting ? ` ${percent}%` : ""}
                        </span>
                      </div>
                      {(starting || downloading || state === "verifying") && (
                        <ProgressIndicator type="linear" size="small" value={downloading && !starting ? percent : undefined}
                          max={100} className="sd-progress-full" aria-label={t.models.progressAriaLabel.replace("{name}", name)} />
                      )}
                      {model?.error && <div className="muted">{model.error}</div>}
                    </li>
                  );
                })}
              </ul>
              {needsLlmRuntime && !llmRuntime.installed && (
                <>
                  <LlmRuntimeProgress locale={locale} runtime={llmRuntime} />
                  <div className="muted">{t.summaryEngine.bundleNoteBuiltin}</div>
                </>
              )}
            </div>
          )}

          {installedCount > 0 && (
            <div className="row">
              {models
                .filter((m) => m.state === "installed")
                .map((m) => (
                  <Button
                    key={m.model_id}
                    styleType="outlined"
                    size="small"
                    disabled={testingModelId === m.model_id}
                    leftIcon={<SymIcon name="play-circle" size="xs" />}
                    onClick={() => onSelfTestModel(m.model_id)}
                  >
                    {m.display_name} {isJa ? "動作チェック" : "Check"}
                  </Button>
                ))}
            </div>
          )}

          {Object.entries(selfTestByModel).map(([modelId, res]) =>
            res ? (
              <div key={modelId} className="row">
                <StatusBadge
                  tone={res.ok ? "positive" : "notice"}
                  icon="check-shield"
                  tabular
                >
                  {modelId}: {res.message} ({res.elapsed_ms} ms)
                </StatusBadge>
              </div>
            ) : null
          )}

          <Divider color="light" />

          <div>
            <div className="switch-row">
              <Switch
                label={
                  isJa ? "Zoom の会議名をタイトルに使う" : "Use the Zoom meeting name as the title"
                }
                checked={settings.zoomAutoFillTitle}
                onCheckedChange={(details) =>
                  onUpdateSettings({ zoomAutoFillTitle: details.checked })
                }
              />
            </div>
            <div className="switch-row">
              <Switch
                label={t.zoomAuto.autoStartLabel}
                helperText={zoomCaptureSupported ? undefined : t.zoomAuto.unsupportedNote}
                disabled={!zoomCaptureSupported}
                checked={settings.zoomAutoStart}
                onCheckedChange={(details) =>
                  onUpdateSettings({
                    zoomAutoStart: details.checked,
                    autoRecordZoom: details.checked,
                  })
                }
              />
            </div>
            <div className="switch-row">
              <Switch
                label={t.zoomAuto.autoStopLabel}
                helperText={
                  zoomCaptureSupported ? t.zoomAuto.autoStopHint : t.zoomAuto.unsupportedNote
                }
                disabled={!zoomCaptureSupported || !settings.zoomAutoStart}
                checked={settings.zoomAutoStop}
                onCheckedChange={(details) =>
                  onUpdateSettings({ zoomAutoStop: details.checked })
                }
              />
            </div>
            <div className="switch-row">
              <Switch
                label={t.zoomAuto.micTrackLabel}
                helperText={
                  zoomCaptureSupported ? t.zoomAuto.micTrackHint : t.zoomAuto.unsupportedNote
                }
                disabled={!zoomCaptureSupported}
                checked={settings.captureMic}
                onCheckedChange={(details) => onUpdateSettings({ captureMic: details.checked })}
              />
            </div>
          </div>
        </section>
      )}

      {/* Footer Navigation */}
      {(downloadsActive || (step === 5 && !bundleReady)) && (
        <p className="muted" role="status">
          {downloadsActive ? t.onboarding.downloadWait : t.onboarding.downloadRequired}
        </p>
      )}
      <div className="row-between">
        <Button
          type="button"
          styleType="outlined"
          size="small"
          disabled={step === 1 || (step === 4 && summarySetupActive)}
          leftIcon={<SymIcon name="arrow-left" size="xs" />}
          onClick={() => setStep((s) => Math.max(1, s - 1) as Step)}
        >
          {isJa ? "戻る" : "Back"}
        </Button>

        {step < 5 ? (
          <Button
            type="button"
            styleType="filled"
            size="medium"
            disabled={downloadsActive}
            rightIcon={<SymIcon name="arrow-right" size="sm" />}
            onClick={() => setStep((s) => Math.min(5, s + 1) as Step)}
          >
            {isJa ? "次へ" : "Next"}
          </Button>
        ) : (
          <Button
            type="button"
            styleType="filled"
            size="medium"
            disabled={downloadsActive || !finishReady}
            leftIcon={<SymIcon name="check-circle" size="sm" />}
            onClick={onComplete}
          >
            {isJa ? "完了" : "Done"}
          </Button>
        )}
      </div>
    </div>
  );
};
