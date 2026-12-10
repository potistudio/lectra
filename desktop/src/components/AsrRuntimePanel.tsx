import React, { useEffect, useId, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  Info,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import {
  AsrRuntimeDetection,
  AsrRuntimeInstallState,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
} from "../api/client";
import { Locale, getMessages } from "../i18n";
import { formatDownloadBytes } from "./QuantizationSelector";

interface AsrRuntimePanelProps {
  locale: Locale;
  mode: "onboarding" | "settings";
  detection: AsrRuntimeDetection | null;
  detecting: boolean;
  detectError: string | null;
  status: AsrRuntimeStatus | null;
  runningSelfTest: boolean;
  actionError: string | null;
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
  onDetect,
  onInstall,
  onCancelInstall,
  onRunSelfTest,
}) => {
  const reactId = useId();
  const t = getMessages(locale);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [selectedVariant, setSelectedVariant] = useState<AsrRuntimeVariant | null>(null);

  // Sync default selected variant when detection arrives or changes (never overrides an explicit pick).
  useEffect(() => {
    if (!detection) return;
    setSelectedVariant((prev) => {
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

  // Automatically reveal manual variant selection when install or self-test fails; never auto-switch.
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

  const statusTone = (): "local" | "recording" | "warning" | "" => {
    if (state === "installed") {
      if (selfTest && !selfTest.passed) return "recording";
      return "local";
    }
    if (state === "failed") return "recording";
    if (busy || state === "cancelled") return "warning";
    return "";
  };

  const statusIcon = () => {
    if (state === "installed") {
      return selfTest && !selfTest.passed ? (
        <AlertCircle size={13} aria-hidden="true" />
      ) : (
        <CheckCircle2 size={13} aria-hidden="true" />
      );
    }
    if (state === "failed") return <AlertCircle size={13} aria-hidden="true" />;
    if (state === "cancelled") return <XCircle size={13} aria-hidden="true" />;
    if (state === "verifying") return <ShieldCheck size={13} aria-hidden="true" />;
    if (busy) return <Download size={13} aria-hidden="true" />;
    return <Info size={13} aria-hidden="true" />;
  };

  const statusText =
    state === "installed" && selfTest && !selfTest.passed
      ? t.asrRuntime.selfTestFailed
      : t.asrRuntime.states[state];

  const recommendedModelLabel =
    detection?.recommended_model_id === "cohere-transcribe-2.0-nano"
      ? t.settings.cohereNanoOption
      : t.settings.cohere2bOption;

  const threadsText =
    detection && detection.performance_cores !== null
      ? t.asrRuntime.threadsValue.replace("{n}", String(detection.performance_cores))
      : t.asrRuntime.threadsUnknown;

  const advancedPanelId = `asr-runtime-advanced-${reactId}`;
  const variantGroupName = `asr-runtime-variant-${reactId}`;

  const renderGpuSummary = () => {
    if (!detection) return <span className="muted">{t.asrRuntime.detecting}</span>;
    if (detection.gpus.length > 0) {
      return (
        <div className="stack" style={{ gap: 4 }}>
          {detection.gpus.map((gpu, idx) => (
            <div key={`${gpu.name}-${idx}`}>
              <div className="runtime-meta-value">{gpu.name}</div>
              <div className="muted mono">
                {t.asrRuntime.gpuDriver} {gpu.driver_version}
                {gpu.compute_cap ? ` · sm_${gpu.compute_cap.replace(".", "")}` : ""}
              </div>
              {gpu.cuda_unsupported_reason && (
                <div className="muted">{gpu.cuda_unsupported_reason}</div>
              )}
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
        return t.asrRuntime.reinstall.replace("{engine}", engine).replace("{size}", size);
      }
      return t.asrRuntime.switchAndInstall.replace("{engine}", engine).replace("{size}", size);
    }
    return t.asrRuntime.installSelected.replace("{engine}", engine).replace("{size}", size);
  };

  return (
    <div className="stack" style={{ gap: 12 }}>
      {/* Header Row */}
      <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
        <div>
          <h3 className="card-title">
            <Cpu size={16} aria-hidden="true" />
            {mode === "settings" ? t.settings.asrEngineTitle : t.asrRuntime.sectionTitle}
          </h3>
          <div className="muted" style={{ marginTop: 3 }}>
            {mode === "settings" ? t.asrRuntime.subtitleSettings : t.asrRuntime.subtitleOnboarding}
          </div>
        </div>
        <div className="row">
          <span className={`status-pill ${statusTone()}`}>
            {statusIcon()}
            <span>{statusText}</span>
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={detecting || busy}
            onClick={onDetect}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {detecting ? t.asrRuntime.detecting : t.asrRuntime.redetect}
          </button>
        </div>
      </div>

      {/* Detection Error */}
      {detectError && (
        <div className="callout error" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <div>
            <strong>{t.asrRuntime.detectFailed}</strong>
            <div className="callout-body">{detectError}</div>
          </div>
        </div>
      )}

      {/* Environment & Status Grid */}
      <div className="runtime-meta-grid">
        {mode === "settings" ? (
          <>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.installedEngineLabel}</div>
              <div className="runtime-meta-value">
                {status?.variant ? variantLabel(status.variant) : t.asrRuntime.states.not_installed}
              </div>
              {status?.variant && (
                <div className="muted mono">
                  CrispASR v{status.version} · {status.variant}
                </div>
              )}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.threadsLabel}</div>
              <div className="runtime-meta-value">{threadsText}</div>
              {detection?.performance_cores_error && (
                <div className="muted">{detection.performance_cores_error}</div>
              )}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.detectedGpuLabel}</div>
              {renderGpuSummary()}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.chosenEngineLabel}</div>
              {detection && detectedVariantInfo ? (
                <>
                  <div className="runtime-meta-value">
                    {variantLabel(detection.variant)} ·{" "}
                    <span className="mono">{formatDownloadBytes(detectedVariantInfo.download_bytes)}</span>
                  </div>
                  <div className="muted">{detection.reason}</div>
                </>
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
              {detection && detectedVariantInfo ? (
                <>
                  <div className="runtime-meta-value">
                    {variantLabel(detection.variant)}
                  </div>
                  <div className="muted mono">
                    CrispASR v{detection.version} · {t.asrRuntime.downloadSizeLabel}{" "}
                    {formatDownloadBytes(detectedVariantInfo.download_bytes)}
                  </div>
                </>
              ) : (
                <div className="muted">{t.asrRuntime.detecting}</div>
              )}
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.reasonLabel}</div>
              <div className="runtime-meta-value" style={{ fontWeight: 500 }}>
                {detection ? detection.reason : t.asrRuntime.detecting}
              </div>
            </div>
            <div className="runtime-meta-cell">
              <div className="runtime-meta-label">{t.asrRuntime.threadsLabel}</div>
              <div className="runtime-meta-value">{threadsText}</div>
              {detection && (
                <div className="muted" style={{ marginTop: 2 }}>
                  {t.asrRuntime.recommendedModelHint
                    .replace("{model}", recommendedModelLabel)
                    .replace("{quant}", detection.recommended_quantization)}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Progress Bar (downloading / verifying / extracting) */}
      {busy && status && (
        <div className="stack" style={{ gap: 6 }} aria-live="polite">
          <div
            className="progress-track"
            role="progressbar"
            aria-label={t.asrRuntime.progressAriaLabel}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={`${t.asrRuntime.states[state]} ${pct}%`}
          >
            <div
              className={`progress-fill ${state === "verifying" || state === "extracting" ? "verifying" : ""}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="row muted mono" style={{ justifyContent: "space-between" }}>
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
          <RefreshCw size={15} aria-hidden="true" />
          <div className="callout-body">{t.asrRuntime.runningSelfTest}</div>
        </div>
      )}

      {/* Self-Test Result */}
      {!busy && !runningSelfTest && selfTest && (
        <div
          className={`callout ${selfTest.passed ? "success" : "error"}`}
          role={selfTest.passed ? "status" : "alert"}
          aria-live="polite"
        >
          {selfTest.passed ? (
            <ShieldCheck size={16} aria-hidden="true" />
          ) : (
            <AlertCircle size={16} aria-hidden="true" />
          )}
          <div className="stack" style={{ gap: 3 }}>
            <div style={{ fontWeight: 600 }}>
              {selfTest.passed ? t.asrRuntime.selfTestPassed : t.asrRuntime.selfTestFailed}
              {" · "}
              <span className="mono">{variantLabel(selfTest.variant)}</span>
              {" · "}
              <span className="mono">{selfTest.duration_ms} ms</span>
            </div>
            <div className="callout-body">
              {selfTest.passed ? selfTest.summary : selfTest.error ?? selfTest.summary}
            </div>
            {!selfTest.passed && <div className="callout-body muted">{t.asrRuntime.failureHint}</div>}
          </div>
        </div>
      )}

      {/* Notice (e.g. re-install cancelled/failed while keeping previous runtime) */}
      {!busy && status?.notice && (
        <div className="callout warning" role="status">
          <AlertTriangle size={15} aria-hidden="true" />
          <div className="callout-body">{status.notice}</div>
        </div>
      )}

      {/* Install / Action Error */}
      {!busy && (actionError || (status?.error && (!selfTest || selfTest.passed))) && (
        <div className="callout error" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <div className="stack" style={{ gap: 3 }}>
            <div className="callout-body">{actionError ?? status?.error}</div>
            <div className="callout-body muted">{t.asrRuntime.failureHint}</div>
          </div>
        </div>
      )}

      {/* Primary Action Row */}
      <div className="row">
        {!busy && state !== "installed" && detection && detectedVariantInfo && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={detecting}
            onClick={() => onInstall(detection.variant)}
          >
            <Download size={14} aria-hidden="true" />
            {t.asrRuntime.installPrimary
              .replace("{engine}", variantLabel(detection.variant))
              .replace("{size}", formatDownloadBytes(detectedVariantInfo.download_bytes))}
          </button>
        )}

        {busy && (
          <button type="button" className="btn" onClick={onCancelInstall}>
            <X size={14} aria-hidden="true" />
            {t.asrRuntime.cancelInstall}
          </button>
        )}

        {!busy && state === "installed" && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={runningSelfTest}
            onClick={onRunSelfTest}
          >
            <PlayCircle size={13} aria-hidden="true" />
            {runningSelfTest ? t.asrRuntime.runningSelfTest : t.asrRuntime.runSelfTest}
          </button>
        )}

        {detection && detection.variants.length > 0 && (
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={showAdvanced}
            aria-controls={advancedPanelId}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? (
              <ChevronUp size={13} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} aria-hidden="true" />
            )}
            {mode === "settings"
              ? showAdvanced
                ? t.asrRuntime.advancedToggleSettingsHide
                : t.asrRuntime.advancedToggleSettingsShow
              : showAdvanced
                ? t.asrRuntime.advancedToggleHide
                : t.asrRuntime.advancedToggleShow}
          </button>
        )}
      </div>

      {/* Advanced Disclosure: Pick Another Variant / Reinstall */}
      {showAdvanced && detection && detection.variants.length > 0 && (
        <div
          id={advancedPanelId}
          className="card stack"
          style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}
        >
          <fieldset className="variant-fieldset" disabled={busy}>
            <legend className="variant-legend">{t.asrRuntime.variantGroupLabel}</legend>
            <div className="variant-list">
              {detection.variants.map((v) => {
                const isSelected = activeChosenVariant === v.variant;
                const isInstalledVariant = state === "installed" && status?.variant === v.variant;
                const inputId = `${variantGroupName}-${v.variant}`;
                return (
                  <label
                    key={v.variant}
                    htmlFor={inputId}
                    className={`variant-option ${isSelected ? "selected" : ""}`}
                  >
                    <span className="row" style={{ gap: 8 }}>
                      <input
                        id={inputId}
                        type="radio"
                        name={variantGroupName}
                        value={v.variant}
                        checked={isSelected}
                        disabled={busy}
                        onChange={() => setSelectedVariant(v.variant)}
                      />
                      <span style={{ fontWeight: isSelected ? 700 : 600 }}>
                        {variantLabel(v.variant)}
                      </span>
                      <span className="tag">
                        {v.gpu ? t.asrRuntime.gpuBadge : t.asrRuntime.cpuBadge}
                      </span>
                      {v.recommended && (
                        <span className="tag accent">{t.asrRuntime.recommendedBadge}</span>
                      )}
                      {isInstalledVariant && (
                        <span className="status-pill local" style={{ padding: "1px 7px", fontSize: 11 }}>
                          <CheckCircle2 size={11} aria-hidden="true" />
                          {t.asrRuntime.installedBadge}
                        </span>
                      )}
                      <span className="muted mono">{v.variant}</span>
                    </span>
                    <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                      {formatDownloadBytes(v.download_bytes)}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {activeChosenVariant && chosenVariantInfo && (
            <div className="row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => onInstall(activeChosenVariant)}
              >
                <Download size={13} aria-hidden="true" />
                {renderSelectedActionLabel()}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
