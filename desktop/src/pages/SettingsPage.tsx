import React, { useState } from "react";
import { Cloud, Cpu, ExternalLink, HardDrive, Mic, Server, Sparkles, Wand2 } from "lucide-react";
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

  const tabs: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
    { id: "general", label: isJa ? "録音" : "Recording", icon: <Mic size={14} /> },
    { id: "models", label: isJa ? "AI・モデル" : "AI & Models", icon: <Cpu size={14} /> },
    { id: "integrations", label: isJa ? "連携" : "Integrations", icon: <Server size={14} /> },
    { id: "storage", label: isJa ? "ストレージ" : "Storage", icon: <HardDrive size={14} /> },
  ];

  return (
    <div className="stack">
      {/* Category Tabs so opening Settings lands on General & Recording, not a giant download list */}
      <div className="row">
        {tabs.map((item) => (
          <button
            key={item.id}
            className={`btn ${tab === item.id ? "btn-primary" : ""}`}
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab 1: General & Recording (Default) */}
      {tab === "general" && (
        <div className="stack">
          <section className="card stack">
            <h2 className="card-title">
              <Mic size={16} />
              {t.settings.recordingTitle}
            </h2>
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
            <div className="row" style={{ justifyContent: "space-between", paddingTop: 4 }}>
              <div>
                <label htmlFor="settings-zoom-grace" style={{ fontWeight: 500, display: "block" }}>
                  {isJa ? "再接続の猶予（秒）" : "Reconnect grace (sec)"}
                </label>
                <div className="muted">
                  {isJa
                    ? "この時間内に会議へ戻れば、同じ録音を続けます。"
                    : "Rejoining within this time continues the same recording."}
                </div>
              </div>
              <input
                id="settings-zoom-grace"
                className="input mono"
                type="number"
                style={{ width: 96 }}
                min={5}
                max={300}
                value={settings.zoomGraceSeconds}
                onChange={(e) =>
                  onUpdateSettings({ zoomGraceSeconds: Math.max(5, Number(e.target.value) || 30) })
                }
              />
            </div>
          </section>

          {showMacPermissions && (
          <section className="card stack">
            <h2 className="card-title">{isJa ? "macOS の権限" : "macOS Permissions"}</h2>
            <div className="row">
              <button className="btn btn-sm btn-primary" onClick={onRequestMicPermission}>
                <Mic size={13} />
                {isJa ? "マイクを許可" : "Allow Microphone"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("microphone")}>
                <ExternalLink size={12} />
                {isJa ? "マイク設定" : "Microphone Settings"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("audio_capture")}>
                <ExternalLink size={12} />
                {isJa ? "システム音声の設定" : "System Audio Settings"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("screen_recording")}>
                <ExternalLink size={12} />
                {isJa ? "画面収録の設定" : "Screen Recording Settings"}
              </button>
            </div>
          </section>
          )}
        </div>
      )}

      {/* Tab 2: AI & Models (Separated by Purpose, no "All" tab) */}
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
              <Cpu size={16} aria-hidden="true" />
              {t.settings.modelsTitle}
            </h2>
            <div className="grid-2">
              <div>
                <label htmlFor="settings-default-asr-model" className="muted" style={{ display: "block", marginBottom: 4 }}>
                  {t.settings.defaultAsrModelLabel}
                </label>
                <select
                  id="settings-default-asr-model"
                  className="select"
                  value={
                    settings.defaultAsrModel === "cohere-transcribe-2.0-nano"
                      ? "cohere-transcribe-2.0-nano"
                      : "cohere-transcribe-2.0"
                  }
                  onChange={(e) => onUpdateSettings({ defaultAsrModel: e.target.value })}
                >
                  <option value="cohere-transcribe-2.0">{t.settings.cohere2bOption}</option>
                  <option value="cohere-transcribe-2.0-nano">{t.settings.cohereNanoOption}</option>
                </select>
              </div>
              <div>
                <label htmlFor="settings-asr-target" className="muted" style={{ display: "block", marginBottom: 4 }}>
                  {t.settings.asrTargetLabel}
                </label>
                <select
                  id="settings-asr-target"
                  className="select"
                  value={settings.asrTarget}
                  onChange={(e) =>
                    onUpdateSettings({
                      asrTarget: e.target.value as LocalSettingsState["asrTarget"],
                    })
                  }
                >
                  <option value="local">{isJa ? "この PC" : "This PC"}</option>
                  <option value="server_preferred">{isJa ? "サーバー優先" : "Server preferred"}</option>
                  <option value="server_only">{isJa ? "サーバーのみ" : "Server only"}</option>
                </select>
              </div>
              <div>
                <label htmlFor="settings-summary-target" className="muted" style={{ display: "block", marginBottom: 4 }}>
                  {t.settings.summaryTargetLabel}
                </label>
                <select
                  id="settings-summary-target"
                  className="select"
                  value={settings.summaryTarget}
                  onChange={(e) =>
                    onUpdateSettings({
                      summaryTarget: e.target.value as LocalSettingsState["summaryTarget"],
                    })
                  }
                >
                  <option value="local">{isJa ? "この PC" : "This PC"}</option>
                  <option value="server_preferred">{isJa ? "サーバー優先" : "Server preferred"}</option>
                  <option value="server_only">{isJa ? "サーバーのみ" : "Server only"}</option>
                </select>
              </div>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <Sparkles size={16} aria-hidden="true" />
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
            <h2 className="card-title">{isJa ? "モデル" : "Models"}</h2>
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
              <Cloud size={16} />
              {t.settings.googleTitle}
            </h2>
            <div className="row">
              <span className="status-pill">{isJa ? "準備中" : "Coming soon"}</span>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <Server size={16} />
              {t.settings.serverTitle}
            </h2>
            <input
              className="input mono"
              value={settings.serverUrl}
              onChange={(e) => onUpdateSettings({ serverUrl: e.target.value })}
              placeholder="https://lectra.home.lan:8765"
            />
            <div className="row">
              <span className="status-pill">{isJa ? "準備中" : "Coming soon"}</span>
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
            <HardDrive size={16} />
            {t.settings.privacyTitle}
          </h2>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <label htmlFor="settings-retention-days" style={{ fontWeight: 500, display: "block" }}>
                {isJa ? "音声の保持期間（日）" : "Audio retention (days)"}
              </label>
            </div>
            <input
              id="settings-retention-days"
              className="input mono"
              type="number"
              style={{ width: 96 }}
              min={7}
              max={3650}
              value={settings.retentionDays}
              onChange={(e) =>
                onUpdateSettings({ retentionDays: Math.max(7, Number(e.target.value) || 365) })
              }
            />
          </div>
          <div className="row" style={{ justifyContent: "space-between", paddingTop: 8, borderTop: "1px solid var(--border)" }}>
            <div>
              <div style={{ fontWeight: 500 }}>{isJa ? "初期設定" : "Setup"}</div>
            </div>
            <button className="btn btn-sm" onClick={onOpenOnboarding}>
              <Wand2 size={13} />
              {isJa ? "やり直す" : "Run Again"}
            </button>
          </div>
        </section>
        </div>
      )}
    </div>
  );
};
