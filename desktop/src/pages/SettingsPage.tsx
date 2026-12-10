import React, { useMemo, useState } from "react";
import { Button, Divider, Switch, TabItem, Tabs, TextField } from "@serendie/ui";
import {
  AsrRuntimeDetection,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
  LocalSettingsState,
  ModelItem,
  SelfTestResult,
} from "../api/client";
import { AsrRuntimePanel } from "../components/AsrRuntimePanel";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { Locale, getMessages } from "../i18n";
import { StorageLocationsCard } from "../components/StorageLocationsCard";
import { SummaryEngineCard } from "../components/SummaryEngineCard";
import { SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";

type SettingsTab = "general" | "models" | "integrations" | "storage";

interface SettingsPageProps {
  /** Zoom audio can be recorded on this OS (auto start / mic track need it). */
  zoomCaptureSupported: boolean;
  /** Show the macOS privacy panes (microphone dialog, audio capture, screen recording). */
  showMacPermissions: boolean;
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
  onOpenPrivacySettings: (kind: "microphone" | "audio_capture" | "screen_recording") => void;
  onOpenOnboarding: () => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  locale,
  zoomCaptureSupported,
  showMacPermissions,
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
  onOpenPrivacySettings,
  onOpenOnboarding,
}) => {
  const [tab, setTab] = useState<SettingsTab>("general");
  const t = getMessages(locale);
  const isJa = locale === "ja";

  const asrModelOptions = useMemo(
    () => [
      { value: "cohere-transcribe-2.0", label: t.settings.cohere2bOption },
      { value: "cohere-transcribe-2.0-nano", label: t.settings.cohereNanoOption },
    ],
    [t.settings.cohere2bOption, t.settings.cohereNanoOption]
  );

  const executionTargetOptions = useMemo(
    () => [
      { value: "local", label: isJa ? "この PC" : "This PC" },
      { value: "server_preferred", label: isJa ? "サーバー優先" : "Server preferred" },
      { value: "server_only", label: isJa ? "サーバーのみ" : "Server only" },
    ],
    [isJa]
  );

  return (
    <div className="stack">
      <Tabs
        value={tab}
        className="sd-tabs-bar"
        onValueChange={(details) => {
          if (
            details.value === "general" ||
            details.value === "models" ||
            details.value === "integrations" ||
            details.value === "storage"
          ) {
            setTab(details.value);
          }
        }}
      >
        <TabItem title={isJa ? "録音" : "Recording"} value="general" />
        <TabItem title={isJa ? "AI・モデル" : "AI & Models"} value="models" />
        <TabItem title={isJa ? "連携" : "Integrations"} value="integrations" />
        <TabItem title={isJa ? "ストレージ" : "Storage"} value="storage" />
      </Tabs>

      {/* Tab 1: General & Recording */}
      {tab === "general" && (
        <div className="stack">
          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="mic" size="sm" className="sd-icon-primary" />
              {t.settings.recordingTitle}
            </h2>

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
                  helperText={
                    zoomCaptureSupported ? t.zoomAuto.autoStartHint : t.zoomAuto.unsupportedNote
                  }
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
                  {isJa ? "再接続の猶予（秒）" : "Reconnect grace (sec)"}
                </label>
                <div className="muted">
                  {isJa
                    ? "この時間内に会議へ戻れば、同じ録音を続けます。"
                    : "Rejoining within this time continues the same recording."}
                </div>
              </div>
              <div className="sd-field-number">
                <TextField
                  id="settings-zoom-grace"
                  fullWidth
                  className="mono tabular-nums"
                  type="number"
                  min={5}
                  max={300}
                  value={settings.zoomGraceSeconds}
                  onChange={(e) =>
                    onUpdateSettings({
                      zoomGraceSeconds: Math.max(5, Number(e.target.value) || 30),
                    })
                  }
                />
              </div>
            </div>
          </section>

          {showMacPermissions && (
            <section className="card stack">
              <h2 className="card-title">
                <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                {isJa ? "macOS の権限" : "macOS Permissions"}
              </h2>
              <div className="row">
                <Button
                  styleType="filled"
                  size="small"
                  leftIcon={<SymIcon name="mic" size="xs" />}
                  onClick={onRequestMicPermission}
                >
                  {isJa ? "マイクを許可" : "Allow Microphone"}
                </Button>
                <Button
                  styleType="outlined"
                  size="small"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => onOpenPrivacySettings("microphone")}
                >
                  {isJa ? "マイク設定" : "Microphone Settings"}
                </Button>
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
            </section>
          )}
        </div>
      )}

      {/* Tab 2: AI & Models */}
      {tab === "models" && (
        <div className="stack">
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
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
              {t.settings.modelsTitle}
            </h2>
            <div className="grid-3">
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
              <SerendieSelect
                id="settings-summary-target"
                label={t.settings.summaryTargetLabel}
                items={executionTargetOptions}
                value={settings.summaryTarget}
                onChange={(val) =>
                  onUpdateSettings({
                    summaryTarget: val as LocalSettingsState["summaryTarget"],
                  })
                }
              />
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="star" size="sm" className="sd-icon-primary" />
              {t.summaryEngine.title}
            </h2>
            <SummaryEngineCard
              locale={locale}
              settings={settings}
              models={models}
              onUpdateSettings={onUpdateSettings}
              onDownloadModel={(id) => onDownloadModel(id)}
            />
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="download" size="sm" className="sd-icon-primary" />
              {isJa ? "モデル" : "Models"}
            </h2>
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
          </section>
        </div>
      )}

      {/* Tab 3: Integrations & Optional Server */}
      {tab === "integrations" && (
        <div className="grid-2">
          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="cloud" size="sm" className="sd-icon-primary" />
              {t.settings.googleTitle}
            </h2>
            <div className="row">
              <StatusBadge tone="neutral">{isJa ? "準備中" : "Coming soon"}</StatusBadge>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="server" size="sm" className="sd-icon-primary" />
              {t.settings.serverTitle}
            </h2>
            <TextField
              fullWidth
              className="mono"
              value={settings.serverUrl}
              onChange={(e) => onUpdateSettings({ serverUrl: e.target.value })}
              placeholder="https://lectra.home.lan:8765"
            />
            <div className="row">
              <StatusBadge tone="neutral">{isJa ? "準備中" : "Coming soon"}</StatusBadge>
            </div>
          </section>
        </div>
      )}

      {/* Tab 4: Storage & Setup */}
      {tab === "storage" && (
        <div className="stack">
          <StorageLocationsCard locale={locale} />
          <section className="card stack">
            <h2 className="card-title">
              <SymIcon name="hard-drive" size="sm" className="sd-icon-primary" />
              {t.settings.privacyTitle}
            </h2>
            <div className="row-between">
              <label htmlFor="settings-retention-days" className="section-label">
                {isJa ? "音声の保持期間（日）" : "Audio retention (days)"}
              </label>
              <div className="sd-field-number">
                <TextField
                  id="settings-retention-days"
                  fullWidth
                  className="mono tabular-nums"
                  type="number"
                  min={7}
                  max={3650}
                  value={settings.retentionDays}
                  onChange={(e) =>
                    onUpdateSettings({
                      retentionDays: Math.max(7, Number(e.target.value) || 365),
                    })
                  }
                />
              </div>
            </div>
            <Divider color="light" />
            <div className="row-between">
              <div className="section-label">{isJa ? "初期設定" : "Setup"}</div>
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="refresh" size="xs" />}
                onClick={onOpenOnboarding}
              >
                {isJa ? "やり直す" : "Run Again"}
              </Button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
