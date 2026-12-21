import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ExportFormat,
  ExportOptions,
  SessionMetadata,
  Summary,
  TimestampStyle,
  TranscriptRevision,
} from "@lectra/schema";
import { Banner, Button, Switch } from "@serendie/ui";
import { EXPORT_PRESETS, ExportPreviewChunk, desktopApi, isTauriRuntime } from "../api/client";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { ConfirmDialog, SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";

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

const OPTION_KEYS: (keyof ExportOptions)[] = [
  "include_transcript",
  "include_summary",
  "include_metadata",
  "include_speaker",
  "remove_fillers",
  "remove_repetitions",
  "use_edited_if_available",
];

const CHUNK_LINES = 200;

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildFallbackFilename(session: SessionMetadata, options: ExportOptions): string {
  const date = session.started_at.slice(0, 10);
  const safeTitle = session.title.replace(/[/\\:*?"<>|]/g, "_").trim() || "session";
  const base = options.filename_template
    ? options.filename_template.replace("{date}", date).replace("{title}", safeTitle)
    : `${date}_${safeTitle}`;
  return `${base}.${options.format}`;
}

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
  const t = useMessages();
  const { t: translate } = useTranslation();
  const [options, setOptions] = useState<ExportOptions>(EXPORT_PRESETS[0].options);
  const [activePresetId, setActivePresetId] = useState<string | null>(EXPORT_PRESETS[0].id);

  // Lazy preview: closed by default, loaded incrementally in chunks while scrolled.
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewChunks, setPreviewChunks] = useState<string[]>([]);
  const [previewMeta, setPreviewMeta] = useState<Omit<ExportPreviewChunk, "content"> | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [overwritePath, setOverwritePath] = useState<string | null>(null);

  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadedLinesRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const versionRef = useRef(0);

  const timestampOptions = useMemo(
    () => [
      { value: "none", label: t.export.timestamps.none },
      { value: "start", label: t.export.timestamps.start },
      { value: "start_end", label: t.export.timestamps.start_end },
      { value: "word", label: t.export.timestamps.word },
    ],
    [t.export.timestamps]
  );

  const sessionOptions = useMemo(() => {
    if (sessions.length === 0) return [{ value: "", label: t.export.noSessions }];
    return sessions.map((s) => ({ value: s.session_id, label: s.title }));
  }, [sessions, t.export.noSessions]);

  const suggestedFilename = useMemo(() => {
    if (previewMeta?.suggestedFilename) return previewMeta.suggestedFilename;
    if (!selectedSession) return "";
    return buildFallbackFilename(selectedSession, options);
  }, [previewMeta?.suggestedFilename, selectedSession, options]);

  // Fetch initial preview chunk only when preview panel is open (debounced 140ms).
  useEffect(() => {
    versionRef.current += 1;
    const reqVersion = versionRef.current;

    if (!previewOpen || !selectedSession || detailLoading) {
      setPreviewChunks([]);
      setPreviewMeta(null);
      loadedLinesRef.current = 0;
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      void desktopApi
        .previewExportChunk(selectedSession, revision, summaries, options, 0, CHUNK_LINES)
        .then((res) => {
          if (versionRef.current !== reqVersion) return;
          const { content, ...meta } = res;
          setPreviewChunks(content ? [content] : []);
          setPreviewMeta(meta);
          loadedLinesRef.current = res.offsetLines + res.returnedLines;
          if (previewScrollRef.current) {
            previewScrollRef.current.scrollTop = 0;
          }
        })
        .catch((err) => {
          if (versionRef.current === reqVersion) {
            onError(translate("export.previewError", { error: String(err) }));
          }
        })
        .finally(() => {
          if (versionRef.current === reqVersion) {
            setPreviewLoading(false);
          }
        });
    }, 140);

    return () => {
      window.clearTimeout(timer);
    };
  }, [previewOpen, selectedSession, revision, summaries, options, detailLoading, onError, translate]);

  const loadNextChunk = useCallback(async () => {
    if (
      !previewOpen ||
      !selectedSession ||
      detailLoading ||
      !previewMeta?.hasMore ||
      loadingMoreRef.current
    ) {
      return;
    }
    const reqVersion = versionRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const res = await desktopApi.previewExportChunk(
        selectedSession,
        revision,
        summaries,
        options,
        loadedLinesRef.current,
        CHUNK_LINES
      );
      if (versionRef.current !== reqVersion) return;
      const { content, ...meta } = res;
      if (content) {
        setPreviewChunks((prev) => [...prev, content]);
      }
      setPreviewMeta(meta);
      loadedLinesRef.current = res.offsetLines + res.returnedLines;
    } catch (err) {
      if (versionRef.current === reqVersion) {
        onError(translate("export.previewError", { error: String(err) }));
      }
    } finally {
      loadingMoreRef.current = false;
      if (versionRef.current === reqVersion) {
        setLoadingMore(false);
      }
    }
  }, [previewOpen, selectedSession, detailLoading, previewMeta?.hasMore, revision, summaries, options, onError, translate]);

  // Incrementally load subsequent chunks as the user scrolls near the bottom of the preview box.
  useEffect(() => {
    if (!previewOpen || !previewMeta?.hasMore) return;
    const root = previewScrollRef.current;
    const target = sentinelRef.current;
    if (!root || !target) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadNextChunk();
        }
      },
      { root, rootMargin: "160px" }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [previewOpen, previewMeta?.hasMore, previewChunks.length, loadNextChunk]);

  const applyPreset = (presetId: string) => {
    const found = EXPORT_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setActivePresetId(presetId);
    setOptions({ ...found.options });
  };

  const updateOption = (patch: Partial<ExportOptions>) => {
    setActivePresetId(null);
    setOptions((prev) => ({ ...prev, ...patch }));
  };

  const writeToPath = async (destPath: string, allowOverwrite: boolean) => {
    if (!selectedSession) return;
    setExporting(true);
    try {
      const res = await desktopApi.writeExportFileAtPath(
        selectedSession,
        options,
        destPath,
        allowOverwrite
      );
      if (res.status === "written") {
        onNotice(translate("export.writtenNotice", { path: res.path }));
      } else if (res.status === "exists") {
        setOverwritePath(res.destPath);
      }
    } catch (err) {
      onError(translate("export.writeError", { error: String(err) }));
    } finally {
      setExporting(false);
    }
  };

  const handleDownload = async () => {
    if (!selectedSession || detailLoading) return;
    if (isTauriRuntime()) {
      try {
        const destPath = await desktopApi.pickExportPath(suggestedFilename);
        if (!destPath) return;
        await writeToPath(destPath, false);
      } catch (err) {
        onError(translate("export.writeError", { error: String(err) }));
      }
      return;
    }
    const full = await desktopApi.previewExport(selectedSession, revision, summaries, options);
    const blob = new Blob([full.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = full.suggestedFilename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopy = async () => {
    if (!selectedSession || detailLoading || copying) return;
    setCopying(true);
    try {
      const full = await desktopApi.previewExport(selectedSession, revision, summaries, options);
      await navigator.clipboard.writeText(full.content);
      setCopied(true);
      onNotice(t.export.copied);
      setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      onError(translate("export.previewError", { error: String(err) }));
    } finally {
      setCopying(false);
    }
  };

  const previewStats = useMemo(() => {
    if (!previewMeta) return null;
    const loc = locale === "ja" ? "ja-JP" : "en-US";
    return translate("export.statsLines", {
      lines: previewMeta.totalLines.toLocaleString(loc),
      size: formatBytesShort(previewMeta.totalBytes),
    });
  }, [locale, previewMeta, translate]);

  const previewText = useMemo(() => previewChunks.join(""), [previewChunks]);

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
              {activePresetId === null && (
                <StatusBadge tone="notice" size="small">
                  {t.export.customPresetBadge}
                </StatusBadge>
              )}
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
                const localized = t.export.presets[preset.id];
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    className={`card-interactive stack-xs${selected ? " selected" : ""}`}
                    onClick={() => applyPreset(preset.id)}
                  >
                    <div className="section-label">{localized?.name ?? preset.name}</div>
                    <div className="muted">{localized?.description ?? preset.description}</div>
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
                label={t.export.formatLabel}
                items={FORMAT_OPTIONS}
                value={options.format}
                onChange={(val) => updateOption({ format: val as ExportFormat })}
              />
              <SerendieSelect
                label={t.export.timestampLabel}
                items={timestampOptions}
                value={options.timestamp_style}
                onChange={(val) => updateOption({ timestamp_style: val as TimestampStyle })}
              />
            </div>

            <div>
              {OPTION_KEYS.map((key) => (
                <div key={key} className="switch-row">
                  <Switch
                    label={t.export.optionLabels[key] ?? key}
                    checked={Boolean(options[key])}
                    onCheckedChange={(details) => updateOption({ [key]: details.checked })}
                  />
                </div>
              ))}
            </div>
          </section>
        </div>

        <section className="card stack export-preview-sticky">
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
                disabled={!selectedSession || detailLoading || copying}
              >
                {copied ? t.export.copied : t.export.copy}
              </Button>
              <Button
                styleType="filled"
                size="medium"
                leftIcon={<SymIcon name="download" size="sm" />}
                onClick={() => void handleDownload()}
                disabled={!selectedSession || detailLoading || exporting}
              >
                {t.export.download}
              </Button>
            </div>
          </div>

          {selectedSession && (
            <div className="row-between muted mono tabular-nums">
              <span>{suggestedFilename}</span>
              <div className="row">
                {previewStats && <span>{previewStats}</span>}
                <Button
                  styleType="ghost"
                  size="small"
                  leftIcon={<SymIcon name={previewOpen ? "chevron-up" : "chevron-down"} size="xs" />}
                  onClick={() => setPreviewOpen((v) => !v)}
                >
                  {previewOpen ? t.export.hidePreview : t.export.showPreview}
                </Button>
              </div>
            </div>
          )}

          {previewMeta?.warnings.map((w, i) => (
            <Banner
              key={i}
              type="warning"
              title={translate("common.confirmTitle")}
              description={w}
            />
          ))}

          {!selectedSession ? (
            <div className="card-subtle muted">{t.export.selectSession}</div>
          ) : !previewOpen ? (
            <div className="card-subtle row-between">
              <span className="muted">{t.export.previewHiddenHint}</span>
              <Button
                styleType="outlined"
                size="small"
                onClick={() => setPreviewOpen(true)}
              >
                {t.export.showPreview}
              </Button>
            </div>
          ) : (
            <div ref={previewScrollRef} className="code-preview mono">
              {detailLoading || previewLoading ? (
                t.export.generating
              ) : (
                <>
                  {previewText}
                  {previewMeta?.hasMore && (
                    <div ref={sentinelRef} className="muted" style={{ paddingTop: "var(--spacing-sd-system-dimension-spacing-small)" }}>
                      {loadingMore ? t.export.loadingMore : ""}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        isOpen={overwritePath !== null}
        title={t.export.overwriteTitle}
        description={translate("export.overwriteConfirm", { path: overwritePath ?? "" })}
        confirmLabel={t.export.overwriteAction}
        cancelLabel={t.storage.cancel}
        onConfirm={() => {
          const path = overwritePath;
          if (path) void writeToPath(path, true);
        }}
        onClose={() => setOverwritePath(null)}
      />
    </div>
  );
};
