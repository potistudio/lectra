import React, { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  HardDrive,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { ModelItem, SelfTestResult } from "../api/client";
import { Locale } from "../i18n";

export type ModelCategory = "asr" | "llm" | "embedding";

interface ModelDownloaderPanelProps {
  locale: Locale;
  models: ModelItem[];
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
  initialCategory?: ModelCategory;
  lockedCategory?: ModelCategory;
  onDownload: (
    modelId: string,
    quantization?: string,
    sourceUrl?: string,
    expectedSha256?: string
  ) => void;
  onCancel: (modelId: string) => void;
  onVerify: (modelId: string) => void;
  onDelete: (modelId: string) => void;
  onSelfTest: (modelId: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export const ModelDownloaderPanel: React.FC<ModelDownloaderPanelProps> = ({
  locale,
  models,
  selfTestByModel,
  testingModelId,
  initialCategory = "asr",
  lockedCategory,
  onDownload,
  onCancel,
  onVerify,
  onDelete,
  onSelfTest,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<ModelCategory>(initialCategory);
  const [selectedQuant, setSelectedQuant] = useState<Record<string, string>>({});
  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);
  const [sourceUrls, setSourceUrls] = useState<Record<string, string>>({});
  const [expectedHashes, setExpectedHashes] = useState<Record<string, string>>({});
  const isJa = locale === "ja";

  const activeCategory = lockedCategory ?? selectedCategory;
  const filtered = models.filter((m) => m.category === activeCategory);

  const statusLabel = (state: ModelItem["state"]) => {
    switch (state) {
      case "installed":
        return isJa ? "導入済" : "Installed";
      case "downloading":
        return isJa ? "ダウンロード中" : "Downloading";
      case "verifying":
        return isJa ? "検証中" : "Verifying";
      case "failed":
        return isJa ? "失敗" : "Failed";
      case "cancelled":
        return isJa ? "キャンセル済" : "Cancelled";
      default:
        return isJa ? "未取得" : "Not Installed";
    }
  };

  return (
    <div className="stack" style={{ gap: 12 }}>
      {!lockedCategory && (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            {(
              [
                ["asr", isJa ? "文字起こし (ASR)" : "Transcription (ASR)"],
                ["llm", isJa ? "要約 (LLM)" : "Summary (LLM)"],
                ["embedding", isJa ? "検索 (Embedding)" : "Search (Embedding)"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                className={`btn btn-sm ${activeCategory === id ? "btn-primary" : ""}`}
                onClick={() => setSelectedCategory(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="muted">
            <HardDrive size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            {isJa ? "本体と分離保存" : "Stored separately"}
          </span>
        </div>
      )}

      <div className="stack" style={{ gap: 10 }}>
        {filtered.map((model) => {
          const pct = Math.round(model.progress * 100);
          const testResult = selfTestByModel[model.model_id];
          const isBusy = model.state === "downloading" || model.state === "verifying";
          const currentQuant = selectedQuant[model.model_id] ?? model.selected_quantization;
          const activeVariant = model.available_quantizations.find((q) => q.id === currentQuant);
          const displayBytes =
            isBusy || model.state === "installed"
              ? model.total_bytes
              : (activeVariant?.approx_bytes ?? model.total_bytes);

          return (
            <div
              key={model.model_id}
              style={{
                padding: 14,
                borderRadius: 10,
                border: `1px solid ${model.state === "installed" ? "var(--success)" : "var(--border)"}`,
                background: "var(--bg-app)",
              }}
            >
              <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                <div>
                  <div className="row" style={{ gap: 6 }}>
                    <strong style={{ fontSize: 14 }}>{model.display_name}</strong>
                    <span className="tag">{model.recommended_profile}</span>
                    {model.is_default_recommended && (
                      <span className="status-pill local" style={{ padding: "1px 7px", fontSize: 11 }}>
                        {isJa ? "推奨" : "Recommended"}
                      </span>
                    )}
                  </div>
                  <div className="muted" style={{ marginTop: 4 }}>
                    {model.description}
                  </div>
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    {model.model_id} · {model.runtime} · {formatBytes(displayBytes)}
                    {currentQuant && currentQuant !== "default" ? ` · ${currentQuant}` : ""}
                    {model.sha256_short ? ` · sha256:${model.sha256_short}…` : ""}
                  </div>
                </div>

                <span
                  className={`status-pill ${
                    model.state === "installed"
                      ? "local"
                      : model.state === "failed"
                        ? "recording"
                        : isBusy
                          ? "warning"
                          : ""
                  }`}
                >
                  {model.state === "installed" && <CheckCircle2 size={12} />}
                  {model.state === "failed" && <AlertCircle size={12} />}
                  {statusLabel(model.state)}
                </span>
              </div>

              {(isBusy || (model.progress > 0 && model.state !== "installed")) && (
                <div style={{ marginTop: 10 }}>
                  <div
                    style={{
                      height: 7,
                      borderRadius: 999,
                      background: "var(--bg-subtle)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: `${pct}%`,
                        height: "100%",
                        background: model.state === "verifying" ? "var(--success)" : "var(--accent)",
                        transition: "width 180ms ease",
                      }}
                    />
                  </div>
                  <div className="row muted mono" style={{ justifyContent: "space-between", marginTop: 4 }}>
                    <span>
                      {formatBytes(model.downloaded_bytes)} / {formatBytes(model.total_bytes)}
                    </span>
                    <span>{pct}%</span>
                  </div>
                </div>
              )}

              {model.error && (
                <div className="status-pill recording" style={{ marginTop: 8, borderRadius: 6 }}>
                  {model.error}
                </div>
              )}

              {testResult && (
                <div
                  className={`status-pill ${testResult.ok ? "local" : "warning"}`}
                  style={{ marginTop: 8, borderRadius: 6 }}
                >
                  <ShieldCheck size={13} />
                  {testResult.message} ({testResult.elapsed_ms} ms)
                </div>
              )}

              <div className="row" style={{ marginTop: 10 }}>
                {model.state !== "installed" && !isBusy && (
                  <>
                    {model.available_quantizations.length > 1 && (
                      <select
                        className="select"
                        style={{ width: "auto", minWidth: 165, padding: "4px 8px", fontSize: 12 }}
                        value={currentQuant}
                        onChange={(e) =>
                          setSelectedQuant((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                        }
                        aria-label="Quantization"
                      >
                        {model.available_quantizations.map((q) => (
                          <option key={q.id} value={q.id}>
                            {q.label} · {formatBytes(q.approx_bytes)}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        onDownload(
                          model.model_id,
                          currentQuant,
                          sourceUrls[model.model_id]?.trim() || undefined,
                          expectedHashes[model.model_id]?.trim() || undefined
                        )
                      }
                    >
                      <Download size={13} />
                      {isJa ? "ダウンロード" : "Download"}
                    </button>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() =>
                        setExpandedSourceId((cur) => (cur === model.model_id ? null : model.model_id))
                      }
                    >
                      {isJa ? "URL / SHA-256 指定" : "Custom URL / SHA-256"}
                    </button>
                  </>
                )}

                {isBusy && (
                  <button className="btn btn-sm" onClick={() => onCancel(model.model_id)}>
                    <X size={13} />
                    {isJa ? "キャンセル" : "Cancel"}
                  </button>
                )}

                {model.state === "installed" && (
                  <>
                    <button
                      className="btn btn-sm"
                      disabled={testingModelId === model.model_id}
                      onClick={() => onSelfTest(model.model_id)}
                    >
                      <PlayCircle size={13} />
                      {testingModelId === model.model_id
                        ? isJa
                          ? "テスト中..."
                          : "Testing..."
                        : isJa
                          ? "動作テスト"
                          : "Self-Test"}
                    </button>
                    <button className="btn btn-sm" onClick={() => onVerify(model.model_id)}>
                      <RefreshCw size={13} />
                      {isJa ? "ハッシュ検証" : "Verify"}
                    </button>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => onDelete(model.model_id)}
                      style={{ marginLeft: "auto", color: "var(--recording)" }}
                    >
                      <Trash2 size={13} />
                      {isJa ? "削除" : "Delete"}
                    </button>
                  </>
                )}
              </div>

              {expandedSourceId === model.model_id && model.state !== "installed" && (
                <div className="grid-2" style={{ marginTop: 10, gap: 8 }}>
                  <input
                    className="input mono"
                    placeholder="https://... (HTTPS or localhost mirror)"
                    value={sourceUrls[model.model_id] ?? ""}
                    onChange={(e) =>
                      setSourceUrls((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                    }
                  />
                  <input
                    className="input mono"
                    placeholder="Optional expected SHA-256 (64 hex)"
                    value={expectedHashes[model.model_id] ?? ""}
                    onChange={(e) =>
                      setExpectedHashes((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                    }
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
