import React, { useId, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Info,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { ModelItem, SelfTestResult } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { QuantizationSelector, formatDownloadBytes } from "./QuantizationSelector";

export type ModelCategory = "asr" | "llm" | "embedding";

interface ModelDownloaderPanelProps {
  locale: Locale;
  models: ModelItem[];
  selfTestByModel: Record<string, SelfTestResult | undefined>;
  testingModelId: string | null;
  initialCategory?: ModelCategory;
  lockedCategory?: ModelCategory;
  /** Engine-aware recommended ASR model id (e.g. 2B on GPU, Nano on CPU). */
  recommendedAsrModelId?: string | null;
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

export const ModelDownloaderPanel: React.FC<ModelDownloaderPanelProps> = ({
  locale,
  models,
  selfTestByModel,
  testingModelId,
  initialCategory = "asr",
  lockedCategory,
  recommendedAsrModelId,
  onDownload,
  onCancel,
  onVerify,
  onDelete,
  onSelfTest,
}) => {
  const reactId = useId();
  const [selectedCategory, setSelectedCategory] = useState<ModelCategory>(initialCategory);
  const [selectedQuant, setSelectedQuant] = useState<Record<string, string>>({});
  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);
  const [expandedQuantChangeId, setExpandedQuantChangeId] = useState<string | null>(null);
  const [sourceUrls, setSourceUrls] = useState<Record<string, string>>({});
  const [expectedHashes, setExpectedHashes] = useState<Record<string, string>>({});
  const t = getMessages(locale);

  const activeCategory = lockedCategory ?? selectedCategory;
  const filtered = models.filter((m) => m.category === activeCategory);

  const renderStatusIcon = (state: ModelItem["state"], isOutdated: boolean) => {
    if (isOutdated) return <AlertTriangle size={12} aria-hidden="true" />;
    switch (state) {
      case "installed":
        return <CheckCircle2 size={12} aria-hidden="true" />;
      case "failed":
        return <AlertCircle size={12} aria-hidden="true" />;
      case "cancelled":
        return <XCircle size={12} aria-hidden="true" />;
      case "verifying":
        return <ShieldCheck size={12} aria-hidden="true" />;
      case "downloading":
        return <Download size={12} aria-hidden="true" />;
      default:
        return <Info size={12} aria-hidden="true" />;
    }
  };

  return (
    <div className="stack" style={{ gap: 12 }}>
      {!lockedCategory && (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row" role="tablist" aria-label={t.settings.modelsTitle}>
            {(
              [
                ["asr", t.models.catAsr],
                ["llm", t.models.catLlm],
                ["embedding", t.models.catEmbedding],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeCategory === id}
                className={`btn btn-sm ${activeCategory === id ? "btn-primary" : ""}`}
                onClick={() => setSelectedCategory(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="stack" style={{ gap: 12 }}>
        {filtered.map((model) => {
          const pct = Math.min(100, Math.max(0, Math.round(model.progress * 100)));
          const testResult = selfTestByModel[model.model_id];
          const isBusy = model.state === "downloading" || model.state === "verifying";
          const isOutdated = model.state === "failed" && model.verification === "outdated";
          const defaultQuant =
            model.available_quantizations.find((q) => q.is_default)?.id ??
            model.selected_quantization;
          const currentQuant = selectedQuant[model.model_id] ?? model.selected_quantization ?? defaultQuant;
          const activeVariant = model.available_quantizations.find((q) => q.id === currentQuant);
          const displayBytes =
            isBusy || model.state === "installed"
              ? model.total_bytes
              : (activeVariant?.approx_bytes ?? model.total_bytes);

          const isRecommended =
            model.category === "asr" && recommendedAsrModelId
              ? model.model_id === recommendedAsrModelId
              : model.is_default_recommended;

          const safeId = `${reactId}-${model.model_id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
          const statusText = isOutdated ? t.models.outdatedBadge : t.models.states[model.state];
          const statusTone = isOutdated
            ? "warning"
            : model.state === "installed"
              ? "local"
              : model.state === "failed"
                ? "recording"
                : isBusy
                  ? "warning"
                  : "";

          const borderColor = isOutdated
            ? "var(--warning)"
            : model.state === "installed"
              ? "var(--success)"
              : "var(--border)";

          const quantChangeOpen = expandedQuantChangeId === model.model_id;

          return (
            <div
              key={model.model_id}
              className="stack"
              style={{
                padding: 14,
                gap: 10,
                borderRadius: 10,
                border: `1px solid ${borderColor}`,
                background: "var(--bg-app)",
              }}
            >
              <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                <div>
                  <div className="row" style={{ gap: 6 }}>
                    <strong style={{ fontSize: 14 }}>{model.display_name}</strong>
                    {model.recommended_profile && <span className="tag">{model.recommended_profile}</span>}
                    {isRecommended && (
                      <span className="status-pill local" style={{ padding: "1px 7px", fontSize: 11 }}>
                        <CheckCircle2 size={11} aria-hidden="true" />
                        {model.category === "asr" && recommendedAsrModelId
                          ? t.models.recommendedForEngine
                          : t.models.recommended}
                      </span>
                    )}
                  </div>
                  {t.models.descriptions[model.model_id as keyof typeof t.models.descriptions] && (
                    <div className="muted" style={{ marginTop: 4 }}>
                      {t.models.descriptions[model.model_id as keyof typeof t.models.descriptions]}
                    </div>
                  )}
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    {model.model_id} · {model.runtime} · {formatDownloadBytes(displayBytes)}
                    {currentQuant && currentQuant !== "default" ? ` · ${currentQuant}` : ""}
                    {model.sha256_short ? ` · sha256:${model.sha256_short}…` : ""}
                  </div>
                </div>

                <span className={`status-pill ${statusTone}`}>
                  {renderStatusIcon(model.state, isOutdated)}
                  <span>{statusText}</span>
                </span>
              </div>

              {/* Outdated MLX format notice */}
              {isOutdated && (
                <div className="callout warning" role="status">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <div className="stack" style={{ gap: 2 }}>
                    <strong style={{ fontSize: 13 }}>{t.models.outdatedNotice}</strong>
                    {model.error && <span className="callout-body muted">{model.error}</span>}
                  </div>
                </div>
              )}

              {/* Generic error (for non-outdated failures) */}
              {!isOutdated && model.error && (
                <div className="callout error" role="alert">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span className="callout-body">{model.error}</span>
                </div>
              )}

              {/* Download / Verify Progress Bar */}
              {(isBusy || (model.progress > 0 && model.state !== "installed")) && (
                <div className="stack" style={{ gap: 4 }} aria-live="polite">
                  <div
                    className="progress-track"
                    role="progressbar"
                    aria-label={t.models.progressAriaLabel.replace("{name}", model.display_name)}
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuetext={`${statusText} ${pct}%`}
                  >
                    <div
                      className={`progress-fill ${model.state === "verifying" ? "verifying" : ""}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="row muted mono" style={{ justifyContent: "space-between" }}>
                    <span>
                      {formatDownloadBytes(model.downloaded_bytes)} / {formatDownloadBytes(model.total_bytes)}
                    </span>
                    <span>{pct}%</span>
                  </div>
                </div>
              )}

              {/* Quantization Selector with numbers (shown before install, on outdated/failed, or cancelled) */}
              {model.state !== "installed" && !isBusy && model.available_quantizations.length > 1 && (
                <QuantizationSelector
                  locale={locale}
                  modelId={model.model_id}
                  options={model.available_quantizations}
                  value={currentQuant}
                  onChange={(quantId) =>
                    setSelectedQuant((prev) => ({ ...prev, [model.model_id]: quantId }))
                  }
                />
              )}

              {/* Self-test result */}
              {testResult && (
                <div
                  className={`callout ${testResult.ok ? "success" : "warning"}`}
                  role={testResult.ok ? "status" : "alert"}
                >
                  {testResult.ok ? (
                    <ShieldCheck size={14} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={14} aria-hidden="true" />
                  )}
                  <span className="callout-body">
                    {testResult.message} ({testResult.elapsed_ms} ms)
                  </span>
                </div>
              )}

              {/* Action Buttons */}
              <div className="row">
                {model.state !== "installed" && !isBusy && (
                  <>
                    <button
                      type="button"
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
                      {isOutdated ? (
                        <RefreshCw size={13} aria-hidden="true" />
                      ) : (
                        <Download size={13} aria-hidden="true" />
                      )}
                      {isOutdated ? t.models.redownload : t.models.download}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      aria-expanded={expandedSourceId === model.model_id}
                      aria-controls={`${safeId}-custom-source`}
                      onClick={() =>
                        setExpandedSourceId((cur) => (cur === model.model_id ? null : model.model_id))
                      }
                    >
                      {t.models.customSource}
                    </button>
                  </>
                )}

                {isBusy && (
                  <button type="button" className="btn btn-sm" onClick={() => onCancel(model.model_id)}>
                    <X size={13} aria-hidden="true" />
                    {t.models.cancel}
                  </button>
                )}

                {model.state === "installed" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={testingModelId === model.model_id}
                      onClick={() => onSelfTest(model.model_id)}
                    >
                      <PlayCircle size={13} aria-hidden="true" />
                      {testingModelId === model.model_id ? t.models.testing : t.models.selfTest}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => onVerify(model.model_id)}>
                      <RefreshCw size={13} aria-hidden="true" />
                      {t.models.verify}
                    </button>
                    {model.available_quantizations.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-expanded={quantChangeOpen}
                        aria-controls={`${safeId}-change-quant`}
                        onClick={() =>
                          setExpandedQuantChangeId((cur) => (cur === model.model_id ? null : model.model_id))
                        }
                      >
                        {quantChangeOpen ? (
                          <ChevronUp size={13} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={13} aria-hidden="true" />
                        )}
                        {quantChangeOpen
                          ? t.quantization.changeQuantHide
                          : t.quantization.changeQuantShow}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => onDelete(model.model_id)}
                      style={{ marginLeft: "auto", color: "var(--recording)" }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      {t.models.delete}
                    </button>
                  </>
                )}
              </div>

              {/* Optional Quantization Switcher for Already-Installed Models */}
              {model.state === "installed" && quantChangeOpen && model.available_quantizations.length > 1 && (
                <div
                  id={`${safeId}-change-quant`}
                  className="stack"
                  style={{ gap: 10, paddingTop: 8, borderTop: "1px solid var(--border)" }}
                >
                  <QuantizationSelector
                    locale={locale}
                    modelId={`${model.model_id}-reinstall`}
                    options={model.available_quantizations}
                    value={currentQuant}
                    onChange={(quantId) =>
                      setSelectedQuant((prev) => ({ ...prev, [model.model_id]: quantId }))
                    }
                  />
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setExpandedQuantChangeId(null);
                        onDownload(model.model_id, currentQuant);
                      }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      {t.quantization.redownloadWithQuant}
                    </button>
                  </div>
                </div>
              )}

              {/* Custom URL / SHA-256 Inputs */}
              {expandedSourceId === model.model_id && model.state !== "installed" && (
                <div id={`${safeId}-custom-source`} className="grid-2" style={{ gap: 8 }}>
                  <div>
                    <label htmlFor={`${safeId}-url`} className="muted" style={{ display: "block", marginBottom: 3 }}>
                      {t.models.sourceUrlLabel}
                    </label>
                    <input
                      id={`${safeId}-url`}
                      className="input mono"
                      placeholder="https://... (HTTPS or localhost mirror)"
                      value={sourceUrls[model.model_id] ?? ""}
                      onChange={(e) =>
                        setSourceUrls((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                      }
                    />
                  </div>
                  <div>
                    <label htmlFor={`${safeId}-sha`} className="muted" style={{ display: "block", marginBottom: 3 }}>
                      {t.models.expectedHashLabel}
                    </label>
                    <input
                      id={`${safeId}-sha`}
                      className="input mono"
                      placeholder="64 hex chars"
                      value={expectedHashes[model.model_id] ?? ""}
                      onChange={(e) =>
                        setExpectedHashes((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
