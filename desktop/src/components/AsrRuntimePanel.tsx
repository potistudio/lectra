import React, { useEffect, useId, useState } from "react";
import { Banner, Button, ProgressIndicator, RadioButton, RadioGroup } from "@serendie/ui";
import {
  AsrRuntimeDetection,
  AsrRuntimeInstallState,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
} from "../api/client";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { formatDownloadBytes } from "./QuantizationSelector";
import { StatusBadge, StatusTone, SymIcon, SymbolName } from "./SerendieControls";

interface AsrRuntimePanelProps {
  locale: Locale;
  mode: "onboarding" | "settings";
  detection: AsrRuntimeDetection | null;
  detecting: boolean;
  detectError: string | null;
  status: AsrRuntimeStatus | null;
  runningSelfTest: boolean;
  actionError: string | null;
  selectedVariant?: AsrRuntimeVariant | null;
  onSelectVariant?: (variant: AsrRuntimeVariant) => void;
  onDetect: () => void;
  onInstall: (variant?: AsrRuntimeVariant) => void;
  onCancelInstall: () => void;
  onRunSelfTest: () => void;
}

function isRuntimeBusy(state: AsrRuntimeInstallState | undefined): boolean {
  return state === "downloading" || state === "verifying" || state === "extracting";
}

export const AsrRuntimePanel: React.FC<AsrRuntimePanelProps> = ({
  locale,
  mode,
  detection,
  detecting,
  detectError,
  status,
  runningSelfTest,
  actionError,
  selectedVariant: controlledVariant,
  onSelectVariant,
  onDetect,
  onInstall,
  onCancelInstall,
  onRunSelfTest,
}) => {
  const reactId = useId();
  const t = useMessages();
  const { t: translate } = useTranslation();

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [internalSelectedVariant, setInternalSelectedVariant] = useState<AsrRuntimeVariant | null>(null);
  const selectedVariant = controlledVariant !== undefined ? controlledVariant : internalSelectedVariant;
  const updateSelectedVariant = (next: AsrRuntimeVariant) => {
    setInternalSelectedVariant(next);
    onSelectVariant?.(next);
  };

  useEffect(() => {
    if (!detection) return;
    setInternalSelectedVariant((prev) => {
      if (prev && detection.variants.some((v) => v.variant === prev)) return prev;
      return detection.variant;
    });
  }, [detection]);

  const selfTest = status?.self_test ?? null;
  const hasFailure =
    status?.state === "failed" ||
    Boolean(status?.error) ||
    Boolean(actionError) ||
    Boolean(selfTest && !selfTest.passed);

  useEffect(() => {
    if (hasFailure) {
      setShowAdvanced(true);
    }
  }, [hasFailure]);

  const variantLabel = (v: AsrRuntimeVariant): string => t.asrRuntime.variants[v];

  const state: AsrRuntimeInstallState = status?.state ?? "not_installed";
  const busy = isRuntimeBusy(state);
  const pct = Math.min(100, Math.max(0, Math.round((status?.progress ?? 0) * 100)));

  const detectedVariantInfo = detection
    ? detection.variants.find((v) => v.variant === detection.variant) ?? null
    : null;
  const activeChosenVariant = selectedVariant ?? detection?.variant ?? null;
  const chosenVariantInfo =
    detection && activeChosenVariant
      ? detection.variants.find((v) => v.variant === activeChosenVariant) ?? null
      : null;

  const statusTone = (): StatusTone => {
    if (state === "installed") {
      if (selfTest && !selfTest.passed) return "negative";
      return "positive";
    }
    if (state === "failed") return "negative";
    if (busy || state === "cancelled") return "notice";
    return "neutral";
  };

  const statusIconName = (): SymbolName => {
    if (state === "installed") {
      return selfTest && !selfTest.passed ? "alert-circle" : "check-circle";
    }
    if (state === "failed") return "alert-circle";
    if (state === "cancelled") return "close-circle";
    if (state === "verifying") return "check-shield";
    if (busy) return "download";
    return "information";
  };

  const statusText =
    state === "installed" && selfTest && !selfTest.passed
      ? t.asrRuntime.selfTestFailed
      : t.asrRuntime.states[state];

  const threadsText =
    detection && detection.performance_cores !== null
      ? translate("asrRuntime.threadsValue", { n: detection.performance_cores })
      : t.asrRuntime.threadsUnknown;

  const advancedPanelId = `asr-runtime-advanced-${reactId}`;

  const renderGpuSummary = () => {
    if (!detection) return <span className="muted">{t.asrRuntime.detecting}</span>;
    if (detection.gpus.length > 0) {
      return (
        <div className="stack-xs">
          {detection.gpus.map((gpu, idx) => (
            <div key={`${gpu.name}-${idx}`}>
              <div className="runtime-meta-value">{gpu.name}</div>
              <div className="muted">
                {gpu.cuda_unsupported_reason
                  ? translate("asrRuntime.cudaUnavailable", { reason: gpu.cuda_unsupported_reason })
                  : t.asrRuntime.cudaAvailable}
              </div>
            </div>
          ))}
        </div>
      );
    }
    if (detection.variant === "macos-arm64") {
      return <div className="runtime-meta-value">{t.asrRuntime.gpuAppleSilicon}</div>;
    }
    return <div className="runtime-meta-value">{t.asrRuntime.gpuNotDetected}</div>;
  };

  const renderSelectedActionLabel = () => {
    if (!activeChosenVariant || !chosenVariantInfo) return "";
    const engine = variantLabel(activeChosenVariant);
    const size = formatDownloadBytes(chosenVariantInfo.download_bytes);
    if (state === "installed") {
      if (status?.variant === activeChosenVariant) {
        return translate("asrRuntime.reinstall", { engine, size });
      }
      return translate("asrRuntime.switchAndInstall", { engine, size });
    }
    return translate("asrRuntime.installSelected", { engine, size });
  };

  return (
    <div className="stack-sm">
      {/* Header Row */}
      <div className="row-between row-start">
        <div className="stack-xs">
          <h3 className="card-title">
            <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
            {mode === "settings" ? t.settings.asrEngineTitle : t.asrRuntime.sectionTitle}
          </h3>
          {mode !== "settings" && <div className="muted">{t.asrRuntime.subtitleOnboarding}</div>}
        </div>
        <div className="row">
          {(mode === "settings" || state !== "not_installed") && (
            <StatusBadge tone={statusTone()} icon={statusIconName()}>
              {statusText}
            </StatusBadge>
          )}
          <Button
            type="button"
            styleType="outlined"
            size="small"
            disabled={detecting || busy}
            leftIcon={<SymIcon name="refresh" size="xs" />}
            onClick={onDetect}
          >
            {detecting ? t.asrRuntime.detecting : t.asrRuntime.redetect}
          </Button>
        </div>
      </div>

      {/* Detection Error */}
      {detectError && (
        <Banner
          type="error"
          title={t.asrRuntime.detectFailed}
          description={detectError}
        />
      )}

      {/* Environment & Status Grid */}
      <div className="runtime-meta-grid">
        {mode === "settings" ? (
          <>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.installedEngineLabel}</div>
              <div className="runtime-meta-value">
                {state === "installed" && status?.variant
                  ? variantLabel(status.variant)
                  : t.asrRuntime.states.not_installed}
              </div>
              {state === "installed" && status?.variant && (
                <div className="muted mono tabular-nums">
                  {t.asrRuntime.versionLabel} {status.version}
                </div>
              )}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.threadsLabel}</div>
              <div className="runtime-meta-value tabular-nums">{threadsText}</div>
              {detection?.performance_cores_error && (
                <div className="muted">{detection.performance_cores_error}</div>
              )}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.detectedGpuLabel}</div>
              {renderGpuSummary()}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.recommendedBackendLabel}</div>
              {detection && detectedVariantInfo ? (
                <div className="runtime-meta-value">
                  {variantLabel(detection.variant)} ·{" "}
                  <span className="mono tabular-nums">
                    {formatDownloadBytes(detectedVariantInfo.download_bytes)}
                  </span>
                </div>
              ) : (
                <div className="muted">{t.asrRuntime.detecting}</div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.detectedGpuLabel}</div>
              {renderGpuSummary()}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.chosenEngineLabel}</div>
              {detection && chosenVariantInfo && activeChosenVariant ? (
                <>
                  <div className="runtime-meta-value">{variantLabel(activeChosenVariant)}</div>
                  <div className="muted mono tabular-nums">
                    {t.asrRuntime.downloadSizeLabel}{" "}
                    {formatDownloadBytes(chosenVariantInfo.download_bytes)}
                  </div>
                </>
              ) : (
                <div className="muted">{t.asrRuntime.detecting}</div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Progress Bar */}
      {busy && status && (
        <div className="stack-xs" aria-live="polite">
          <ProgressIndicator
            type="linear"
            size="small"
            value={pct}
            max={100}
            className="sd-progress-full"
            aria-label={t.asrRuntime.progressAriaLabel}
          />
          <div className="row-between muted mono tabular-nums">
            <span>
              {t.asrRuntime.states[state]}
              {status.variant ? ` (${variantLabel(status.variant)})` : ""}
              {status.total_bytes > 0
                ? ` · ${formatDownloadBytes(status.downloaded_bytes)} / ${formatDownloadBytes(status.total_bytes)}`
                : ""}
            </span>
            <span>{pct}%</span>
          </div>
        </div>
      )}

      {/* Running Self-Test Indicator */}
      {runningSelfTest && !busy && (
        <div className="callout" aria-live="polite">
          <SymIcon name="refresh" size="sm" />
          <div>{t.asrRuntime.runningSelfTest}</div>
        </div>
      )}

      {/* Self-Test Result */}
      {!busy && !runningSelfTest && selfTest && (
        <div
          className={`callout ${selfTest.passed ? "success" : "error"}`}
          role={selfTest.passed ? "status" : "alert"}
          aria-live="polite"
        >
          <SymIcon
            name={selfTest.passed ? "check-shield" : "alert-circle"}
            size="sm"
            className={selfTest.passed ? "sd-icon-positive" : "sd-icon-negative"}
          />
          <div className="stack-xs">
            <div className="section-label">
              {selfTest.passed ? t.asrRuntime.selfTestPassed : t.asrRuntime.selfTestFailed}
              {" · "}
              <span className="mono">{variantLabel(selfTest.variant)}</span>
              {" · "}
              <span className="mono tabular-nums">{selfTest.duration_ms} ms</span>
            </div>
            <div>{selfTest.passed ? selfTest.summary : selfTest.error ?? selfTest.summary}</div>
            {!selfTest.passed && <div className="muted">{t.asrRuntime.failureHint}</div>}
          </div>
        </div>
      )}

      {/* Notice */}
      {!busy && status?.notice && (
        <Banner
          type="warning"
          title={translate("common.caution")}
          description={status.notice}
        />
      )}

      {/* Install / Action Error */}
      {!busy && (actionError || (status?.error && (!selfTest || selfTest.passed))) && (
        <Banner
          type="error"
          title={t.asrRuntime.failureHint}
          description={actionError ?? status?.error ?? ""}
        />
      )}

      {/* Primary Action Row */}
      <div className="row">
        {mode === "settings" && !busy && state !== "installed" && detection && detectedVariantInfo && (
          <Button
            type="button"
            styleType="filled"
            size="small"
            disabled={detecting}
            leftIcon={<SymIcon name="download" size="xs" />}
            onClick={() => onInstall(detection.variant)}
          >
            {translate("asrRuntime.installPrimary", {
              engine: variantLabel(detection.variant),
              size: formatDownloadBytes(detectedVariantInfo.download_bytes),
            })}
          </Button>
        )}

        {busy && (
          <Button
            type="button"
            styleType="outlined"
            size="small"
            leftIcon={<SymIcon name="close" size="xs" />}
            onClick={onCancelInstall}
          >
            {t.asrRuntime.cancelInstall}
          </Button>
        )}

        {mode === "settings" && !busy && state === "installed" && (
          <Button
            type="button"
            styleType="outlined"
            size="small"
            disabled={runningSelfTest}
            leftIcon={<SymIcon name="play-circle" size="xs" />}
            onClick={onRunSelfTest}
          >
            {runningSelfTest ? t.asrRuntime.runningSelfTest : t.asrRuntime.runSelfTest}
          </Button>
        )}

        {detection && detection.variants.length > 1 && (
          <Button
            type="button"
            styleType="outlined"
            size="small"
            aria-expanded={showAdvanced}
            aria-controls={advancedPanelId}
            leftIcon={<SymIcon name={showAdvanced ? "chevron-up" : "chevron-down"} size="xs" />}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {mode === "settings"
              ? showAdvanced
                ? t.asrRuntime.advancedToggleSettingsHide
                : t.asrRuntime.advancedToggleSettingsShow
              : showAdvanced
                ? t.asrRuntime.advancedToggleHide
                : t.asrRuntime.advancedToggleShow}
          </Button>
        )}
      </div>

      {/* Advanced Disclosure */}
      {showAdvanced && detection && detection.variants.length > 0 && (
        <div id={advancedPanelId} className="card-subtle stack-sm">
          <fieldset className="variant-fieldset" disabled={busy}>
            <legend className="variant-legend">{t.asrRuntime.variantGroupLabel}</legend>
            <RadioGroup
              value={activeChosenVariant ?? undefined}
              disabled={busy}
              onValueChange={(details) => {
                if (details.value) {
                  updateSelectedVariant(details.value as AsrRuntimeVariant);
                }
              }}
              className="variant-list"
            >
              {detection.variants.map((v) => {
                const isSelected = activeChosenVariant === v.variant;
                const isInstalledVariant = state === "installed" && status?.variant === v.variant;
                return (
                  <div
                    key={v.variant}
                    className={`variant-option ${isSelected ? "selected" : ""}`}
                    onClick={() => {
                      if (!busy) updateSelectedVariant(v.variant);
                    }}
                  >
                    <div className="row">
                      <RadioButton
                        value={v.variant}
                        label={variantLabel(v.variant)}
                        disabled={busy}
                      />
                      <StatusBadge tone="neutral" size="small">
                        {v.gpu ? t.asrRuntime.gpuBadge : t.asrRuntime.cpuBadge}
                      </StatusBadge>
                      {v.recommended && (
                        <StatusBadge tone="primary" size="small">
                          {t.asrRuntime.recommendedBadge}
                        </StatusBadge>
                      )}
                      {isInstalledVariant && (
                        <StatusBadge tone="positive" size="small" icon="check-circle">
                          {t.asrRuntime.installedBadge}
                        </StatusBadge>
                      )}
                      <span className="muted mono">{v.variant}</span>
                    </div>
                    <span className="mono tabular-nums section-label">
                      {formatDownloadBytes(v.download_bytes)}
                    </span>
                  </div>
                );
              })}
            </RadioGroup>
          </fieldset>

          {mode === "settings" && activeChosenVariant && chosenVariantInfo && (
            <div className="row">
              <Button
                type="button"
                styleType="filled"
                size="small"
                disabled={busy}
                leftIcon={<SymIcon name="download" size="xs" />}
                onClick={() => onInstall(activeChosenVariant)}
              >
                {renderSelectedActionLabel()}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
