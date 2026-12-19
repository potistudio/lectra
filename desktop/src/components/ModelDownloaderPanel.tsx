import React, { useId, useState } from "react";
import { Banner, Button, Divider, ProgressIndicator, TabItem, Tabs, TextField } from "@serendie/ui";
import { isTauriRuntime, ModelItem, SelfTestResult } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { QuantizationSelector, formatDownloadBytes } from "./QuantizationSelector";
import { StatusBadge, StatusTone, SymIcon, SymbolName } from "./SerendieControls";

export type ModelCategory = "asr" | "llm";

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

  const statusIconName = (state: ModelItem["state"], isOutdated: boolean): SymbolName => {
    if (isOutdated) return "alert-triangle";
    switch (state) {
      case "installed":
        return "check-circle";
      case "failed":
        return "alert-circle";
      case "cancelled":
        return "close-circle";
      case "verifying":
        return "check-shield";
      case "downloading":
        return "download";
      default:
        return "information";
    }
  };

  return (
    <div className="stack-sm">
      {!lockedCategory && (
        <Tabs
          value={activeCategory}
          onValueChange={(details) => {
            if (details.value === "asr" || details.value === "llm") {
              setSelectedCategory(details.value);
            }
          }}
        >
          <TabItem title={t.models.catAsr} value="asr" />
          <TabItem title={t.models.catLlm} value="llm" />
        </Tabs>
      )}

      <div className="stack-sm">
        {filtered.map((model) => {
          const moonshine = model.model_id.startsWith("moonshine-");
          const pct = Math.min(100, Math.max(0, Math.round(model.progress * 100)));
          const testResult = selfTestByModel[model.model_id];
          const isBusy = model.state === "downloading" || model.state === "verifying";
          const isOutdated = model.state === "failed" && model.verification === "outdated";
          const defaultQuant =
            model.available_quantizations.find((q) => q.is_default)?.id ??
            model.selected_quantization;
          const currentQuant =
            selectedQuant[model.model_id] ?? model.selected_quantization ?? defaultQuant;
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
          const statusTone: StatusTone = isOutdated
            ? "notice"
            : model.state === "installed"
              ? "positive"
              : model.state === "failed"
                ? "negative"
                : isBusy
                  ? "notice"
                  : "neutral";

          const stateBorderClass = isOutdated
            ? " card-state-notice"
            : model.state === "installed"
              ? " card-state-positive"
              : "";

          const quantChangeOpen = expandedQuantChangeId === model.model_id;

          return (
            <div key={model.model_id} className={`card-subtle stack-sm${stateBorderClass}`}>
              <div className="row-between row-start">
                <div className="stack-xs">
                  <div className="row">
                    <strong className="section-label">{model.display_name}</strong>
                    {model.recommended_profile && (
                      <StatusBadge tone="neutral" size="small">
                        {model.recommended_profile}
                      </StatusBadge>
                    )}
                    {isRecommended && (
                      <StatusBadge tone="positive" size="small" icon="check-circle">
                        {model.category === "asr" && recommendedAsrModelId
                          ? t.models.recommendedForEngine
                          : t.models.recommended}
                      </StatusBadge>
                    )}
                  </div>
                  {t.models.descriptions[model.model_id as keyof typeof t.models.descriptions] && (
                    <div className="muted">
                      {t.models.descriptions[model.model_id as keyof typeof t.models.descriptions]}
                    </div>
                  )}
                  <div className="muted mono tabular-nums">
                    {model.model_id} · {model.runtime} · {formatDownloadBytes(displayBytes)}
                    {currentQuant && currentQuant !== "default" ? ` · ${currentQuant}` : ""}
                    {model.sha256_short ? ` · sha256:${model.sha256_short}…` : ""}
                  </div>
                </div>

                <StatusBadge tone={statusTone} icon={statusIconName(model.state, isOutdated)}>
                  {statusText}
                </StatusBadge>
              </div>

              {/* Outdated MLX format notice */}
              {isOutdated && (
                <Banner
                  type="warning"
                  title={t.models.outdatedNotice}
                  description={model.error ?? t.models.outdatedNotice}
                />
              )}

              {/* Generic error */}
              {!isOutdated && model.error && (
                <Banner
                  type="error"
                  title={locale === "ja" ? "エラー" : "Error"}
                  description={model.error}
                />
              )}

              {/* Download / Verify Progress Bar */}
              {(isBusy || (model.progress > 0 && model.state !== "installed")) && (
                <div className="stack-xs" aria-live="polite">
                  <ProgressIndicator
                    type="linear"
                    size="small"
                    value={pct}
                    max={100}
                    className="sd-progress-full"
                    aria-label={t.models.progressAriaLabel.replace("{name}", model.display_name)}
                  />
                  <div className="row-between muted mono tabular-nums">
                    <span>
                      {formatDownloadBytes(model.downloaded_bytes)} /{" "}
                      {formatDownloadBytes(model.total_bytes)}
                    </span>
                    <span>{pct}%</span>
                  </div>
                </div>
              )}

              {/* Quantization Selector or Read-Only Specs Table (e.g. Moonshine) */}
              {!isBusy &&
                (model.available_quantizations.length > 1
                  ? model.state !== "installed"
                  : model.available_quantizations.length === 1 &&
                    model.available_quantizations.some(
                      (q) =>
                        q.peak_memory_bytes !== null ||
                        q.cer_percent !== undefined ||
                        q.wer_percent !== null ||
                        q.benchmark_score !== undefined
                    )) && (
                  <QuantizationSelector
                    locale={locale}
                    modelId={model.model_id}
                    category={model.category}
                    options={model.available_quantizations}
                    value={currentQuant}
                    readOnly={model.available_quantizations.length === 1}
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
                  <SymIcon
                    name={testResult.ok ? "check-shield" : "alert-triangle"}
                    size="sm"
                    className={testResult.ok ? "sd-icon-positive" : "sd-icon-notice"}
                  />
                  <span className="tabular-nums">
                    {testResult.message} ({testResult.elapsed_ms} ms)
                  </span>
                </div>
              )}

              {/* Action Buttons */}
              <div className="row">
                {model.state !== "installed" && !isBusy && (
                  <>
                    <Button
                      type="button"
                      styleType="filled"
                      size="small"
                      disabled={moonshine && !isTauriRuntime()}
                      leftIcon={<SymIcon name={isOutdated ? "refresh" : "download"} size="xs" />}
                      onClick={() =>
                        onDownload(
                          model.model_id,
                          currentQuant,
                          sourceUrls[model.model_id]?.trim() || undefined,
                          expectedHashes[model.model_id]?.trim() || undefined
                        )
                      }
                    >
                      {isOutdated ? t.models.redownload : t.models.download}
                    </Button>
                    {!moonshine && (
                      <Button
                        type="button"
                        styleType="ghost"
                        size="small"
                        aria-expanded={expandedSourceId === model.model_id}
                        aria-controls={`${safeId}-custom-source`}
                        onClick={() =>
                          setExpandedSourceId((cur) =>
                            cur === model.model_id ? null : model.model_id
                          )
                        }
                      >
                        {t.models.customSource}
                      </Button>
                    )}
                  </>
                )}

                {isBusy && !(moonshine && model.state === "verifying") && (
                  <Button
                    type="button"
                    styleType="outlined"
                    size="small"
                    leftIcon={<SymIcon name="close" size="xs" />}
                    onClick={() => onCancel(model.model_id)}
                  >
                    {t.models.cancel}
                  </Button>
                )}

                {model.state === "installed" && (
                  <>
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      disabled={testingModelId === model.model_id}
                      leftIcon={<SymIcon name="play-circle" size="xs" />}
                      onClick={() => onSelfTest(model.model_id)}
                    >
                      {testingModelId === model.model_id ? t.models.testing : t.models.selfTest}
                    </Button>
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="refresh" size="xs" />}
                      onClick={() => onVerify(model.model_id)}
                    >
                      {t.models.verify}
                    </Button>
                    {model.available_quantizations.length > 1 && (
                      <Button
                        type="button"
                        styleType="outlined"
                        size="small"
                        aria-expanded={quantChangeOpen}
                        aria-controls={`${safeId}-change-quant`}
                        leftIcon={
                          <SymIcon
                            name={quantChangeOpen ? "chevron-up" : "chevron-down"}
                            size="xs"
                          />
                        }
                        onClick={() =>
                          setExpandedQuantChangeId((cur) =>
                            cur === model.model_id ? null : model.model_id
                          )
                        }
                      >
                        {quantChangeOpen
                          ? t.quantization.changeQuantHide
                          : t.quantization.changeQuantShow}
                      </Button>
                    )}
                    <Button
                      type="button"
                      styleType="ghost"
                      size="small"
                      className="sd-btn-ghost-danger ml-auto"
                      leftIcon={<SymIcon name="trash" size="xs" />}
                      onClick={() => onDelete(model.model_id)}
                    >
                      {t.models.delete}
                    </Button>
                  </>
                )}
              </div>

              {/* Optional Quantization Switcher for Already-Installed Models */}
              {model.state === "installed" &&
                quantChangeOpen &&
                model.available_quantizations.length > 1 && (
                  <div id={`${safeId}-change-quant`} className="stack-sm">
                    <Divider color="light" />
                    <QuantizationSelector
                      locale={locale}
                      modelId={`${model.model_id}-reinstall`}
                      category={model.category}
                      options={model.available_quantizations}
                      value={currentQuant}
                      onChange={(quantId) =>
                        setSelectedQuant((prev) => ({ ...prev, [model.model_id]: quantId }))
                      }
                    />
                    <div className="row">
                      <Button
                        type="button"
                        styleType="filled"
                        size="small"
                        leftIcon={<SymIcon name="refresh" size="xs" />}
                        onClick={() => {
                          setExpandedQuantChangeId(null);
                          onDownload(model.model_id, currentQuant);
                        }}
                      >
                        {t.quantization.redownloadWithQuant}
                      </Button>
                    </div>
                  </div>
                )}

              {/* Custom URL / SHA-256 Inputs */}
              {expandedSourceId === model.model_id && model.state !== "installed" && (
                <div id={`${safeId}-custom-source`} className="grid-2">
                  <TextField
                    id={`${safeId}-url`}
                    fullWidth
                    label={t.models.sourceUrlLabel}
                    className="mono"
                    placeholder="https://... (HTTPS or localhost mirror)"
                    value={sourceUrls[model.model_id] ?? ""}
                    onChange={(e) =>
                      setSourceUrls((prev) => ({ ...prev, [model.model_id]: e.target.value }))
                    }
                  />
                  <TextField
                    id={`${safeId}-sha`}
                    fullWidth
                    label={t.models.expectedHashLabel}
                    className="mono"
                    placeholder="64 hex chars"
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
