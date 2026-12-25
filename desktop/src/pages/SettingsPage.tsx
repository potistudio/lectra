import { PythonRuntimeRow, usePythonRuntime } from "../components/PythonRuntimeRow";
import React, { useEffect, useMemo, useState } from "react";
import { Button, Divider, Switch, TabItem, Tabs, TextField } from "@serendie/ui";
import {
  AsrRuntimeDetection,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
  LocalSettingsState,
  ModelItem,
  PrivacySettingsKind,
  SelfTestResult,
  TimetableSummary,
  desktopApi,
  isTauriRuntime,
} from "../api/client";
import { AsrRuntimePanel } from "../components/AsrRuntimePanel";
import { AppUpdateCard } from "../components/AppUpdateCard";
import { AppUpdaterController } from "../hooks/useAppUpdater";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { StorageLocationsCard } from "../components/StorageLocationsCard";
import { useLlmRuntime } from "../hooks/useLlmRuntime";
import { BuiltinRuntimeRow, SummaryEngineCard } from "../components/SummaryEngineCard";
import { formatDownloadBytes } from "../components/QuantizationSelector";
import { SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";

export type SettingsTab = "general" | "models" | "storage" | "about";

interface SettingsPageProps {
  /** Zoom audio can be recorded on this OS (auto start / mic track need it). */
  zoomCaptureSupported: boolean;
  /** Show the macOS privacy panes (microphone dialog, audio capture, screen recording, accessibility). */
  showMacPermissions: boolean;
  /** macOS Microphone permission state (true on non-macOS). */
  micPermissionOk?: boolean;
  /** macOS System Audio Recording permission state (true on non-macOS). */
  audioCapturePermissionOk?: boolean;
  /** The Accessibility dialog was requested since launch (explains a grant that has no effect). */
  accessibilityRequested?: boolean;
  /** macOS Screen Recording permission state (true on non-macOS). */
  screenRecordingPermissionOk?: boolean;
  /** macOS Accessibility trust state (true on non-macOS). */
  accessibilityPermissionOk?: boolean;
  locale: Locale;
  settings: LocalSettingsState;
  models: ModelItem[];
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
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
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onDownloadModel: (
    modelId: string,
    quantization?: string,
    sourceUrl?: string,
    expectedSha256?: string
  ) => void;
  onCancelDownload: (modelId: string) => void;
  onVerifyModel: (modelId: string) => void;
  onDeleteModel: (modelId: string) => void;
  onSelfTestModel: (modelId: string) => void;
  onRequestMicPermission: () => void;
  onRequestAudioCapturePermission: () => void;
  onRequestScreenRecordingPermission: () => void;
  onRequestAccessibilityPermission: () => void;
  onOpenPrivacySettings: (kind: PrivacySettingsKind) => void;
  onOpenOnboarding: () => void;
  timetableSummary: TimetableSummary | null;
  onImportTimetableFile: () => void;
  onImportTimetableJson: (json: string) => void;
  onClearTimetable: () => void;
  updater: AppUpdaterController;
  requestedTab?: { tab: SettingsTab; seq: number } | null;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  locale,
  zoomCaptureSupported,
  showMacPermissions,
  micPermissionOk = true,
  audioCapturePermissionOk = true,
  accessibilityRequested = false,
  screenRecordingPermissionOk = true,
  accessibilityPermissionOk = true,
  settings,
  models,
  selfTestByModel,
  testingModelId,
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
  onUpdateSettings,
  onDownloadModel,
  onCancelDownload,
  onVerifyModel,
  onDeleteModel,
  onSelfTestModel,
  onRequestMicPermission,
  onRequestAudioCapturePermission,
  onRequestScreenRecordingPermission,
  onRequestAccessibilityPermission,
  onOpenPrivacySettings,
  onOpenOnboarding,
  timetableSummary,
  onImportTimetableFile,
  onImportTimetableJson,
  onClearTimetable,
  updater,
  requestedTab,
}) => {
  const [tab, setTab] = useState<SettingsTab>(requestedTab?.tab ?? "general");
  useEffect(() => {
    if (requestedTab) setTab(requestedTab.tab);
  }, [requestedTab]);
  const [customRetentionMode, setCustomRetentionMode] = useState(false);
  const t = useMessages();
  const { t: translate } = useTranslation();
  const worker = usePythonRuntime(tab === "models");
  const runtime = useLlmRuntime(tab === "models");

  const RETENTION_PRESETS = [0, 30, 90, 180, 365] as const;
  const isPresetRetention = (RETENTION_PRESETS as readonly number[]).includes(settings.retentionDays);
  const retentionSelectValue =
    customRetentionMode || !isPresetRetention ? "custom" : String(settings.retentionDays);

  const retentionOptions = useMemo(
    () => [
      { value: "0", label: t.settings.retentionUnlimited },
      { value: "30", label: translate("settings.retentionDaysOption", { days: "30" }) },
      { value: "90", label: translate("settings.retentionDaysOption", { days: "90" }) },
      { value: "180", label: translate("settings.retentionDaysOption", { days: "180" }) },
      { value: "365", label: translate("settings.retentionDaysOption", { days: "365" }) },
      { value: "custom", label: t.settings.retentionCustom },
    ],
    [t.settings.retentionUnlimited, t.settings.retentionCustom, translate]
  );

  const modelPanel = (category: "asr" | "llm") => (
    <ModelDownloaderPanel
      locale={locale}
      models={models}
      selectedIds={category === "asr"
        ? [settings.defaultAsrModel, settings.liveAsrModel]
        : [settings.defaultLlmModel]}
      selfTestByModel={selfTestByModel}
      testingModelId={testingModelId}
      category={category}
      recommendedAsrModelId={recommendedAsrModelId}
      onDownload={onDownloadModel}
      onCancel={onCancelDownload}
      onVerify={onVerifyModel}
      onDelete={onDeleteModel}
      onSelfTest={onSelfTestModel}
    />
  );

  const asrOption = (value: string, label: string) => {
    const model = models.find((m) => m.model_id === value);
    return { value, label: model ? `${label} · ${t.models.states[model.state]}` : label };
  };
  const asrModelOptions = [
    asrOption("cohere-transcribe-2.0", t.settings.cohere2bOption),
    asrOption("cohere-transcribe-2.0-nano", t.settings.cohereNanoOption),
  ];

  const executionTargetOptions = useMemo(
    () => [
      { value: "local", label: t.settings.executionTargetLocal },
      { value: "server_preferred", label: t.settings.executionTargetServerPreferred },
      { value: "server_only", label: t.settings.executionTargetServerOnly },
    ],
    [t.settings.executionTargetLocal, t.settings.executionTargetServerPreferred, t.settings.executionTargetServerOnly]
  );

  const autoJoinLeadOptions = useMemo(
    () => [
      { value: "0", label: t.timetable.autoJoinLeadAtStart },
      { value: "1", label: translate("timetable.autoJoinLeadMinutesBefore", { min: "1" }) },
      { value: "3", label: translate("timetable.autoJoinLeadMinutesBefore", { min: "3" }) },
      { value: "5", label: translate("timetable.autoJoinLeadMinutesBefore", { min: "5" }) },
      { value: "10", label: translate("timetable.autoJoinLeadMinutesBefore", { min: "10" }) },
      { value: "15", label: translate("timetable.autoJoinLeadMinutesBefore", { min: "15" }) },
    ],
    [t.timetable.autoJoinLeadAtStart, translate]
  );

  const [retentionRunning, setRetentionRunning] = useState(false);
  const [retentionResult, setRetentionResult] = useState<string | null>(null);
  const [zoomTestUrl, setZoomTestUrl] = useState("https://zoom.us/test");
  const [zoomTesting, setZoomTesting] = useState(false);
  const [zoomTestFeedback, setZoomTestFeedback] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  const hasServer = settings.serverUrl.trim().length > 0;

  const runZoomAutoJoinTest = async (url: string, fromTimetable = false) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    setZoomTesting(true);
    setZoomTestFeedback(null);
    try {
      if (fromTimetable) {
        await desktopApi.openTimetableUrl(trimmed);
      } else {
        await desktopApi.testZoomAutoJoin(trimmed);
      }
      setZoomTestFeedback({ ok: true, text: t.timetable.autoJoinTestLaunched });
    } catch (err) {
      setZoomTestFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setZoomTesting(false);
    }
  };

  const runRetentionNow = async () => {
    setRetentionRunning(true);
    setRetentionResult(null);
    try {
      const report = await desktopApi.runAudioRetentionCleanup();
      if (report.sessions_cleaned > 0) {
        setRetentionResult(
          translate("settings.retentionCleaned", {
            sessions: report.sessions_cleaned,
            size: formatDownloadBytes(report.bytes_freed),
          })
        );
      } else {
        setRetentionResult(t.settings.retentionNoExpired);
      }
    } catch (err) {
      setRetentionResult(String(err));
    } finally {
      setRetentionRunning(false);
    }
  };

  return (
    <div className="stack">
      <Tabs
        value={tab}
        className="sd-tabs-bar"
        onValueChange={(details) => {
          if (
            details.value === "general" ||
            details.value === "models" ||
            details.value === "storage" ||
            details.value === "about"
          ) {
            setTab(details.value);
          }
        }}
      >
        <TabItem title={t.settings.tabGeneral} value="general" />
        <TabItem title={t.settings.tabAiModels} value="models" />
        <TabItem title={t.settings.tabStorage} value="storage" />
        <TabItem title={t.settings.about} value="about" />
      </Tabs>

      {/* Tab 1: General & Recording */}
      {tab === "general" && (
        <div key="general" className="stack panel-transition">
          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="globe" size="sm" className="sd-icon-primary" />
              {t.settings.appearanceTitle}
            </h2>
            <div className="row-between">
              <span className="section-label">{t.settings.languageLabel}</span>
              <div className="segmented-control" role="group" aria-label={t.settings.languageLabel}>
                <button
                  type="button"
                  className={`segmented-btn${settings.language === "ja" ? " active" : ""}`}
                  onClick={() => onUpdateSettings({ language: "ja" })}
                  aria-pressed={settings.language === "ja"}
                >
                  日本語
                </button>
                <button
                  type="button"
                  className={`segmented-btn${settings.language === "en" ? " active" : ""}`}
                  onClick={() => onUpdateSettings({ language: "en" })}
                  aria-pressed={settings.language === "en"}
                >
                  English
                </button>
              </div>
            </div>
            <Divider color="light" />
            <div className="row-between">
              <span className="section-label">{t.settings.themeLabel}</span>
              <div className="segmented-control" role="group" aria-label={t.settings.themeLabel}>
                <button
                  type="button"
                  className={`segmented-btn${settings.theme === "light" ? " active" : ""}`}
                  onClick={() => onUpdateSettings({ theme: "light" })}
                  aria-pressed={settings.theme === "light"}
                >
                  <SymIcon name="sun" size="xs" />
                  <span>{t.common.themeLight}</span>
                </button>
                <button
                  type="button"
                  className={`segmented-btn${settings.theme === "dark" ? " active" : ""}`}
                  onClick={() => onUpdateSettings({ theme: "dark" })}
                  aria-pressed={settings.theme === "dark"}
                >
                  <SymIcon name="moon" size="xs" />
                  <span>{t.common.themeDark}</span>
                </button>
              </div>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="moon" size="sm" className="sd-icon-primary" />
              {t.settings.powerTitle}
            </h2>
            <div className="switch-row">
              <Switch
                label={t.settings.keepAwakeLabel}
                helperText={t.settings.keepAwakeHint}
                checked={settings.keepAwake}
                onCheckedChange={(details) => onUpdateSettings({ keepAwake: details.checked })}
              />
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="mic" size="sm" className="sd-icon-primary" />
              {t.settings.recordingTitle}
            </h2>

            <div>
              <div className="switch-row">
                <Switch
                  label={
                    t.settings.zoomAutoFillTitle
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

            <Divider color="light" />

            <div className="row-between">
              <div className="stack-xs">
                <label htmlFor="settings-zoom-grace" className="section-label">
                  {t.zoomAuto.graceLabel}
                </label>
                <div className="muted">
                  {t.zoomAuto.graceHint}
                </div>
              </div>
              <div className="sd-field-number">
                <TextField
                  id="settings-zoom-grace"
                  fullWidth
                  className="mono tabular-nums"
                  type="number"
                  min={0}
                  max={600}
                  key={settings.zoomGraceSeconds}
                  defaultValue={settings.zoomGraceSeconds}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  onBlur={(e) => {
                    const input = e.currentTarget;
                    if (input.value === "" || !input.validity.valid) {
                      input.value = String(settings.zoomGraceSeconds);
                    } else if (input.valueAsNumber !== settings.zoomGraceSeconds) {
                      onUpdateSettings({ zoomGraceSeconds: input.valueAsNumber });
                    }
                  }}
                />
              </div>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="clock" size="sm" className="sd-icon-primary" />
              {t.timetable.title}
            </h2>
            <p className="muted">{t.timetable.description}</p>

            {timetableSummary?.loaded ? (
              <div className="card-subtle stack-xs">
                <div className="row-between">
                  <strong>
                    {translate("timetable.summaryLine", {
                      name: timetableSummary.timetable_name ?? "",
                      count: timetableSummary.course_count,
                    })}
                  </strong>
                  {timetableSummary.active_term && (
                    <StatusBadge tone="primary" size="small">
                      {translate("timetable.activeTerm", { term: timetableSummary.active_term })}
                    </StatusBadge>
                  )}
                </div>
                {timetableSummary.current_match && (
                  <div className="muted tabular-nums">
                    {translate("timetable.currentClass", {
                      title: timetableSummary.current_match.suggested_title,
                      start: timetableSummary.current_match.start_time,
                      end: timetableSummary.current_match.end_time,
                    })}
                  </div>
                )}
                {timetableSummary.next_match && (
                  <div className="muted tabular-nums">
                    {translate("timetable.nextClass", {
                      title: timetableSummary.next_match.suggested_title,
                      start: timetableSummary.next_match.start_time,
                      end: timetableSummary.next_match.end_time,
                    })}
                  </div>
                )}
              </div>
            ) : (
              <p className="muted">{t.timetable.notLoaded}</p>
            )}

            <div className="row">
              {isTauriRuntime() ? (
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="file-upload" size="xs" />}
                  onClick={onImportTimetableFile}
                >
                  {t.timetable.importBtn}
                </Button>
              ) : (
                <label className="sd-file-label sd-file-label-sm">
                  <SymIcon name="file-upload" size="xs" />
                  <span>{t.timetable.importBtn}</span>
                  <input
                    type="file"
                    accept=".json,application/json"
                    className="sd-sr-input"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      void file.text().then((txt) => onImportTimetableJson(txt));
                      e.target.value = "";
                    }}
                  />
                </label>
              )}
              {timetableSummary?.loaded && (
                <Button
                  styleType="ghost"
                  size="small"
                  leftIcon={<SymIcon name="trash" size="xs" />}
                  onClick={onClearTimetable}
                >
                  {t.timetable.clearBtn}
                </Button>
              )}
            </div>

            <Divider color="light" />

            <div className="switch-row">
              <Switch
                label={t.timetable.autoStartLabel}
                helperText={t.timetable.autoStartHint}
                disabled={!timetableSummary?.loaded}
                checked={settings.timetableAutoStart}
                onCheckedChange={(details) =>
                  onUpdateSettings({ timetableAutoStart: details.checked })
                }
              />
            </div>

            <div className="switch-row">
              <Switch
                label={t.timetable.autoJoinLabel}
                helperText={t.timetable.autoJoinHint}
                disabled={!timetableSummary?.loaded}
                checked={settings.timetableAutoJoin}
                onCheckedChange={(details) =>
                  onUpdateSettings({ timetableAutoJoin: details.checked })
                }
              />
            </div>

            {settings.timetableAutoJoin && (
              <div className="stack-sm">
                <div className="row-between">
                  <label htmlFor="settings-timetable-join-lead" className="section-label">
                    {t.timetable.autoJoinLeadLabel}
                  </label>
                  <SerendieSelect
                    id="settings-timetable-join-lead"
                    className="sd-select-sm"
                    items={autoJoinLeadOptions}
                    value={String(settings.timetableAutoJoinLeadMinutes)}
                    disabled={!timetableSummary?.loaded}
                    onChange={(val) =>
                      onUpdateSettings({ timetableAutoJoinLeadMinutes: Number(val) })
                    }
                    ariaLabel={t.timetable.autoJoinLeadLabel}
                  />
                </div>

                {timetableSummary?.loaded && (
                  <div className="card-subtle stack-xs">
                    <div className="row-between">
                      <div className="row">
                        <span className="section-label">{t.timetable.autoJoinCoursesLabel}</span>
                        {timetableSummary.online_courses.length > 0 && (
                          <StatusBadge tone="neutral" size="small" tabular>
                            {timetableSummary.online_courses.filter(
                              (c) => !settings.timetableAutoJoinExcludedCourses.includes(c.title)
                            ).length}{" "}
                            / {timetableSummary.online_courses.length}
                          </StatusBadge>
                        )}
                      </div>
                      {timetableSummary.online_courses.length > 0 && (
                        <div className="row">
                          <Button
                            type="button"
                            styleType="ghost"
                            size="small"
                            onClick={() =>
                              onUpdateSettings({ timetableAutoJoinExcludedCourses: [] })
                            }
                          >
                            {t.timetable.autoJoinSelectAll}
                          </Button>
                          <Button
                            type="button"
                            styleType="ghost"
                            size="small"
                            onClick={() =>
                              onUpdateSettings({
                                timetableAutoJoinExcludedCourses:
                                  timetableSummary.online_courses.map((c) => c.title),
                              })
                            }
                          >
                            {t.timetable.autoJoinClearAll}
                          </Button>
                        </div>
                      )}
                    </div>

                    {timetableSummary.online_courses.length === 0 ? (
                      <div className="muted">{t.timetable.autoJoinNoOnlineCourses}</div>
                    ) : (
                      <div className="stack-xs">
                        {timetableSummary.online_courses.map((course) => {
                          const enabled = !settings.timetableAutoJoinExcludedCourses.includes(
                            course.title
                          );
                          let host = "";
                          try {
                            host = new URL(course.online_url).hostname;
                          } catch {
                            host = "";
                          }
                          const meta = [
                            course.schedule_label,
                            course.terms.join("・"),
                            host,
                          ]
                            .filter(Boolean)
                            .join(" · ");
                          return (
                            <div key={course.title} className="switch-row switch-row-with-action">
                              <div className="sd-field-flex">
                                <Switch
                                  label={course.title}
                                  helperText={meta || undefined}
                                  checked={enabled}
                                  onCheckedChange={(details) => {
                                    const next = details.checked
                                      ? settings.timetableAutoJoinExcludedCourses.filter(
                                          (name) => name !== course.title
                                        )
                                      : Array.from(
                                          new Set([
                                            ...settings.timetableAutoJoinExcludedCourses,
                                            course.title,
                                          ])
                                        );
                                    onUpdateSettings({
                                      timetableAutoJoinExcludedCourses: next,
                                    });
                                  }}
                                />
                              </div>
                              <Button
                                type="button"
                                styleType="ghost"
                                size="small"
                                disabled={zoomTesting}
                                leftIcon={<SymIcon name="external-link" size="xs" />}
                                onClick={() => void runZoomAutoJoinTest(course.online_url, true)}
                              >
                                {t.timetable.autoJoinTestCourse}
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="switch-row">
              <Switch
                label={t.timetable.autoJoinConfirmLabel}
                helperText={
                  zoomCaptureSupported || showMacPermissions
                    ? showMacPermissions && !accessibilityPermissionOk
                      ? t.timetable.autoJoinConfirmMacNeedPerm
                      : t.timetable.autoJoinConfirmHint
                    : t.timetable.autoJoinConfirmUnsupported
                }
                disabled={!timetableSummary?.loaded || (!zoomCaptureSupported && !showMacPermissions)}
                checked={settings.zoomJoinAutoConfirm}
                onCheckedChange={(details) =>
                  onUpdateSettings({ zoomJoinAutoConfirm: details.checked })
                }
              />
            </div>

            {(zoomCaptureSupported || showMacPermissions) && settings.zoomJoinAutoConfirm && (
              <div className="card-subtle stack-sm">
                {showMacPermissions && !accessibilityPermissionOk && (
                  <>
                    <div className="row-between">
                      <span className="muted">{t.timetable.autoJoinConfirmMacNeedPerm}</span>
                      <Button
                        type="button"
                        styleType="outlined"
                        size="small"
                        leftIcon={<SymIcon name="external-link" size="xs" />}
                        onClick={() => onOpenPrivacySettings("accessibility")}
                      >
                        {t.settings.openAccessibilitySettings}
                      </Button>
                    </div>
                    <Divider color="light" />
                  </>
                )}
                <div className="row-between">
                  <span className="section-label">{t.timetable.autoJoinMicLabel}</span>
                  <div
                    className="segmented-control"
                    role="group"
                    aria-label={t.timetable.autoJoinMicLabel}
                  >
                    <button
                      type="button"
                      className={`segmented-btn${settings.zoomJoinMic === "mute" ? " active" : ""}`}
                      disabled={!timetableSummary?.loaded}
                      onClick={() => onUpdateSettings({ zoomJoinMic: "mute" })}
                      aria-pressed={settings.zoomJoinMic === "mute"}
                    >
                      {t.timetable.autoJoinMicMute}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn${settings.zoomJoinMic === "unmute" ? " active" : ""}`}
                      disabled={!timetableSummary?.loaded}
                      onClick={() => onUpdateSettings({ zoomJoinMic: "unmute" })}
                      aria-pressed={settings.zoomJoinMic === "unmute"}
                    >
                      {t.timetable.autoJoinMicUnmute}
                    </button>
                  </div>
                </div>
                <Divider color="light" />
                <div className="row-between">
                  <span className="section-label">{t.timetable.autoJoinVideoLabel}</span>
                  <div
                    className="segmented-control"
                    role="group"
                    aria-label={t.timetable.autoJoinVideoLabel}
                  >
                    <button
                      type="button"
                      className={`segmented-btn${settings.zoomJoinVideo === "off" ? " active" : ""}`}
                      disabled={!timetableSummary?.loaded}
                      onClick={() => onUpdateSettings({ zoomJoinVideo: "off" })}
                      aria-pressed={settings.zoomJoinVideo === "off"}
                    >
                      {t.timetable.autoJoinVideoOff}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn${settings.zoomJoinVideo === "on" ? " active" : ""}`}
                      disabled={!timetableSummary?.loaded}
                      onClick={() => onUpdateSettings({ zoomJoinVideo: "on" })}
                      aria-pressed={settings.zoomJoinVideo === "on"}
                    >
                      {t.timetable.autoJoinVideoOn}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="card-subtle stack-xs">
              <div className="section-label">{t.timetable.autoJoinTestTitle}</div>
              <div className="muted">{t.timetable.autoJoinTestHint}</div>
              <div className="row">
                <div className="sd-field-flex">
                  <TextField
                    fullWidth
                    className="mono"
                    value={zoomTestUrl}
                    onChange={(e) => setZoomTestUrl(e.target.value)}
                    placeholder="https://zoom.us/test"
                    aria-label={t.timetable.autoJoinTestTitle}
                  />
                </div>
                <Button
                  type="button"
                  styleType="outlined"
                  size="medium"
                  disabled={zoomTesting || !zoomTestUrl.trim()}
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => void runZoomAutoJoinTest(zoomTestUrl, false)}
                >
                  {t.timetable.autoJoinTestBtn}
                </Button>
              </div>
              {zoomTestFeedback && (
                <div className="row">
                  <StatusBadge
                    tone={zoomTestFeedback.ok ? "positive" : "negative"}
                    size="small"
                  >
                    {zoomTestFeedback.text}
                  </StatusBadge>
                </div>
              )}
            </div>
          </section>

          {showMacPermissions && (
            <section className="card stack">
              <h2 className="card-title">
                <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                {t.settings.macosPermissionsHeading}
              </h2>
              <div className="row">
                {!micPermissionOk && (
                  <Button
                    styleType="filled"
                    size="small"
                    leftIcon={<SymIcon name="mic" size="xs" />}
                    onClick={onRequestMicPermission}
                  >
                    {t.settings.allowMicrophone}
                  </Button>
                )}
                {!audioCapturePermissionOk && (
                  <Button
                    styleType="filled"
                    size="small"
                    leftIcon={<SymIcon name="volume-high" size="xs" />}
                    onClick={onRequestAudioCapturePermission}
                  >
                    {t.settings.allowSystemAudio}
                  </Button>
                )}
                {!screenRecordingPermissionOk && (
                  <Button
                    styleType="filled"
                    size="small"
                    leftIcon={<SymIcon name="video" size="xs" />}
                    onClick={onRequestScreenRecordingPermission}
                  >
                    {t.settings.allowScreenRecording}
                  </Button>
                )}
                {!accessibilityPermissionOk && (
                  <Button
                    styleType="filled"
                    size="small"
                    leftIcon={<SymIcon name="shield" size="xs" />}
                    onClick={onRequestAccessibilityPermission}
                  >
                    {t.settings.allowAccessibility}
                  </Button>
                )}
                {micPermissionOk && audioCapturePermissionOk && screenRecordingPermissionOk && accessibilityPermissionOk && (
                  <span className="muted">{t.settings.permissionsAllGranted}</span>
                )}
              </div>
              {accessibilityRequested && !accessibilityPermissionOk && (
                <p className="muted">{t.settings.permissionStaleHint}</p>
              )}
              <div className="row">
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => onOpenPrivacySettings("microphone")}
                >
                  {t.settings.micSettings}
                </Button>
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => onOpenPrivacySettings("audio_capture")}
                >
                  {t.common.systemAudioSettings}
                </Button>
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => onOpenPrivacySettings("screen_recording")}
                >
                  {t.common.screenRecordingSettings}
                </Button>
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => onOpenPrivacySettings("accessibility")}
                >
                  {t.settings.accessibilitySettings}
                </Button>
              </div>
            </section>
          )}
        </div>
      )}

      {/* Tab 2: AI & Models */}
      {tab === "models" && (
        <div key="models" className="stack panel-transition">
          <section className="card stack">
            <AsrRuntimePanel
              locale={locale}
              mode="settings"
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
            <Divider color="light" />
            <PythonRuntimeRow locale={locale} runtime={worker} repair />
            <Divider color="light" />
            <BuiltinRuntimeRow locale={locale} runtime={runtime} />
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
              {t.settings.modelsTitle}
            </h2>
            {settings.aiProfile === "recording_only" && (
              <div className="row-between">
                <span className="muted">{t.onboarding.recordingOnlyHint}</span>
                <Button styleType="outlined" size="small" onClick={onOpenOnboarding}>
                  {t.settings.setupWizardRun}
                </Button>
              </div>
            )}
            <div className="stack-xs">
              <div className="switch-row">
                <Switch
                  label={t.settings.liveTranscriptionEnabledLabel}
                  helperText={t.settings.liveTranscriptionEnabledHint}
                  checked={settings.liveTranscriptionEnabled}
                  onCheckedChange={(details) =>
                    onUpdateSettings({ liveTranscriptionEnabled: details.checked })
                  }
                />
              </div>
              <div className="switch-row">
                <Switch
                  label={t.settings.autoTranscribeAfterRecordingLabel}
                  helperText={t.settings.autoTranscribeAfterRecordingHint}
                  checked={settings.autoTranscribeAfterRecording}
                  onCheckedChange={(details) =>
                    onUpdateSettings({ autoTranscribeAfterRecording: details.checked })
                  }
                />
              </div>
              <div className="switch-row">
                <Switch
                  label={t.settings.autoTranscribeOnImportLabel}
                  helperText={t.settings.autoTranscribeOnImportHint}
                  checked={settings.autoTranscribeOnImport}
                  onCheckedChange={(details) =>
                    onUpdateSettings({ autoTranscribeOnImport: details.checked })
                  }
                />
              </div>
            </div>
            <Divider color="light" />
            <div className={hasServer ? "grid-3" : "grid-2"}>
              <SerendieSelect
                id="settings-default-asr-model"
                label={t.settings.defaultAsrModelLabel}
                items={asrModelOptions}
                value={
                  settings.defaultAsrModel === "cohere-transcribe-2.0-nano"
                    ? "cohere-transcribe-2.0-nano"
                    : "cohere-transcribe-2.0"
                }
                onChange={(val) => onUpdateSettings({ defaultAsrModel: val })}
              />
              <SerendieSelect
                id="settings-live-asr-model"
                label={t.settings.liveAsrModelLabel}
                items={[...asrModelOptions, ...models.filter((m) => m.model_id.startsWith("moonshine-")).map((m) => asrOption(m.model_id, m.display_name))]}
                value={settings.liveAsrModel}
                onChange={(val) => onUpdateSettings({ liveAsrModel: val })}
              />
              {hasServer && (
                <SerendieSelect
                  id="settings-asr-target"
                  label={t.settings.asrTargetLabel}
                  items={executionTargetOptions}
                  value={settings.asrTarget}
                  onChange={(val) =>
                    onUpdateSettings({
                      asrTarget: val as LocalSettingsState["asrTarget"],
                    })
                  }
                />
              )}
            </div>
            {models.some((m) => !["installed", "downloading", "verifying"].includes(m.state) &&
              (m.model_id === settings.defaultAsrModel || m.model_id === settings.liveAsrModel)) && (
              <p role="status">{t.settings.downloadSelectedModel}</p>
            )}
            {modelPanel("asr")}
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="star" size="sm" className="sd-icon-primary" />
              {t.summaryEngine.title}
            </h2>
            <SummaryEngineCard
              workerReady={!!worker.ready}
              locale={locale}
              settings={settings}
              models={models}
              onUpdateSettings={onUpdateSettings}
            />
            {hasServer && (
              <>
                <Divider color="light" />
                <div className="row-between">
                  <label htmlFor="settings-summary-target" className="section-label">
                    {t.settings.summaryTargetLabel}
                  </label>
                  <SerendieSelect
                    id="settings-summary-target"
                    className="sd-select-md"
                    items={executionTargetOptions}
                    value={settings.summaryTarget}
                    onChange={(val) =>
                      onUpdateSettings({
                        summaryTarget: val as LocalSettingsState["summaryTarget"],
                      })
                    }
                    ariaLabel={t.settings.summaryTargetLabel}
                  />
                </div>
              </>
            )}
            {modelPanel("llm")}
          </section>

        </div>
      )}

      {/* Tab 3: Storage & Retention */}
      {tab === "storage" && (
        <div key="storage" className="stack panel-transition">
          <StorageLocationsCard locale={locale} />
          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="hard-drive" size="sm" className="sd-icon-primary" />
              {t.settings.privacyTitle}
            </h2>
            <div className="row-between">
              <div className="stack-xs">
                <label htmlFor="settings-retention-select" className="section-label">
                  {t.settings.retentionLabel}
                </label>
                <div className="muted">{t.settings.retentionHint}</div>
              </div>
              <div className="row">
                <SerendieSelect
                  id="settings-retention-select"
                  className="sd-select-sm"
                  items={retentionOptions}
                  value={retentionSelectValue}
                  onChange={(val) => {
                    setRetentionResult(null);
                    if (val === "custom") {
                      setCustomRetentionMode(true);
                      return;
                    }
                    setCustomRetentionMode(false);
                    onUpdateSettings({ retentionDays: Number(val) });
                  }}
                  ariaLabel={t.settings.retentionLabel}
                />
                {retentionSelectValue === "custom" && (
                  <div className="row">
                    <div className="sd-field-number">
                      <TextField
                        id="settings-retention-days"
                        fullWidth
                        className="mono tabular-nums"
                        type="number"
                        min={7}
                        max={3650}
                        key={settings.retentionDays}
                        defaultValue={settings.retentionDays || undefined}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                        onBlur={(e) => {
                          const input = e.currentTarget;
                          if (input.value === "" || !input.validity.valid) {
                            input.value = settings.retentionDays ? String(settings.retentionDays) : "";
                          } else if (input.valueAsNumber !== settings.retentionDays) {
                            setRetentionResult(null);
                            onUpdateSettings({ retentionDays: input.valueAsNumber });
                          }
                        }}
                      />
                    </div>
                    <span className="muted">{t.settings.retentionDaysUnit}</span>
                  </div>
                )}
                {settings.retentionDays > 0 && (
                  <Button
                    styleType="outlined"
                    size="small"
                    disabled={retentionRunning}
                    onClick={() => void runRetentionNow()}
                  >
                    {retentionRunning ? t.settings.retentionRunning : t.settings.retentionRunNow}
                  </Button>
                )}
              </div>
            </div>
            {retentionResult && <div className="muted">{retentionResult}</div>}
          </section>
        </div>
      )}
      {tab === "about" && (
        <div key="about" className="stack panel-transition">
          <AppUpdateCard locale={locale} updater={updater} />
          <section className="card stack">
            <div className="row-between">
              <div className="stack-xs">
                <h2 className="card-title">
                  <SymIcon name="slider-horizontal" size="sm" className="sd-icon-primary" />
                  {t.settings.setupWizardTitle}
                </h2>
                <div className="muted">{t.settings.setupWizardDesc}</div>
              </div>
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="refresh" size="xs" />}
                onClick={onOpenOnboarding}
              >
                {t.settings.setupWizardRun}
              </Button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
