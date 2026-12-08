import React, { useEffect, useState } from "react";
import {
  ExportFormat,
  ExportOptions,
  SessionMetadata,
  Summary,
  TimestampStyle,
  TranscriptRevision,
} from "@lectra/schema";
import { AlertTriangle, Check, Copy, Download, FileCode } from "lucide-react";
import { EXPORT_PRESETS, ExportPreviewResult, desktopApi, isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";

interface ExportPageProps {
  locale: Locale;
  sessions: SessionMetadata[];
  selectedSession: SessionMetadata | null;
  revision: TranscriptRevision | null;
  summaries: Summary[];
  detailLoading: boolean;
  onSelectSession: (sessionId: string) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export const ExportPage: React.FC<ExportPageProps> = ({
  locale,
  sessions,
  selectedSession,
  revision,
  summaries,
  detailLoading,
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
        if (!cancelled) onError(`エクスポートプレビュー生成失敗: ${String(err)}`);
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
        const res = await desktopApi.writeExportFile(selectedSession, options, preview.suggestedFilename);
        if (res) onNotice(`書き出し完了: ${res.path} (${res.bytes} bytes)`);
      } catch (err) {
        onError(`ファイル書き出し失敗: ${String(err)}`);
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
    <div className="grid-split">
      <div className="stack">
        <section className="card stack">
          <div className="card-header" style={{ marginBottom: 4 }}>
            <h2 className="card-title">{t.export.presetsTitle}</h2>
          </div>
          <select
            className="select"
            value={selectedSession?.session_id ?? ""}
            onChange={(e) => onSelectSession(e.target.value)}
            aria-label="Target session"
          >
            {sessions.length === 0 && <option value="">セッションがありません</option>}
            {sessions.map((s) => (
              <option key={s.session_id} value={s.session_id}>
                {s.title}
              </option>
            ))}
          </select>

          <div className="grid-2" style={{ gap: 10 }}>
            {EXPORT_PRESETS.map((preset) => (
              <button
                key={preset.id}
                className="card"
                style={{
                  textAlign: "left",
                  padding: 12,
                  cursor: "pointer",
                  borderColor: activePresetId === preset.id ? "var(--accent)" : "var(--border)",
                  background: activePresetId === preset.id ? "var(--accent-soft)" : "var(--bg-app)",
                }}
                onClick={() => applyPreset(preset.id)}
              >
                <div style={{ fontWeight: 600, fontSize: 13 }}>{preset.name}</div>
                <div className="muted" style={{ marginTop: 3 }}>
                  {preset.description}
                </div>
              </button>
            ))}
          </div>
        </section>

        <section className="card stack">
          <h2 className="card-title">{t.export.optionsTitle}</h2>
          <div className="grid-2">
            <div>
              <label className="muted">Format</label>
              <select
                className="select"
                value={options.format}
                onChange={(e) => setOptions({ ...options, format: e.target.value as ExportFormat })}
              >
                <option value="md">Markdown (.md)</option>
                <option value="txt">Plain Text (.txt)</option>
                <option value="json">JSON (.json)</option>
                <option value="srt">SubRip (.srt)</option>
                <option value="vtt">WebVTT (.vtt)</option>
                <option value="csv">CSV (.csv)</option>
              </select>
            </div>
            <div>
              <label className="muted">Timestamp Style</label>
              <select
                className="select"
                value={options.timestamp_style}
                onChange={(e) =>
                  setOptions({ ...options, timestamp_style: e.target.value as TimestampStyle })
                }
              >
                <option value="none">なし (none)</option>
                <option value="start">開始時刻のみ (start)</option>
                <option value="start_end">開始・終了 (start_end)</option>
                <option value="word">単語時刻優先 (word)</option>
              </select>
            </div>
          </div>

          {(
            [
              ["include_transcript", "全文文字起こしを含める"],
              ["include_summary", "要約を含める"],
              ["include_metadata", "メタデータ（日時・長さ等）を含める"],
              ["include_speaker", "話者名を表示する"],
              ["remove_fillers", "フィラー（えーと・あのー等）を除去"],
              ["remove_repetitions", "言い直し・繰り返しを除去"],
              ["use_edited_if_available", "編集版があれば優先（OFFで原本Verbatim固定）"],
            ] as [keyof ExportOptions, string][]
          ).map(([key, label]) => (
            <label key={key} className="toggle-row" style={{ cursor: "pointer" }}>
              <span>{label}</span>
              <input
                type="checkbox"
                checked={Boolean(options[key])}
                onChange={() => setOptions({ ...options, [key]: !options[key] })}
              />
            </label>
          ))}
        </section>
      </div>

      <section className="card stack">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h2 className="card-title">
            <FileCode size={16} />
            {t.export.previewTitle}
          </h2>
          <div className="row">
            <button className="btn btn-sm" onClick={() => void handleCopy()} disabled={!preview || detailLoading}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? t.export.copied : t.export.copy}
            </button>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => void handleDownload()}
              disabled={!preview || detailLoading || previewLoading}
            >
              <Download size={13} />
              {t.export.download}
            </button>
          </div>
        </div>

        {preview && <div className="muted mono">Filename: {preview.suggestedFilename}</div>}

        {preview?.warnings.map((w, i) => (
          <div key={i} className="status-pill warning" style={{ borderRadius: 8 }}>
            <AlertTriangle size={14} />
            {w}
          </div>
        ))}

        <div className="code-preview">
          {detailLoading || previewLoading
            ? "プレビュー生成中..."
            : preview?.content ?? "セッションを選択してください。"}
        </div>
      </section>
    </div>
  );
};
