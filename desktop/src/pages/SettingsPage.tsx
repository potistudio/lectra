import React from "react";
import { Cloud, Cpu, Download, HardDrive, Mic, Server, ShieldCheck, Wand2 } from "lucide-react";
import { LocalSettingsState, ModelItem, SelfTestResult } from "../api/client";
import { ModelDownloaderPanel } from "../components/ModelDownloaderPanel";
import { Locale, getMessages } from "../i18n";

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
  onOpenOnboarding,
}) => {
  const t = getMessages(locale);

  return (
    <div className="stack">
      {/* In-App Model Downloader & Verification */}
      <section className="card stack">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h2 className="card-title">
            <Download size={16} />
            {locale === "ja" ? "アプリ内モデル管理・ダウンロード" : "In-App Model Manager & Downloader"}
          </h2>
          <button className="btn btn-sm" onClick={onOpenOnboarding}>
            <Wand2 size={13} />
            {locale === "ja" ? "初期セットアップウィザードを開く" : "Open Setup Wizard"}
          </button>
        </div>

        <ModelDownloaderPanel
          locale={locale}
          models={models}
          selfTestByModel={selfTestByModel}
          testingModelId={testingModelId}
          onDownload={onDownloadModel}
          onCancel={onCancelDownload}
          onVerify={onVerifyModel}
          onDelete={onDeleteModel}
          onSelfTest={onSelfTestModel}
        />
      </section>

      {/* Models & Execution Targets */}
      <section className="card stack">
        <h2 className="card-title">
          <Cpu size={16} />
          {t.settings.modelsTitle}
        </h2>
        <div className="grid-2">
          <div>
            <label className="muted">Default ASR Model (Local)</label>
            <select
              className="select"
              value={settings.defaultAsrModel}
              onChange={(e) => onUpdateSettings({ defaultAsrModel: e.target.value })}
            >
              <option value="cohere-transcribe-2.0">Cohere Transcribe 2 (2B · MLX/CUDA)</option>
              <option value="cohere-transcribe-2.0-nano">Cohere Transcribe 2 Nano (450M · Low RAM)</option>
              <option value="faster-whisper-large-v3">faster-whisper (Plugin)</option>
            </select>
          </div>
          <div>
            <label className="muted">Default Local LLM (Ollama)</label>
            <select
              className="select"
              value={settings.defaultLlmModel}
              onChange={(e) => onUpdateSettings({ defaultLlmModel: e.target.value })}
            >
              <option value="qwen2.5:7b-instruct-q4">Qwen 2.5 7B Instruct (Q4)</option>
              <option value="gemma3:4b-it-q4">Gemma 3 4B (Low Memory)</option>
              <option value="llama3.1:8b-instruct-q4">Llama 3.1 8B Instruct (Q4)</option>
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
              <option value="local">local（既定・完全オフライン）</option>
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
              <option value="local">local（既定・完全オフライン）</option>
              <option value="server_preferred">server_preferred</option>
              <option value="server_only">server_only</option>
            </select>
          </div>
        </div>
      </section>

      {/* Recording & Zoom Rules */}
      <section className="card stack">
        <h2 className="card-title">
          <Mic size={16} />
          {t.settings.recordingTitle}
        </h2>
        <label className="toggle-row" style={{ cursor: "pointer" }}>
          <div>
            <div style={{ fontWeight: 500 }}>Zoom 会議参加時の自動録音（許可済み会議のみ）</div>
            <div className="muted">初期OFF。プロセス起動だけでは録音せず、SDK会議状態通知のみ使用。</div>
          </div>
          <input
            type="checkbox"
            checked={settings.autoRecordZoom}
            onChange={() => onUpdateSettings({ autoRecordZoom: !settings.autoRecordZoom })}
          />
        </label>
        <label className="toggle-row" style={{ cursor: "pointer" }}>
          <div>
            <div style={{ fontWeight: 500 }}>自分のマイク音声を別トラックで録音</div>
            <div className="muted">初期OFF。スピーカー返り音による二重録音を防ぐためヘッドセット推奨。</div>
          </div>
          <input
            type="checkbox"
            checked={settings.captureMic}
            onChange={() => onUpdateSettings({ captureMic: !settings.captureMic })}
          />
        </label>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <div style={{ fontWeight: 500 }}>短時間切断の再接続猶予（秒）</div>
            <div className="muted">猶予内の再参加は同一セッションへ継続記録（初期30秒）。</div>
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

      {/* Optional Google Workspace & Optional Server */}
      <div className="grid-2">
        <section className="card stack">
          <h2 className="card-title">
            <Cloud size={16} />
            {t.settings.googleTitle}
          </h2>
          <div className="muted">
            OAuth 2.0 PKCE + ループバック方式・最小スコープ <code>drive.file</code>。未連携でもローカル機能は完全に利用できます。
          </div>
          <div className="row">
            <span className="status-pill">
              {settings.googleConnected ? "連携済み" : "未連携（既定）"}
            </span>
            <button
              className="btn btn-sm"
              onClick={() => onUpdateSettings({ googleConnected: !settings.googleConnected })}
            >
              {settings.googleConnected ? "連携解除" : "Google OAuth を構成"}
            </button>
          </div>
        </section>

        <section className="card stack">
          <h2 className="card-title">
            <Server size={16} />
            {t.settings.serverTitle}
          </h2>
          <div className="muted">
            接続しただけで既存データを自動送信しません。`GET /v1/capabilities` で互換性確認後にセッション単位で同期します。
          </div>
          <input
            className="input mono"
            value={settings.serverUrl}
            onChange={(e) => onUpdateSettings({ serverUrl: e.target.value })}
            placeholder="https://lectra.home.lan:8765"
          />
          <div className="row">
            <span className="status-pill">
              {settings.serverConnected ? "接続中" : "未接続（既定）"}
            </span>
            <button
              className="btn btn-sm"
              disabled={!settings.serverUrl.trim()}
              onClick={() => onUpdateSettings({ serverConnected: !settings.serverConnected })}
            >
              {settings.serverConnected ? "切断" : "接続テスト"}
            </button>
          </div>
        </section>
      </div>

      {/* Privacy & Retention */}
      <section className="card stack">
        <h2 className="card-title">
          <HardDrive size={16} />
          {t.settings.privacyTitle}
        </h2>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <div style={{ fontWeight: 500 }}>ローカル音声保持期間（日）</div>
            <div className="muted">元音声と文字データは独立管理。削除時は同期先バックアップ残存を明示。</div>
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
        <div className="status-pill local" style={{ borderRadius: 8 }}>
          <ShieldCheck size={14} />
          APIキー・トークンはOSセキュアストア（Keychain / Credential Manager）に保管され、診断ログに本文・音声・秘密情報は出力されません。
        </div>
      </section>
    </div>
  );
};
