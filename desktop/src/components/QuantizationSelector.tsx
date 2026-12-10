import React, { useId } from "react";
import { Info } from "lucide-react";
import { QuantizationOption } from "../api/client";
import { Locale, getMessages } from "../i18n";

interface QuantizationSelectorProps {
  locale: Locale;
  modelId: string;
  options: QuantizationOption[];
  value: string;
  disabled?: boolean;
  onChange: (quantId: string) => void;
}

export function formatDownloadBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatMemoryBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function extractCerNote(sourceNote: string | null): string | null {
  if (!sourceNote) return null;
  const match = sourceNote.match(/CER\s*[0-9]+(?:\.[0-9]+)?%/i);
  return match ? match[0] : null;
}

export const QuantizationSelector: React.FC<QuantizationSelectorProps> = ({
  locale,
  modelId,
  options,
  value,
  disabled = false,
  onChange,
}) => {
  const reactId = useId();
  const t = getMessages(locale);

  if (options.length === 0) return null;

  const hasRichMetrics = options.some(
    (q) =>
      q.peak_memory_bytes !== null ||
      q.wer_percent !== null ||
      q.same_as_reference_percent !== null
  );
  const hasSourceNote = options.some((q) => Boolean(q.source_note));
  const safeModelKey = modelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const groupName = `quant-${safeModelKey}-${reactId}`;

  const getPlainLabel = (q: QuantizationOption): string => {
    switch (q.id) {
      case "q8_0":
        return q.is_default ? t.quantization.labels.q8_0_default : t.quantization.labels.q8_0_high;
      case "q6_k":
        return t.quantization.labels.q6_k;
      case "q5_k":
        return t.quantization.labels.q5_k;
      case "q4_k":
        return t.quantization.labels.q4_k;
      case "q4_K_M":
        return t.quantization.labels.q4_K_M_default;
      case "default":
        return t.quantization.labels.default;
      default:
        return q.label;
    }
  };

  return (
    <fieldset className="quant-fieldset" disabled={disabled}>
      <legend className="quant-legend">{t.quantization.groupLabel}</legend>
      <div className="quant-table-wrap">
        <table className="quant-table">
          <thead>
            <tr>
              <th scope="col">{t.quantization.colOption}</th>
              <th scope="col">{t.quantization.colDownload}</th>
              {hasRichMetrics && (
                <>
                  <th scope="col">{t.quantization.colMemory}</th>
                  <th scope="col">{t.quantization.colAccuracy}</th>
                  <th scope="col">{t.quantization.colReference}</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {options.map((q) => {
              const selected = q.id === value;
              const inputId = `${groupName}-${q.id}`;
              const cerNote = q.wer_percent === null ? extractCerNote(q.source_note) : null;
              const accuracyText =
                q.wer_percent !== null
                  ? t.quantization.werValue.replace("{value}", q.wer_percent.toFixed(2))
                  : cerNote
                    ? t.quantization.cerFallback.replace("{cer}", cerNote)
                    : t.quantization.notAvailable;
              const refText =
                q.same_as_reference_percent !== null
                  ? t.quantization.sameAsRef.replace("{value}", q.same_as_reference_percent.toFixed(1))
                  : t.quantization.notAvailable;
              const memoryText =
                q.peak_memory_bytes !== null
                  ? t.quantization.approxMemory.replace("{size}", formatMemoryBytes(q.peak_memory_bytes))
                  : t.quantization.notAvailable;

              return (
                <tr
                  key={q.id}
                  className={`quant-row ${selected ? "selected" : ""}`}
                  onClick={() => {
                    if (!disabled) onChange(q.id);
                  }}
                >
                  <td>
                    <label htmlFor={inputId} className="quant-radio-label">
                      <input
                        id={inputId}
                        type="radio"
                        name={groupName}
                        value={q.id}
                        checked={selected}
                        disabled={disabled}
                        onChange={() => onChange(q.id)}
                      />
                      <span className="row" style={{ gap: 6 }}>
                        <span style={{ fontWeight: selected ? 700 : 600 }}>
                          {getPlainLabel(q)}
                        </span>
                        {q.is_default && (
                          <span className="tag accent">{t.quantization.recommended}</span>
                        )}
                        <span className="muted mono">{q.id}</span>
                      </span>
                    </label>
                  </td>
                  <td className="mono">{formatDownloadBytes(q.approx_bytes)}</td>
                  {hasRichMetrics && (
                    <>
                      <td className="mono">{memoryText}</td>
                      <td className="mono">{accuracyText}</td>
                      <td>{refText}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {hasSourceNote && (
        <div className="quant-source-note">
          <Info size={13} aria-hidden="true" />
          <span>{t.quantization.sourceNoteCstr}</span>
        </div>
      )}
    </fieldset>
  );
};
