import React from "react";
import { RadioButton, RadioGroup } from "@serendie/ui";
import { QuantizationOption } from "../api/client";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { StatusBadge, SymIcon } from "./SerendieControls";

interface QuantizationSelectorProps {
  locale: Locale;
  modelId: string;
  category?: "asr" | "llm";
  options: QuantizationOption[];
  value: string;
  disabled?: boolean;
  readOnly?: boolean;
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
  category = "asr",
  options,
  value,
  disabled = false,
  readOnly = false,
  onChange,
}) => {
  const t = useMessages();
  const { t: translate } = useTranslation();

  if (options.length === 0) return null;

  const isLlm = category === "llm";
  const isCerOnlyAsr =
    !isLlm &&
    options.some((q) => q.cer_percent !== undefined && q.cer_percent !== null) &&
    !options.some((q) => q.wer_percent !== null);
  const hasMemory = options.some((q) => q.peak_memory_bytes !== null);
  const hasAsrMetrics =
    !isLlm &&
    (options.some((q) => q.wer_percent !== null) ||
      options.some((q) => q.same_as_reference_percent !== null) ||
      isCerOnlyAsr);
  const hasLlmScores =
    isLlm &&
    options.some(
      (q) =>
        (q.benchmark_score !== undefined && q.benchmark_score !== null) ||
        (q.secondary_score !== undefined && q.secondary_score !== null)
    );
  const hasSourceNote = options.some((q) => Boolean(q.source_note));
  const selectable = !readOnly && options.length > 1;

  const getPlainLabel = (q: QuantizationOption): string => {
    switch (q.id) {
      case "q8_0":
        return t.quantization.labels.q8_0_high;
      case "q6_k":
        return t.quantization.labels.q6_k;
      case "q5_k":
        return t.quantization.labels.q5_k;
      case "q5_k_m":
        return t.quantization.labels.q5_k_m;
      case "q4_k":
        return t.quantization.labels.q4_k;
      case "q4_K_M":
        return t.quantization.labels.q4_K_M;
      case "q4_k_m":
        return t.quantization.labels.q4_k_m;
      case "q3_k_m":
        return t.quantization.labels.q3_k_m;
      case "q2_k":
        return t.quantization.labels.q2_k;
      case "quantized":
        return t.quantization.labels.quantized;
      case "default":
        return t.quantization.labels.default;
      default:
        return q.label;
    }
  };

  const sourceNoteText = isLlm
    ? t.quantization.sourceNoteLlm
    : modelId.startsWith("moonshine-")
      ? t.quantization.sourceNoteMoonshine
      : t.quantization.sourceNoteCstr;

  const tableContent = (
    <div className="quant-table-wrap">
      <table className="quant-table">
        <thead>
          <tr>
            <th scope="col">{t.quantization.colOption}</th>
            <th scope="col" className="numeric-col">
              {t.quantization.colDownload}
            </th>
            {hasMemory && (
              <th scope="col" className="numeric-col">
                {t.quantization.colMemory}
              </th>
            )}
            {isLlm && hasLlmScores && (
              <>
                <th scope="col" className="numeric-col">
                  {t.quantization.colLlmScore}
                </th>
                <th scope="col" className="numeric-col">
                  {t.quantization.colLlmReasoning}
                </th>
              </>
            )}
            {!isLlm && isCerOnlyAsr && (
              <th scope="col" className="numeric-col">
                {t.quantization.colAccuracyCer}
              </th>
            )}
            {!isLlm && !isCerOnlyAsr && hasAsrMetrics && (
              <>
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
            const selected = selectable && q.id === value;
            const memoryText =
              q.peak_memory_bytes !== null
                ? translate("quantization.approxMemory", { size: formatMemoryBytes(q.peak_memory_bytes) })
                : t.quantization.notAvailable;

            const cerNote = q.wer_percent === null ? extractCerNote(q.source_note) : null;
            const werText =
              q.wer_percent !== null
                ? translate("quantization.werValue", { value: q.wer_percent.toFixed(2) })
                : cerNote
                  ? translate("quantization.cerFallback", { cer: cerNote })
                  : t.quantization.notAvailable;
            const cerText =
              q.cer_percent !== undefined && q.cer_percent !== null
                ? translate("quantization.cerValue", { value: q.cer_percent.toFixed(1) })
                : t.quantization.notAvailable;
            const refText =
              q.same_as_reference_percent !== null
                ? translate("quantization.sameAsRef", { value: q.same_as_reference_percent.toFixed(1) })
                : t.quantization.notAvailable;
            const llmScoreText =
              q.benchmark_score !== undefined && q.benchmark_score !== null
                ? translate("quantization.scoreValue", { value: q.benchmark_score.toFixed(1) })
                : t.quantization.notAvailable;
            const llmSecondaryText =
              q.secondary_score !== undefined && q.secondary_score !== null
                ? translate("quantization.scoreValue", { value: q.secondary_score.toFixed(1) })
                : t.quantization.notAvailable;

            return (
              <tr
                key={q.id}
                className={selectable ? `quant-row ${selected ? "selected" : ""}` : undefined}
                onClick={
                  selectable
                    ? () => {
                        if (!disabled) onChange(q.id);
                      }
                    : undefined
                }
              >
                <td>
                  <div className="quant-radio-label">
                    {selectable ? (
                      <RadioButton
                        value={q.id}
                        label={getPlainLabel(q)}
                        disabled={disabled}
                      />
                    ) : (
                      <span className="section-label">{getPlainLabel(q)}</span>
                    )}
                    {selectable && q.is_default && (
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
                {hasMemory && (
                  <td className="mono tabular-nums numeric-col">{memoryText}</td>
                )}
                {isLlm && hasLlmScores && (
                  <>
                    <td className="mono tabular-nums numeric-col">{llmScoreText}</td>
                    <td className="mono tabular-nums numeric-col">{llmSecondaryText}</td>
                  </>
                )}
                {!isLlm && isCerOnlyAsr && (
                  <td className="mono tabular-nums numeric-col">{cerText}</td>
                )}
                {!isLlm && !isCerOnlyAsr && hasAsrMetrics && (
                  <>
                    <td className="mono tabular-nums numeric-col">{werText}</td>
                    <td className="tabular-nums numeric-col">{refText}</td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <fieldset className="quant-fieldset" disabled={disabled}>
      <legend className="quant-legend">
        {selectable ? t.quantization.groupLabel : t.quantization.specGroupLabel}
      </legend>
      {selectable ? (
        <RadioGroup
          value={value}
          disabled={disabled}
          onValueChange={(details) => {
            if (details.value && !disabled) onChange(details.value);
          }}
        >
          {tableContent}
        </RadioGroup>
      ) : (
        tableContent
      )}
      {hasSourceNote && (
        <div className="quant-source-note">
          <SymIcon name="information" size="xs" />
          <span>{sourceNoteText}</span>
        </div>
      )}
    </fieldset>
  );
};
