import React, { useEffect, useMemo, useState } from "react";
import {
  ExportFormat,
  ExportOptions,
  SessionMetadata,
  Summary,
  TimestampStyle,
  TranscriptRevision,
} from "@lectra/schema";
import { Banner, Button, Switch } from "@serendie/ui";
import { EXPORT_PRESETS, ExportPreviewResult, desktopApi, isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";

interface ExportPageProps {
  locale: Locale;
  sessions: SessionMetadata[];
  selectedSession: SessionMetadata | null;
  revision: TranscriptRevision | null;
  summaries: Summary[];
  detailLoading: boolean;
  backLabel?: string;
  onBack?: () => void;
  onSelectSession: (sessionId: string) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

const FORMAT_OPTIONS = [
  { value: "md", label: "Markdown (.md)" },
  { value: "txt", label: "Plain Text (.txt)" },
  { value: "json", label: "JSON (.json)" },
  { value: "srt", label: "SubRip (.srt)" },
  { value: "vtt", label: "WebVTT (.vtt)" },
  { value: "csv", label: "CSV (.csv)" },
];

const TIMESTAMP_OPTIONS = [
  { value: "none", label: "なし" },
  { value: "start", label: "開始時刻" },
  { value: "start_end", label: "開始・終了" },
  { value: "word", label: "単語ごと" },
];

export const ExportPage: React.FC<ExportPageProps> = ({
  locale,
  sessions,
  selectedSession,
  revision,
  summaries,
  detailLoading,
  backLabel,
  onBack,
  onSelectSession,
  onNotice,
  onError,
}) => {
  const t = getMessages(locale);
  const [options, setOptions] = useState<ExportOptions>(EXPORT_PRESETS[0].options);
  const [activePresetId, setActivePresetId] = useState<string>(EXPORT_PRESETS[0].id);
  const [preview, setPreview] = useState<ExportPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const sessionOptions = useMemo(() => {
    if (sessions.length === 0) return [{ value: "", label: "セッションがありません" }];
    return sessions.map((s) => ({ value: s.session_id, label: s.title }));
  }, [sessions]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedSession || detailLoading) {
      setPreview(null);
      return;
    }
    setPreviewLoading(true);
    void desktopApi
      .previewExport(selectedSession, revision, summaries, options)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) onError(`プレビューを作れませんでした：${String(err)}`);
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSession, revision, summaries, options, detailLoading, onError]);

  const applyPreset = (presetId: string) => {
    const found = EXPORT_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setActivePresetId(presetId);
    setOptions({ ...found.options });
  };

  const handleDownload = async () => {
    if (!preview || !selectedSession || detailLoading) return;
    if (isTauriRuntime()) {
      try {
        const res = await desktopApi.writeExportFile(
          selectedSession,
          options,
          preview.suggestedFilename
        );
        if (res) onNotice(`書き出しました：${res.path}`);
      } catch (err) {
        onError(`書き出せませんでした：${String(err)}`);
      }
      return;
    }
    const blob = new Blob([preview.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = preview.suggestedFilename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopy = async () => {
    if (!preview) return;
    await navigator.clipboard.writeText(preview.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="stack">
      {onBack && (
        <div className="row">
          <Button
            styleType="ghost"
            size="small"
            leftIcon={<SymIcon name="arrow-left" size="xs" />}
            onClick={onBack}
          >
            {backLabel ?? t.export.backToLibrary}
          </Button>
        </div>
      )}
      <div className="grid-split">
      <div className="stack">
        <section className="card stack">
          <div className="card-header card-header-tight">
            <h2 className="card-title">
              <SymIcon name="file-text" size="sm" className="sd-icon-primary" />
              {t.export.presetsTitle}
            </h2>
          </div>

          <SerendieSelect
            items={sessionOptions}
            value={selectedSession?.session_id ?? ""}
            onChange={(val) => {
              if (val) onSelectSession(val);
            }}
            ariaLabel="Target session"
          />

          <div className="grid-2">
            {EXPORT_PRESETS.map((preset) => {
              const selected = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  className={`card-interactive stack-xs${selected ? " selected" : ""}`}
                  onClick={() => applyPreset(preset.id)}
                >
                  <div className="section-label">{preset.name}</div>
                  <div className="muted">{preset.description}</div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="card stack">
          <h2 className="card-title">
            <SymIcon name="slider-horizontal" size="sm" className="sd-icon-primary" />
            {t.export.optionsTitle}
          </h2>

          <div className="grid-2">
            <SerendieSelect
              label="Format"
              items={FORMAT_OPTIONS}
              value={options.format}
              onChange={(val) => setOptions({ ...options, format: val as ExportFormat })}
            />
            <SerendieSelect
              label="Timestamp Style"
              items={TIMESTAMP_OPTIONS}
              value={options.timestamp_style}
              onChange={(val) =>
                setOptions({ ...options, timestamp_style: val as TimestampStyle })
              }
            />
          </div>

          <div>
            {(
              [
                ["include_transcript", "文字起こしを含める"],
                ["include_summary", "要約を含める"],
                ["include_metadata", "日時・長さを含める"],
                ["include_speaker", "話者名を含める"],
                ["remove_fillers", "フィラー（えーと等）を除く"],
                ["remove_repetitions", "言い直しを除く"],
                ["use_edited_if_available", "編集版を使う"],
              ] as [keyof ExportOptions, string][]
            ).map(([key, label]) => (
              <div key={key} className="switch-row">
                <Switch
                  label={label}
                  checked={Boolean(options[key])}
                  onCheckedChange={(details) => setOptions({ ...options, [key]: details.checked })}
                />
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="card stack">
        <div className="card-header card-header-tight">
          <h2 className="card-title">
            <SymIcon name="terminal" size="sm" className="sd-icon-primary" />
            {t.export.previewTitle}
          </h2>
          <div className="row">
            <Button
              styleType="outlined"
              size="medium"
              leftIcon={<SymIcon name={copied ? "check" : "copy"} size="sm" />}
              onClick={() => void handleCopy()}
              disabled={!preview || detailLoading}
            >
              {copied ? t.export.copied : t.export.copy}
            </Button>
            <Button
              styleType="filled"
              size="medium"
              leftIcon={<SymIcon name="download" size="sm" />}
              onClick={() => void handleDownload()}
              disabled={!preview || detailLoading || previewLoading}
            >
              {t.export.download}
            </Button>
          </div>
        </div>

        {preview && <div className="muted mono tabular-nums">Filename: {preview.suggestedFilename}</div>}

        {preview?.warnings.map((w, i) => (
          <Banner
            key={i}
            type="warning"
            title={locale === "ja" ? "確認" : "Warning"}
            description={w}
          />
        ))}

        <div className="code-preview mono">
          {detailLoading || previewLoading
            ? "生成中…"
            : preview?.content ?? "セッションを選択してください。"}
        </div>
      </section>
      </div>
    </div>
  );
};
