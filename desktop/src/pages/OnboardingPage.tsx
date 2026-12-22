import { PythonRuntimeRow, usePythonRuntime } from "../components/PythonRuntimeRow";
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
  desktopApi,
} from "../api/client";
import { AsrRuntimePanel } from "../components/AsrRuntimePanel";
import { QuantizationSelector, formatDownloadBytes } from "../components/QuantizationSelector";
import { Locale, getMessages } from "../i18n";
import { StorageLocationsCard } from "../components/StorageLocationsCard";
import { LlmRuntimeProgress, SummaryEngineCard } from "../components/SummaryEngineCard";
import { useLlmRuntime } from "../hooks/useLlmRuntime";
import { SerendieSelect, StatusBadge, SymIcon, SymbolName } from "../components/SerendieControls";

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
  permissionResults: Partial<Record<PrivacySettingsKind, PermissionActionResult>>;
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
  onRequestAudioCapturePermission: () => void;
  onRequestScreenRecordingPermission: () => void;
  onRequestAccessibilityPermission: () => void;
  onOpenPrivacySettings: (kind: PrivacySettingsKind) => void;
  onDownloadPreset: (modelIds: string[], quantizations?: Record<string, string>) => void;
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
  asrQuantByModel?: Record<string, string>;
  llmQuantByModel?: Record<string, string>;
  selectedAsrVariant?: AsrRuntimeVariant | null;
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
      asrQuantByModel:
        parsed.asrQuantByModel && typeof parsed.asrQuantByModel === "object"
          ? parsed.asrQuantByModel
          : undefined,
      llmQuantByModel:
        parsed.llmQuantByModel && typeof parsed.llmQuantByModel === "object"
          ? parsed.llmQuantByModel
          : undefined,
      selectedAsrVariant:
        typeof parsed.selectedAsrVariant === "string"
          ? (parsed.selectedAsrVariant as AsrRuntimeVariant)
          : null,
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
  permissionResults,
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
  onRequestAudioCapturePermission,
  onRequestScreenRecordingPermission,
  onRequestAccessibilityPermission,
  onOpenPrivacySettings,
  onDownloadPreset,
  onSelfTestModel,
  onUpdateSettings,
  onComplete,
  onCloseReopen,
}) => {
  const savedResume = readOnboardingResumeState();
  const [step, setStep] = useState<Step>(
    savedResume?.step === 4 && settings.aiProfile === "recording_only" ? 5 : savedResume?.step ?? 1
  );
  const [asrQuantByModel, setAsrQuantByModel] = useState<Record<string, string>>(
    savedResume?.asrQuantByModel ?? {}
  );
  const [llmQuantByModel, setLlmQuantByModel] = useState<Record<string, string>>(
    savedResume?.llmQuantByModel ?? {}
  );
  const [selectedAsrVariant, setSelectedAsrVariant] = useState<AsrRuntimeVariant | null>(
    savedResume?.selectedAsrVariant ?? null
  );
  const [requestedPerms, setRequestedPerms] = useState<Partial<Record<PrivacySettingsKind, boolean>>>({});
  const isJa = locale === "ja";
  const t = getMessages(locale);

  useEffect(() => {
    if (!asrRuntimeDetection) return;
    setSelectedAsrVariant((prev) => {
      if (prev && asrRuntimeDetection.variants.some((v) => v.variant === prev)) return prev;
      return asrRuntimeDetection.variant;
    });
  }, [asrRuntimeDetection]);

  // Persist onboarding step so if macOS restarts the app after granting Screen Recording /
  // Accessibility permissions, the wizard resumes cleanly from the exact same step.
  useEffect(() => {
    try {
      const payload: OnboardingResumeState = {
        step,
        reopened: Boolean(onCloseReopen),
        asrQuantByModel,
        llmQuantByModel,
        selectedAsrVariant,
      };
      window.localStorage.setItem(ONBOARDING_RESUME_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }, [step, onCloseReopen, asrQuantByModel, llmQuantByModel, selectedAsrVariant]);

  // Re-check macOS permissions automatically when returning from System Settings.
  useEffect(() => {
    if (!precheck.is_macos || step !== 1) return;
    const onFocus = () => onRefreshPrecheck();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [precheck.is_macos, step, onRefreshPrecheck]);

  const recordingOnly = settings.aiProfile === "recording_only";
  const selectedProfile = recordingOnly
    ? "recording_only"
    : settings.defaultAsrModel === "cohere-transcribe-2.0-nano"
      ? "local_light"
      : "local_standard";
  const installedCount = models.filter((m) => m.state === "installed").length;
  const recommendedQuant = asrRuntimeDetection?.recommended_quantization ?? "q8_0";

  const stepItems = [
    { title: t.onboarding.step1 },
    { title: t.onboarding.step2 },
    { title: t.onboarding.step3 },
    { title: t.onboarding.step4 },
    { title: t.onboarding.step5 },
  ];

  const selectProfile = (profile: AiProfile) => {
    if (profile === "recording_only") {
      onUpdateSettings({
        aiProfile: profile,
        liveTranscriptionEnabled: false,
        autoTranscribeAfterRecording: false,
        autoTranscribeOnImport: false,
      });
      return;
    }
    onUpdateSettings({
      aiProfile: profile,
      defaultAsrModel: profile === "local_light" ? "cohere-transcribe-2.0-nano" : "cohere-transcribe-2.0",
      liveTranscriptionEnabled: true,
      autoTranscribeAfterRecording: true,
      autoTranscribeOnImport: true,
    });
  };

  const activeBundleAsrId = recordingOnly ? null : settings.defaultAsrModel;
  const needsWorker = !recordingOnly && settings.summaryEngine !== "none";
  const needsLlmRuntime = !recordingOnly && settings.summaryEngine === "builtin";
  const activeLlmId = needsLlmRuntime ? settings.defaultLlmModel : null;
  const targetBundleIds = activeBundleAsrId
    ? [...new Set([activeBundleAsrId, settings.liveAsrModel, ...(activeLlmId ? [activeLlmId] : [])])]
    : [];
  const activeBundleAsrModel = activeBundleAsrId
    ? models.find((m) => m.model_id === activeBundleAsrId) ?? null
    : null;
  const activeBundleAsrQuant = activeBundleAsrId
    ? asrQuantByModel[activeBundleAsrId] ??
      activeBundleAsrModel?.selected_quantization ??
      recommendedQuant
    : recommendedQuant;

  const activeLlmModel = activeLlmId
    ? models.find((m) => m.model_id === activeLlmId) ?? null
    : null;
  const activeLlmQuant = activeLlmId
    ? llmQuantByModel[activeLlmId] ??
      activeLlmModel?.selected_quantization ??
      activeLlmModel?.available_quantizations.find((q) => q.is_default)?.id ??
      "q4_k_m"
    : "q4_k_m";

  const liveAsrModelObj = models.find((m) => m.model_id === settings.liveAsrModel) ?? null;

  const llmRuntime = useLlmRuntime();
  const worker = usePythonRuntime();
  const needsCloudKey = !recordingOnly && settings.summaryEngine === "cloud";
  const [cloudReady, setCloudReady] = useState<boolean>();
  const [cloudError, setCloudError] = useState("");
  useEffect(() => {
    setCloudReady(undefined);
    setCloudError("");
    if (step !== 5 || !needsCloudKey) return;
    let active = true;
    void desktopApi
      .listCloudApiKeys()
      .then((keys) => {
        if (active) setCloudReady(keys.some((key) => key.provider === settings.cloudProvider && key.configured));
      })
      .catch((error) => {
        if (active) setCloudError(String(error));
      });
    return () => {
      active = false;
    };
  }, [step, needsCloudKey, settings.cloudProvider]);

  const cloudMissing =
    needsCloudKey &&
    (!cloudReady ||
      !settings.cloudModelId.trim() ||
      (settings.cloudProvider === "custom" && !settings.cloudBaseUrl.trim()));
  const runtimeState = asrRuntimeStatus?.state;
  const effectiveAsrVariant = selectedAsrVariant ?? asrRuntimeDetection?.variant ?? null;
  const runtimeMatchesSelected =
    runtimeState === "installed" &&
    (!effectiveAsrVariant || !asrRuntimeStatus?.variant || asrRuntimeStatus.variant === effectiveAsrVariant);

  const downloadsActive =
    worker.stage !== undefined ||
    startingRuntimeInstall ||
    runningRuntimeSelfTest ||
    runtimeState === "downloading" ||
    runtimeState === "verifying" ||
    runtimeState === "extracting" ||
    llmRuntime.active ||
    pendingDownloads.length > 0 ||
    models.some((model) => model.state === "downloading" || model.state === "verifying");

  const expectedQuantFor = (id: string): string | undefined => {
    if (id === activeBundleAsrId) return activeBundleAsrQuant;
    if (id === activeLlmId) return activeLlmQuant;
    return undefined;
  };

  const bundleReady = targetBundleIds.every((id) => {
    const model = models.find((item) => item.model_id === id);
    const expectedQuant = expectedQuantFor(id);
    return (
      model?.state === "installed" &&
      (!expectedQuant || model.selected_quantization === expectedQuant)
    );
  });
  const downloadsReady =
    bundleReady &&
    (!activeBundleAsrId || runtimeMatchesSelected) &&
    (!needsWorker || worker.ready === true) &&
    (!needsLlmRuntime || llmRuntime.installed);
  const finishReady = downloadsReady && !cloudMissing;
  const cannotInstall =
    (needsWorker && worker.ready === undefined) ||
    (needsLlmRuntime && llmRuntime.status?.supported === false);

  const startBundle = () => {
    const quants: Record<string, string> = {};
    if (activeBundleAsrId) quants[activeBundleAsrId] = activeBundleAsrQuant;
    if (activeLlmId) quants[activeLlmId] = activeLlmQuant;
    if (activeBundleAsrId && !runtimeMatchesSelected) {
      onInstallAsrRuntime(effectiveAsrVariant ?? undefined);
    }
    if (needsWorker && !worker.ready) void worker.install();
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
      title: "Cohere Transcribe 2.0",
      badge: isRecommendedProfile("local_standard")
        ? t.onboarding.recommendedByEngine
        : "2B · GPU",
      desc: t.onboarding.standardDesc,
      icon: "star",
      iconTone: "sd-icon-primary",
    },
    {
      id: "local_light",
      title: "Cohere Transcribe 2.0 Nano",
      badge: isRecommendedProfile("local_light")
        ? t.onboarding.recommendedByEngine
        : isJa
          ? "450M · 軽量"
          : "450M · Light",
      desc: t.onboarding.lightDesc,
      icon: "cpu",
      iconTone: "sd-icon-positive",
    },
    {
      id: "recording_only",
      title: isJa ? "録音のみ" : "Recording Only",
      badge: "",
      desc: t.onboarding.recordingOnlyHint,
      icon: "mic",
      iconTone: "sd-icon-muted",
    },
  ];

  // macOS permission card helper:
  // - If already granted: hide the "Allow" button; show Settings jump only if user triggered it here.
  // - Before clicking "Allow": show ONLY the "Allow" native dialog button (no Settings jump clutter).
  // - After clicking "Allow": reveal the matching System Settings jump button.
  const triggerPermission = (kind: PrivacySettingsKind, fn: () => void) => {
    setRequestedPerms((prev) => ({ ...prev, [kind]: true }));
    fn();
  };

  const micRes = permissionResults.microphone;
  const micGranted = precheck.audio_permission_ok || micRes?.status === "granted";
  const micInteracted = Boolean(requestedPerms.microphone || micRes);

  const audioCapRes = permissionResults.audio_capture;
  const audioCapGranted = precheck.audio_capture_permission_ok || audioCapRes?.status === "granted";
  const audioCapInteracted = Boolean(requestedPerms.audio_capture || audioCapRes);

  const screenRes = permissionResults.screen_recording;
  const screenGranted = precheck.screen_recording_permission_ok || screenRes?.status === "granted";
  const screenInteracted = Boolean(requestedPerms.screen_recording || screenRes);

  const accessRes = permissionResults.accessibility;
  const accessGranted = precheck.accessibility_permission_ok || accessRes?.status === "granted";
  const accessInteracted = Boolean(requestedPerms.accessibility || accessRes);

  const asrRuntimeBusy =
    runtimeState === "downloading" || runtimeState === "verifying" || runtimeState === "extracting";
  const asrRuntimePct = Math.min(100, Math.max(0, Math.round((asrRuntimeStatus?.progress ?? 0) * 100)));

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
            if (targetStep < step && !downloadsActive && !(recordingOnly && targetStep === 4)) {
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
              {t.onboarding.envCheckTitle}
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
                  ? "各「許可する」ボタンを押すと macOS の確認ダイアログが表示されます。権限変更時に「終了して再度開く」を求められても、再起動後はこの画面から再開できます。"
                  : "Click \"Allow\" to open macOS's native permission dialog. If macOS asks to Quit & Reopen, setup automatically resumes from this step."
              }
            />
          )}

          <div className="grid-2">
            {precheck.is_macos && (
              <>
                {/* 1. Microphone */}
                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="mic" size="sm" className="sd-icon-primary" />
                      {isJa ? "マイク" : "Microphone"}
                    </span>
                    <StatusBadge tone={micGranted ? "positive" : "notice"} size="small">
                      {micGranted ? t.onboarding.micGranted : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {micRes && !micGranted
                      ? t.onboarding.micReasons[micRes.reason] ?? ""
                      : isJa
                        ? "対面講義の録音や自分の声の同時録音に使います。"
                        : "Used for in-person lecture recording and your own voice track."}
                  </div>
                  {(!micGranted || micInteracted) && (
                    <div className="row">
                      {!micGranted && (
                        <Button
                          styleType="filled"
                          size="small"
                          leftIcon={<SymIcon name="mic" size="xs" />}
                          onClick={() => triggerPermission("microphone", onRequestMicPermission)}
                        >
                          {isJa ? "許可する" : "Allow"}
                        </Button>
                      )}
                      {micInteracted && (
                        <Button
                          styleType="outlined"
                          size="small"
                          leftIcon={<SymIcon name="external-link" size="xs" />}
                          onClick={() => onOpenPrivacySettings("microphone")}
                        >
                          {isJa ? "システム設定を開く" : "Open System Settings"}
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {/* 2. System Audio Recording (Zoom Audio Tap) */}
                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="volume-high" size="sm" className="sd-icon-primary" />
                      {isJa ? "システム音声（Zoom 録音）" : "System Audio (Zoom Capture)"}
                    </span>
                    <StatusBadge
                      tone={audioCapGranted ? "positive" : audioCapInteracted ? "primary" : "notice"}
                      size="small"
                    >
                      {audioCapGranted
                        ? t.onboarding.micGranted
                        : audioCapInteracted
                          ? isJa
                            ? "確認済み"
                            : "Requested"
                          : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {audioCapRes
                      ? t.onboarding.audioCaptureReasons[audioCapRes.reason] ?? ""
                      : isJa
                        ? "Zoom の講義音声だけを取り込むために使います（macOS 14.2+）。"
                        : "Used to capture only Zoom lecture audio (macOS 14.2+)."}
                  </div>
                  <div className="row">
                    {!audioCapGranted && (
                      <Button
                        styleType="filled"
                        size="small"
                        leftIcon={<SymIcon name="volume-high" size="xs" />}
                        onClick={() =>
                          triggerPermission("audio_capture", onRequestAudioCapturePermission)
                        }
                      >
                        {isJa ? "許可する" : "Allow"}
                      </Button>
                    )}
                    {audioCapInteracted && (
                      <Button
                        styleType="outlined"
                        size="small"
                        leftIcon={<SymIcon name="external-link" size="xs" />}
                        onClick={() => onOpenPrivacySettings("audio_capture")}
                      >
                        {isJa ? "システム音声の設定" : "System Audio Settings"}
                      </Button>
                    )}
                  </div>
                </div>

                {/* 3. Screen Recording (Zoom Window Title Detection) */}
                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="video" size="sm" className="sd-icon-primary" />
                      {isJa ? "画面収録（Zoom 会議名）" : "Screen Recording (Zoom Title)"}
                    </span>
                    <StatusBadge tone={screenGranted ? "positive" : "notice"} size="small">
                      {screenGranted ? t.onboarding.micGranted : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {screenRes && !screenGranted
                      ? t.onboarding.screenRecordingReasons[screenRes.reason] ?? ""
                      : isJa
                        ? "Zoom の会議名を読み取って自動タイトル入力・自動録音に使います（画面録画は行いません）。"
                        : "Reads Zoom window titles for auto-titling and auto-recording (never records screen video)."}
                  </div>
                  {(!screenGranted || screenInteracted) && (
                    <div className="row">
                      {!screenGranted && (
                        <Button
                          styleType="filled"
                          size="small"
                          leftIcon={<SymIcon name="video" size="xs" />}
                          onClick={() =>
                            triggerPermission("screen_recording", onRequestScreenRecordingPermission)
                          }
                        >
                          {isJa ? "許可する" : "Allow"}
                        </Button>
                      )}
                      {screenInteracted && (
                        <Button
                          styleType="outlined"
                          size="small"
                          leftIcon={<SymIcon name="external-link" size="xs" />}
                          onClick={() => onOpenPrivacySettings("screen_recording")}
                        >
                          {isJa ? "画面収録の設定" : "Screen Recording Settings"}
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {/* 4. Accessibility (Zoom Auto-Join) */}
                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <span className="row section-label">
                      <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                      {isJa ? "アクセシビリティ（Zoom 自動参加）" : "Accessibility (Zoom Auto-Join)"}
                    </span>
                    <StatusBadge tone={accessGranted ? "positive" : "notice"} size="small">
                      {accessGranted ? t.onboarding.micGranted : t.onboarding.micUnchecked}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {accessRes && !accessGranted
                      ? t.onboarding.accessibilityReasons[accessRes.reason] ?? ""
                      : isJa
                        ? "Zoom の参加確認画面を自動で進めるために使います。"
                        : "Used to automatically confirm Zoom pre-join dialogs."}
                  </div>
                  {(!accessGranted || accessInteracted) && (
                    <div className="row">
                      {!accessGranted && (
                        <Button
                          styleType="filled"
                          size="small"
                          leftIcon={<SymIcon name="shield" size="xs" />}
                          onClick={() =>
                            triggerPermission("accessibility", onRequestAccessibilityPermission)
                          }
                        >
                          {isJa ? "許可する" : "Allow"}
                        </Button>
                      )}
                      {accessInteracted && (
                        <Button
                          styleType="outlined"
                          size="small"
                          leftIcon={<SymIcon name="external-link" size="xs" />}
                          onClick={() => onOpenPrivacySettings("accessibility")}
                        >
                          {isJa ? "アクセシビリティ設定を開く" : "Open Accessibility Settings"}
                        </Button>
                      )}
                    </div>
                  )}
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

          <Divider color="light" />

          <div className="stack-xs">
            <h4 className="section-label">{t.settings.recordingTitle}</h4>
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
          </div>
        </section>
      )}

      {/* Step 2: Runtime Selection (selection only — downloaded in Step 5) */}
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
            selectedVariant={selectedAsrVariant}
            onSelectVariant={setSelectedAsrVariant}
            onDetect={onDetectAsrRuntime}
            onInstall={onInstallAsrRuntime}
            onCancelInstall={onCancelAsrRuntimeInstall}
            onRunSelfTest={onRunAsrRuntimeSelfTest}
          />
        </section>
      )}

      {/* Step 3: Transcription Models (Post-Recording + Live Real-Time — selection only) */}
      {step === 3 && (
        <section className="card stack">
          <div className="stack-xs">
            <h3 className="card-title">
              <SymIcon name="star" size="sm" className="sd-icon-primary" />
              {t.onboarding.postAsrSectionTitle}
            </h3>
            <p className="muted">{t.onboarding.postAsrSectionHint}</p>
          </div>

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

          {!recordingOnly && activeBundleAsrModel && activeBundleAsrModel.available_quantizations.length > 1 && (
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

          {!recordingOnly && (
            <>
              <Divider color="light" />
              <div className="card-subtle stack-sm">
                <div className="stack-xs">
                  <h4 className="section-label">{t.onboarding.liveAsrSectionTitle}</h4>
                  <p className="muted">{t.onboarding.liveAsrSectionHint}</p>
                </div>
                <SerendieSelect
                  id="setup-live-model"
                  label={t.settings.liveAsrModelLabel}
                  items={models
                    .filter((m) => m.category === "asr")
                    .map((m) => ({ value: m.model_id, label: m.display_name }))}
                  value={settings.liveAsrModel}
                  onChange={(liveAsrModel) => onUpdateSettings({ liveAsrModel })}
                />
                {liveAsrModelObj &&
                  liveAsrModelObj.model_id.startsWith("moonshine-") &&
                  liveAsrModelObj.available_quantizations.length > 0 && (
                    <QuantizationSelector
                      locale={locale}
                      modelId={liveAsrModelObj.model_id}
                      options={liveAsrModelObj.available_quantizations}
                      value={liveAsrModelObj.selected_quantization}
                      readOnly
                      onChange={() => {}}
                    />
                  )}
              </div>
            </>
          )}
        </section>
      )}

      {/* Step 4: Summary engine + LLM quantization & benchmark scores (selection only) */}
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
            workerReady={!!worker.ready}
            onboarding
            selectedLlmQuantization={activeLlmQuant}
            onChangeLlmQuantization={(modelId, quantId) =>
              setLlmQuantByModel((prev) => ({ ...prev, [modelId]: quantId }))
            }
          />
        </section>
      )}

      {/* Step 5: One-Shot Batch Download of Selected Runtimes & Models */}
      {step === 5 && (
        <section className="card stack">
          <h3 className="card-title">
            <SymIcon name="download" size="sm" className="sd-icon-primary" />
            {t.onboarding.step5Title}
          </h3>

          {cloudError && <Banner type="error" title={t.summaryEngine.cloudTitle} description={cloudError} />}
          {cloudMissing && cloudReady !== undefined && (
            <p className="muted" role="status">
              {t.onboarding.cloudMissing}
            </p>
          )}
          {recordingOnly && <p className="muted">{t.onboarding.recordingOnlyHint}</p>}
          {!recordingOnly && (asrRuntimeActionError || asrRuntimeStatus?.error) && (
            <Banner
              type="error"
              title={t.settings.asrEngineTitle}
              description={asrRuntimeActionError ?? asrRuntimeStatus?.error ?? ""}
            />
          )}

          {targetBundleIds.length > 0 && (
            <div className="card-subtle stack-sm">
              <div className="row-between">
                <strong className="section-label">
                  {isJa ? "選択した実行環境とモデル" : "Selected runtimes & models"}
                </strong>
                <Button
                  type="button"
                  styleType="filled"
                  size="small"
                  disabled={downloadsActive || downloadsReady || cannotInstall}
                  leftIcon={<SymIcon name="download" size="xs" />}
                  onClick={startBundle}
                >
                  {downloadsActive ? t.onboarding.downloadsInProgress : t.onboarding.downloadBundle}
                </Button>
              </div>

              {/* CrispASR Runtime Row */}
              <div className="stack-xs">
                <div className="row-between">
                  <span className="section-label">
                    {t.settings.asrEngineTitle}
                    {effectiveAsrVariant ? ` (${t.asrRuntime.variants[effectiveAsrVariant]})` : ""}
                  </span>
                  <span className="muted tabular-nums">
                    {runtimeMatchesSelected
                      ? t.asrRuntime.states.installed
                      : asrRuntimeBusy
                        ? `${t.asrRuntime.states[runtimeState]} ${asrRuntimePct}%`
                        : t.asrRuntime.states[runtimeState ?? "not_installed"]}
                  </span>
                </div>
                {asrRuntimeBusy && asrRuntimeStatus && (
                  <div className="stack-xs">
                    <ProgressIndicator
                      type="linear"
                      size="small"
                      value={asrRuntimePct}
                      max={100}
                      className="sd-progress-full"
                      aria-label={t.asrRuntime.progressAriaLabel}
                    />
                    {asrRuntimeStatus.total_bytes > 0 && (
                      <span className="muted mono tabular-nums">
                        {formatDownloadBytes(asrRuntimeStatus.downloaded_bytes)} /{" "}
                        {formatDownloadBytes(asrRuntimeStatus.total_bytes)}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {needsWorker && <PythonRuntimeRow locale={locale} runtime={worker} statusOnly />}
              {needsLlmRuntime && (
                <div className="stack-xs">
                  <div className="row-between">
                    <span className="section-label">{t.summaryEngine.runtimeTitle}</span>
                    <span className="muted">
                      {llmRuntime.installed ? t.models.python.ready : t.models.python.missingStatus}
                    </span>
                  </div>
                  {!llmRuntime.installed && <LlmRuntimeProgress locale={locale} runtime={llmRuntime} />}
                </div>
              )}

              <Divider color="light" />
              <ul className="stack-sm bundle-downloads">
                {targetBundleIds.map((id) => {
                  const model = models.find((item) => item.model_id === id);
                  const expectedQuant = expectedQuantFor(id);
                  const starting =
                    pendingDownloads.includes(id) &&
                    model?.state !== "downloading" &&
                    model?.state !== "verifying";
                  const downloading = model?.state === "downloading";
                  const percent = Math.round((model?.progress ?? 0) * 100);
                  const state =
                    expectedQuant &&
                    model?.state === "installed" &&
                    model.selected_quantization !== expectedQuant
                      ? "not_installed"
                      : model?.state;
                  const name = model?.display_name ?? id;
                  const quantSuffix = expectedQuant ? ` (${expectedQuant.toUpperCase()})` : "";
                  const roleTag =
                    id === settings.liveAsrModel && id !== activeBundleAsrId
                      ? ` · ${t.liveRecording.title}`
                      : id === activeLlmId
                        ? ` · ${t.summaryEngine.title}`
                        : "";
                  const quantBytes = expectedQuant
                    ? model?.available_quantizations.find((q) => q.id === expectedQuant)?.approx_bytes
                    : model?.total_bytes;
                  return (
                    <li key={id} className="stack-xs">
                      <div className="row-between">
                        <span>
                          {name}
                          {quantSuffix}
                          {roleTag}
                          {quantBytes ? (
                            <span className="muted mono tabular-nums">
                              {" "}
                              · {formatDownloadBytes(quantBytes)}
                            </span>
                          ) : null}
                        </span>
                        <span className="muted tabular-nums">
                          {starting ? t.onboarding.downloadStarting : t.models.states[state ?? "not_installed"]}
                          {downloading && !starting ? ` ${percent}%` : ""}
                        </span>
                      </div>
                      {(starting || downloading || state === "verifying") && (
                        <ProgressIndicator
                          type="linear"
                          size="small"
                          value={downloading && !starting ? percent : undefined}
                          max={100}
                          className="sd-progress-full"
                          aria-label={t.models.progressAriaLabel.replace("{name}", name)}
                        />
                      )}
                      {model?.error && <div className="muted">{model.error}</div>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {!recordingOnly && installedCount > 0 && (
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

          {!recordingOnly &&
            Object.entries(selfTestByModel).map(([modelId, res]) =>
              res ? (
                <div key={modelId} className="row">
                  <StatusBadge tone={res.ok ? "positive" : "notice"} icon="check-shield" tabular>
                    {modelId}: {res.message} ({res.elapsed_ms} ms)
                  </StatusBadge>
                </div>
              ) : null
            )}
        </section>
      )}

      {/* Footer Navigation */}
      {downloadsActive && (
        <p className="muted" role="status">
          {t.onboarding.downloadWait}
        </p>
      )}
      <div className="row-between">
        <Button
          type="button"
          styleType="outlined"
          size="small"
          disabled={step === 1 || downloadsActive}
          leftIcon={<SymIcon name="arrow-left" size="xs" />}
          onClick={() =>
            setStep((s) => (recordingOnly && s === 5 ? 3 : Math.max(1, s - 1)) as Step)
          }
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
            onClick={() =>
              setStep((s) => (recordingOnly && s === 3 ? 5 : Math.min(5, s + 1)) as Step)
            }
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
