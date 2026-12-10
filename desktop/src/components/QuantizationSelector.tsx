import React from "react";
import { RadioButton, RadioGroup } from "@serendie/ui";
import { QuantizationOption } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { StatusBadge, SymIcon } from "./SerendieControls";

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
  options,
  value,
  disabled = false,
  onChange,
}) => {
  const t = getMessages(locale);

  if (options.length === 0) return null;

  const hasRichMetrics = options.some(
    (q) =>
      q.peak_memory_bytes !== null ||
      q.wer_percent !== null ||
      q.same_as_reference_percent !== null
  );
  const hasSourceNote = options.some((q) => Boolean(q.source_note));

  const getPlainLabel = (q: QuantizationOption): string => {
    switch (q.id) {
      case "q8_0":
        return t.quantization.labels.q8_0_high;
      case "q6_k":
        return t.quantization.labels.q6_k;
      case "q5_k":
        return t.quantization.labels.q5_k;
      case "q4_k":
        return t.quantization.labels.q4_k;
      case "q4_K_M":
        return t.quantization.labels.q4_K_M;
      case "default":
        return t.quantization.labels.default;
      default:
        return q.label;
    }
  };

  return (
    <fieldset className="quant-fieldset" disabled={disabled}>
      <legend className="quant-legend">{t.quantization.groupLabel}</legend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(details) => {
          if (details.value && !disabled) onChange(details.value);
        }}
      >
        <div className="quant-table-wrap">
          <table className="quant-table">
            <thead>
              <tr>
                <th scope="col">{t.quantization.colOption}</th>
                <th scope="col" className="numeric-col">
                  {t.quantization.colDownload}
                </th>
                {hasRichMetrics && (
                  <>
                    <th scope="col" className="numeric-col">
                      {t.quantization.colMemory}
                    </th>
                    <th scope="col" className="numeric-col">
                      {t.quantization.colAccuracy}
                    </th>
                    <th scope="col" className="numeric-col">
                      {t.quantization.colReference}
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {options.map((q) => {
                const selected = q.id === value;
                const cerNote = q.wer_percent === null ? extractCerNote(q.source_note) : null;
                const accuracyText =
                  q.wer_percent !== null
                    ? t.quantization.werValue.replace("{value}", q.wer_percent.toFixed(2))
                    : cerNote
                      ? t.quantization.cerFallback.replace("{cer}", cerNote)
                      : t.quantization.notAvailable;
                const refText =
                  q.same_as_reference_percent !== null
                    ? t.quantization.sameAsRef.replace(
                        "{value}",
                        q.same_as_reference_percent.toFixed(1)
                      )
                    : t.quantization.notAvailable;
                const memoryText =
                  q.peak_memory_bytes !== null
                    ? t.quantization.approxMemory.replace(
                        "{size}",
                        formatMemoryBytes(q.peak_memory_bytes)
                      )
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
                      <div className="quant-radio-label">
                        <RadioButton
                          value={q.id}
                          label={getPlainLabel(q)}
                          disabled={disabled}
                        />
                        {q.is_default && (
                          <StatusBadge tone="primary" size="small">
                            {t.quantization.recommended}
                          </StatusBadge>
                        )}
                        <span className="muted mono">{q.id}</span>
                      </div>
                    </td>
                    <td className="mono tabular-nums numeric-col">
                      {formatDownloadBytes(q.approx_bytes)}
                    </td>
                    {hasRichMetrics && (
                      <>
                        <td className="mono tabular-nums numeric-col">{memoryText}</td>
                        <td className="mono tabular-nums numeric-col">{accuracyText}</td>
                        <td className="tabular-nums numeric-col">{refText}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </RadioGroup>
      {hasSourceNote && (
        <div className="quant-source-note">
          <SymIcon name="information" size="xs" />
          <span>{t.quantization.sourceNoteCstr}</span>
        </div>
      )}
    </fieldset>
  );
};
