import React, { useState } from "react";
import { Cloud, Cpu, ExternalLink, HardDrive, Mic, Server, ShieldCheck, Wand2 } from "lucide-react";
import { LocalSettingsState, ModelItem, SelfTestResult } from "../api/client";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { Locale, getMessages } from "../i18n";

type SettingsTab = "general" | "models" | "integrations" | "storage";

interface SettingsPageProps {
  locale: Locale;
  settings: LocalSettingsState;
  models: ModelItem[];
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onDownloadModel: (modelId: string, sourceUrl?: string, expectedSha256?: string) => void;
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
  settings,
  models,
  selfTestByModel,
  testingModelId,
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
            <label className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa
                    ? "Zoom 会議参加時の自動録音（許可済み会議のみ）"
                    : "Auto-record when joining Zoom meetings"}
                </div>
                <div className="muted">
                  {isJa
                    ? "初期OFF。Zoom のホーム画面だけでは録音を開始しません。"
                    : "Default OFF. Never starts while Zoom is idle on the home screen."}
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
                  {isJa ? "自分のマイク音声を別トラックで録音" : "Record own microphone on separate track"}
                </div>
                <div className="muted">
                  {isJa
                    ? "初期OFF。スピーカー返り音を防ぐためヘッドセット利用時推奨。"
                    : "Default OFF. Headset recommended to prevent speaker echo."}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.captureMic}
                onChange={() => onUpdateSettings({ captureMic: !settings.captureMic })}
              />
            </label>
            <div className="row" style={{ justifyContent: "space-between", paddingTop: 4 }}>
              <div>
                <div style={{ fontWeight: 500 }}>
                  {isJa ? "短時間切断の再接続猶予（秒）" : "Reconnect grace window (sec)"}
                </div>
                <div className="muted">
                  {isJa
                    ? "猶予内の再参加は同一セッションへ継続記録します（初期30秒）。"
                    : "Rejoining within this window resumes the same session."}
                </div>
              </div>
              <input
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
        </div>
      )}

      {/* Tab 2: AI & Models (Separated by Purpose, no "All" tab) */}
      {tab === "models" && (
        <div className="stack">
          <section className="card stack">
            <h2 className="card-title">
              <Cpu size={16} />
              {t.settings.modelsTitle}
            </h2>
            <div className="grid-2">
              <div>
                <label className="muted">Default ASR Model</label>
                <select
                  className="select"
                  value={settings.defaultAsrModel}
                  onChange={(e) => onUpdateSettings({ defaultAsrModel: e.target.value })}
                >
                  <option value="cohere-transcribe-2.0">Cohere Transcribe 2 (2B)</option>
                  <option value="cohere-transcribe-2.0-nano">Cohere Transcribe 2 Nano (450M)</option>
                  <option value="faster-whisper-large-v3">faster-whisper large-v3</option>
                </select>
              </div>
              <div>
                <label className="muted">Default Local Summary LLM (Ollama)</label>
                <select
                  className="select"
                  value={settings.defaultLlmModel}
                  onChange={(e) => onUpdateSettings({ defaultLlmModel: e.target.value })}
                >
                  <option value="qwen3:8b">Qwen3 8B（標準推奨 · RAM 16GB+）</option>
                  <option value="qwen3:4b">Qwen3 4B（軽量・高速）</option>
                  <option value="gemma3:4b">Gemma 3 4B（軽量・自然な日本語）</option>
                  <option value="qwen3:14b">Qwen3 14B（高精度 · RAM 24GB+）</option>
                </select>
              </div>
              <div>
                <label className="muted">ASR Execution Target</label>
                <select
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
                <label className="muted">Summary Execution Target</label>
                <select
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
        <section className="card stack">
          <h2 className="card-title">
            <HardDrive size={16} />
            {t.settings.privacyTitle}
          </h2>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <div style={{ fontWeight: 500 }}>
                {isJa ? "ローカル音声保持期間（日）" : "Local audio retention (days)"}
              </div>
              <div className="muted">
                {isJa
                  ? "元音声と文字データは独立管理されます。"
                  : "Audio and transcripts are managed independently."}
              </div>
            </div>
            <input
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
      )}
    </div>
  );
};
