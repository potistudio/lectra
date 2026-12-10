import React, { useState } from "react";
import { Cloud, Cpu, ExternalLink, HardDrive, Mic, Server, ShieldCheck, Wand2 } from "lucide-react";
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
    { id: "general", label: isJa ? "一般・録音" : "General & Recording", icon: <Mic size={14} /> },
    { id: "models", label: isJa ? "AI・モデル管理" : "AI & Models", icon: <Cpu size={14} /> },
    { id: "integrations", label: isJa ? "外部連携・サーバー" : "Integrations", icon: <Server size={14} /> },
    { id: "storage", label: isJa ? "ストレージ・詳細" : "Storage & Setup", icon: <HardDrive size={14} /> },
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
                  {isJa
                    ? "Zoom のウィンドウ名から授業名を自動入力する"
                    : "Auto-fill lecture title from Zoom window"}
                </div>
                <div className="muted">
                  {isJa
                    ? "Zoom 会議ウィンドウのタイトルから授業名と一致科目を自動で補完します。"
                    : "Automatically sets the lecture title and matches registered courses."}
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
                  {isJa ? "短時間切断の再接続猶予（秒）" : "Reconnect grace window (sec)"}
                </label>
                <div className="muted">
                  {isJa
                    ? "猶予内の再参加は同一セッションへ継続記録します（初期30秒）。"
                    : "Rejoining within this window resumes the same session."}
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
            <h2 className="card-title">{isJa ? "macOS 権限設定" : "macOS Permissions"}</h2>
            <div className="row">
              <button className="btn btn-sm btn-primary" onClick={onRequestMicPermission}>
                <Mic size={13} />
                {isJa ? "マイク権限ダイアログを表示" : "Request Microphone Access"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("microphone")}>
                <ExternalLink size={12} />
                {isJa ? "マイク設定" : "Microphone Settings"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("audio_capture")}>
                <ExternalLink size={12} />
                {isJa ? "音声収録設定" : "Audio Capture Settings"}
              </button>
              <button className="btn btn-sm" onClick={() => onOpenPrivacySettings("screen_recording")}>
                <ExternalLink size={12} />
                {isJa ? "画面収録設定" : "Screen Recording"}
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
                <label htmlFor="settings-default-llm-model" className="muted" style={{ display: "block", marginBottom: 4 }}>
                  {t.settings.defaultLlmModelLabel}
                </label>
                <select
                  id="settings-default-llm-model"
                  className="select"
                  value={settings.defaultLlmModel}
                  onChange={(e) => onUpdateSettings({ defaultLlmModel: e.target.value })}
                >
                  <option value="qwen3.5:9b">Qwen 3.5 9B（標準推奨 · RAM 16GB+）</option>
                  <option value="qwen3.5:4b">Qwen 3.5 4B（軽量・高速）</option>
                  <option value="gemma3:4b">Gemma 3 4B（軽量・自然な日本語）</option>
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
                  <option value="local">local（既定）</option>
                  <option value="server_preferred">server_preferred（不可時はローカル代替）</option>
                  <option value="server_only">server_only（不可時は保留）</option>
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
                  <option value="local">local（既定）</option>
                  <option value="server_preferred">server_preferred</option>
                  <option value="server_only">server_only</option>
                </select>
              </div>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">{isJa ? "用途別モデル管理" : "Models by Purpose"}</h2>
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
            <div className="muted">
              OAuth 2.0 PKCE + ループバック方式・最小スコープ <code>drive.file</code>。
            </div>
            <div className="row">
              <span className="status-pill">未連携</span>
              <button className="btn btn-sm" disabled>
                Google OAuth を構成（準備中）
              </button>
            </div>
          </section>

          <section className="card stack">
            <h2 className="card-title">
              <Server size={16} />
              {t.settings.serverTitle}
            </h2>
            <div className="muted">
              接続しただけで既存データを自動送信することはありません。
            </div>
            <input
              className="input mono"
              value={settings.serverUrl}
              onChange={(e) => onUpdateSettings({ serverUrl: e.target.value })}
              placeholder="https://lectra.home.lan:8765"
            />
            <div className="row">
              <span className="status-pill">未接続</span>
              <button className="btn btn-sm" disabled>
                接続テスト（準備中）
              </button>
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
                {isJa ? "ローカル音声保持期間（日）" : "Local audio retention (days)"}
              </label>
              <div className="muted">
                {isJa
                  ? "元音声と文字データは独立管理されます。"
                  : "Audio and transcripts are managed independently."}
              </div>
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
              <div style={{ fontWeight: 500 }}>
                {isJa ? "初期セットアップウィザード" : "Initial Setup Wizard"}
              </div>
              <div className="muted">
                {isJa
                  ? "権限チェックやモデル構成をもう一度やり直せます。"
                  : "Re-run permissions and model preset setup."}
              </div>
            </div>
            <button className="btn btn-sm" onClick={onOpenOnboarding}>
              <Wand2 size={13} />
              {isJa ? "ウィザードを開く" : "Open Wizard"}
            </button>
          </div>
          <div className="status-pill local" style={{ borderRadius: 8 }}>
            <ShieldCheck size={14} />
            {isJa
              ? "APIキー・トークンはローカルDBや診断ログに保存・出力されません。"
              : "API keys and tokens are never stored in SQLite or diagnostic logs."}
          </div>
        </section>
        </div>
      )}
    </div>
  );
};
