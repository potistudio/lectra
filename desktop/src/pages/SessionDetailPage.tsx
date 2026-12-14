import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  SessionMetadata,
  Summary,
  TranscriptRevision,
  formatMsShort,
} from "@lectra/schema";
import {
  Button,
  IconButton,
  TabItem,
  Tabs,
  TextArea,
  TextField,
} from "@serendie/ui";
import type { SessionAudio } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";
import { PlaybackWaveform, decodeWaveformPeaks } from "../components/PlaybackWaveform";
import { SummaryMarkdown } from "../components/SummaryMarkdown";

interface SessionDetailPageProps {
  locale: Locale;
  session: SessionMetadata | null;
  revisions: TranscriptRevision[];
  summaries: Summary[];
  sessionAudio: SessionAudio | null;
  loading: boolean;
  transcribing: boolean;
  generatingSummary: boolean;
  initialSeekMs?: number;
  onBack: () => void;
  onExport: () => void;
  onRenameSession: (title: string) => void;
  onTranscribe: () => void;
  onSaveDerivedEdit: (parentRevId: string, segmentId: string, text: string) => void;
  onRestoreRevision: (revisionId: string) => void;
  onGenerateSummary: (templateId: string, customPrompt?: string) => void;
}

export const SessionDetailPage: React.FC<SessionDetailPageProps> = ({
  locale,
  session,
  revisions,
  summaries,
  sessionAudio,
  loading,
  transcribing,
  generatingSummary,
  initialSeekMs = 0,
  onBack,
  onExport,
  onRenameSession,
  onTranscribe,
  onSaveDerivedEdit,
  onRestoreRevision,
  onGenerateSummary,
}) => {
  const t = getMessages(locale);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [tab, setTab] = useState<"transcript" | "summary">("transcript");
  const [playMs, setPlayMs] = useState<number>(initialSeekMs);
  const [audioDurationMs, setAudioDurationMs] = useState<number>(0);
  const [playing, setPlaying] = useState(false);
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [templateId, setTemplateId] = useState("講義要約");
  const [customPrompt, setCustomPrompt] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [decodedWaveform, setDecodedWaveform] = useState<{
    audio: SessionAudio;
    peaks: number[] | null;
  } | null>(null);

  const audioDataUrl = sessionAudio?.dataUrl;
  const decodeResult = decodedWaveform?.audio === sessionAudio ? decodedWaveform : null;
  const waveformPeaks = sessionAudio?.waveformPeaks ?? decodeResult?.peaks;

  const summaryTemplates = useMemo(
    () => [
      { value: "講義要約", label: t.detail.summaryTemplates.lecture },
      { value: "重要語句", label: t.detail.summaryTemplates.keywords },
      { value: "課題・試験情報", label: t.detail.summaryTemplates.assignments },
      { value: "復習問題", label: t.detail.summaryTemplates.review },
      { value: "custom", label: t.detail.summaryTemplates.custom },
    ],
    [t.detail.summaryTemplates]
  );

  const resolveTemplateLabel = (id: string) =>
    summaryTemplates.find((tpl) => tpl.value === id)?.label ?? id;

  useEffect(() => {
    setPlayMs(initialSeekMs);
    setPlaying(false);
    setRenaming(false);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = initialSeekMs / 1000;
    }
  }, [session?.session_id, initialSeekMs]);

  useEffect(() => {
    setDecodedWaveform(null);
    if (!sessionAudio || sessionAudio.waveformPeaks !== null) return;
    let cancelled = false;
    void decodeWaveformPeaks(sessionAudio.dataUrl).then(
      (peaks) => {
        if (!cancelled) setDecodedWaveform({ audio: sessionAudio, peaks });
      },
      () => {
        if (!cancelled) setDecodedWaveform({ audio: sessionAudio, peaks: null });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [sessionAudio]);

  const activeRevision = useMemo(() => {
    if (!session || revisions.length === 0) return null;
    return (
      revisions.find((r) => r.revision_id === session.current_revision_id) ??
      revisions[revisions.length - 1]
    );
  }, [session, revisions]);

  const originalRevision = useMemo(
    () => revisions.find((r) => r.parent_revision_id === null) ?? revisions[0] ?? null,
    [revisions]
  );

  const revisionOptions = useMemo(
    () =>
      revisions.map((r, idx) => ({
        value: r.revision_id,
        label: `Rev #${idx + 1} · ${r.origin} (${r.created_at.slice(11, 19)})`,
      })),
    [revisions]
  );

  if (!session) {
    return (
      <div className="stack">
        <div className="row">
          <Button
            styleType="ghost"
            size="small"
            leftIcon={<SymIcon name="arrow-left" size="xs" />}
            onClick={onBack}
          >
            {t.detail.backToLibrary}
          </Button>
        </div>
        <div className="card empty-state">
          {locale === "ja" ? "セッションを選んでください。" : "Please select a session."}
        </div>
      </div>
    );
  }

  const totalMs = audioDurationMs || Math.max(session.duration_ms, 1);
  const positionMs = Math.min(playMs, totalMs);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !audioDataUrl) {
      setPlaying((p) => !p);
      return;
    }
    if (el.paused) {
      void el
        .play()
        .then(() => setPlaying(true))
        .catch(() => setPlaying(false));
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  const seekTo = (ms: number, autoplay = true) => {
    setPlayMs(ms);
    const el = audioRef.current;
    if (el && audioDataUrl) {
      el.currentTime = ms / 1000;
      if (!autoplay) return;
      void el
        .play()
        .then(() => setPlaying(true))
        .catch(() => {});
    }
  };

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== session.title) {
      onRenameSession(trimmed);
    }
    setRenaming(false);
  };

  const canGenerateSummary =
    Boolean(activeRevision) &&
    !generatingSummary &&
    (templateId !== "custom" || customPrompt.trim().length > 0);

  return (
    <div className="stack">
      <audio
        ref={audioRef}
        src={audioDataUrl}
        onTimeUpdate={(e) => setPlayMs(Math.round(e.currentTarget.currentTime * 1000))}
        onEmptied={() => {
          setAudioDurationMs(0);
          setPlaying(false);
        }}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) {
            setAudioDurationMs(Math.round(e.currentTarget.duration * 1000));
            if (initialSeekMs > 0 && e.currentTarget.currentTime === 0) {
              e.currentTarget.currentTime = Math.min(initialSeekMs / 1000, e.currentTarget.duration);
            }
          }
        }}
        onEnded={() => setPlaying(false)}
      />

      {/* Top Back & Export bar */}
      <div className="row-between">
        <Button
          styleType="ghost"
          size="small"
          leftIcon={<SymIcon name="arrow-left" size="xs" />}
          onClick={onBack}
        >
          {t.detail.backToLibrary}
        </Button>
        <Button
          styleType="outlined"
          size="small"
          leftIcon={<SymIcon name="download" size="xs" />}
          onClick={onExport}
        >
          {t.detail.exportSession}
        </Button>
      </div>

      {/* Session Header Card */}
      <section className="card stack-sm">
        <div className="row-between row-start">
          <div className="stack-xs session-header-main">
            {renaming ? (
              <form
                className="row rename-inline-form panel-transition"
                onSubmit={(e) => {
                  e.preventDefault();
                  commitRename();
                }}
              >
                <div className="sd-field-flex">
                  <TextField
                    fullWidth
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    placeholder={t.detail.renamePlaceholder}
                    aria-label={t.detail.renamePlaceholder}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setRenaming(false);
                    }}
                  />
                </div>
                <Button
                  type="submit"
                  styleType="filled"
                  size="small"
                  disabled={!renameDraft.trim()}
                >
                  {t.detail.saveRevision}
                </Button>
                <Button
                  type="button"
                  styleType="outlined"
                  size="small"
                  onClick={() => setRenaming(false)}
                >
                  {t.detail.cancel}
                </Button>
              </form>
            ) : (
              <div className="row">
                <h2 className="page-heading">{session.title}</h2>
                <IconButton
                  shape="rectangle"
                  styleType="ghost"
                  size="small"
                  icon={<SymIcon name="edit" size="xs" />}
                  onClick={() => {
                    setRenameDraft(session.title);
                    setRenaming(true);
                  }}
                  title={t.detail.renameSession}
                  aria-label={t.detail.renameSession}
                />
              </div>
            )}
            <div className="muted mono tabular-nums">
              {new Date(session.started_at).toLocaleString(locale === "ja" ? "ja-JP" : "en-US")} ·{" "}
              {activeRevision?.model_id ?? (locale === "ja" ? "未文字起こし" : "Not transcribed")}
            </div>
          </div>

          <div className="row">
            <Button
              styleType="filled"
              size="medium"
              isLoading={transcribing}
              disabled={transcribing || loading}
              leftIcon={<SymIcon name="music" size="sm" />}
              onClick={onTranscribe}
            >
              {transcribing
                ? locale === "ja"
                  ? "文字起こし中..."
                  : "Transcribing..."
                : locale === "ja"
                  ? "文字起こし"
                  : "Transcribe"}
            </Button>
            {activeRevision && (
              <StatusBadge tone="primary" size="small">
                {activeRevision.origin === "manual"
                  ? t.detail.editedBadge
                  : t.detail.originalBadge}
              </StatusBadge>
            )}
            {originalRevision &&
              activeRevision &&
              originalRevision.revision_id !== activeRevision.revision_id && (
                <Button
                  styleType="outlined"
                  size="medium"
                  leftIcon={<SymIcon name="refresh" size="sm" />}
                  onClick={() => onRestoreRevision(originalRevision.revision_id)}
                >
                  {t.detail.restoreOriginal}
                </Button>
              )}
          </div>
        </div>
      </section>

      {/* Sticky Compact Audio Player & Dense Waveform */}
      <section className="card sticky-player-card" aria-label={t.detail.audioTimeline}>
        <div className="sticky-player-row">
          <IconButton
            shape="rectangle"
            styleType="filled"
            size="medium"
            onClick={togglePlay}
            disabled={!audioDataUrl}
            title={audioDataUrl ? (playing ? t.detail.pause : t.detail.play) : t.detail.noAudio}
            aria-label={playing ? t.detail.pause : t.detail.play}
            icon={<SymIcon name={playing ? "pause" : "play"} size="sm" />}
          />
          <span className="sticky-player-time mono tabular-nums text-strong">
            {formatMsShort(positionMs)} / {formatMsShort(totalMs)}
          </span>
          <PlaybackWaveform
            locale={locale}
            peaks={waveformPeaks}
            durationMs={totalMs}
            positionMs={positionMs}
            audioRef={audioRef}
            playing={playing}
            disabled={!audioDataUrl}
            ariaLabel={t.detail.audioTimeline}
            onSeek={(ms, autoplay = false) => seekTo(ms, autoplay)}
          />
        </div>
        {!loading && !audioDataUrl && <div className="muted sticky-player-note">{t.detail.noAudio}</div>}
        {decodeResult?.peaks === null && (
          <div className="muted sticky-player-note">{t.detail.waveformUnavailable}</div>
        )}
      </section>

      {/* Tabs + Revision Selector */}
      <div className="row-between">
        <Tabs
          value={tab}
          className="sd-tabs-bar sd-tabs-inline"
          onValueChange={(details) => {
            if (details.value === "transcript" || details.value === "summary") {
              setTab(details.value);
            }
          }}
        >
          <TabItem title={t.detail.transcriptTab} value="transcript" />
          <TabItem title={t.detail.summaryTab} value="summary" />
        </Tabs>

        {revisions.length > 1 && tab === "transcript" && (
          <SerendieSelect
            className="sd-select-lg"
            items={revisionOptions}
            value={activeRevision?.revision_id ?? ""}
            onChange={onRestoreRevision}
            ariaLabel="Revision selector"
          />
        )}
      </div>

      {loading && <div className="card muted">{locale === "ja" ? "読み込み中..." : "Loading..."}</div>}

      {/* Transcript Tab */}
      {!loading && tab === "transcript" && (
        <section key="transcript" className="card panel-transition">
          {!activeRevision || activeRevision.segments.length === 0 ? (
            <div className="empty-state">
              {locale === "ja" ? "まだ文字起こししていません。" : "No transcript yet."}
            </div>
          ) : (
            <div className="stack-xs">
              {activeRevision.segments.map((seg) => {
                const active = playMs >= seg.start_ms && playMs < seg.end_ms;
                const isEditing = editingSegId === seg.segment_id;
                const text = seg.edited ?? seg.verbatim;
                return (
                  <div
                    key={seg.segment_id}
                    className={`segment-row ${active ? "highlighted" : ""}`}
                  >
                    <button
                      type="button"
                      className="ts-chip mono tabular-nums"
                      onClick={() => seekTo(seg.start_ms)}
                      title={t.detail.jumpToSegment}
                    >
                      {formatMsShort(seg.start_ms)}
                    </button>
                    <div className="stack-xs">
                      <div className="row-between">
                        <span className="row muted">
                          <span className="text-strong">
                            {seg.speaker_id ?? (seg.speaker_kind === "self" ? "Me" : "Unknown")}
                          </span>
                          <StatusBadge tone="neutral" size="small">
                            {seg.speaker_kind}
                          </StatusBadge>
                          {seg.edited && (
                            <StatusBadge tone="primary" size="small">
                              edited
                            </StatusBadge>
                          )}
                        </span>
                        {!isEditing && (
                          <Button
                            styleType="ghost"
                            size="small"
                            leftIcon={<SymIcon name="edit" size="xs" />}
                            onClick={() => {
                              setEditingSegId(seg.segment_id);
                              setDraftText(text);
                            }}
                          >
                            {t.detail.editSegment}
                          </Button>
                        )}
                      </div>

                      {isEditing ? (
                        <div className="stack-sm panel-transition">
                          <TextArea
                            fullWidth
                            autoAdjustHeight
                            rows={3}
                            value={draftText}
                            onChange={(e) => setDraftText(e.target.value)}
                          />
                          <div className="row">
                            <Button
                              styleType="filled"
                              size="small"
                              onClick={() => {
                                onSaveDerivedEdit(
                                  activeRevision.revision_id,
                                  seg.segment_id,
                                  draftText
                                );
                                setEditingSegId(null);
                              }}
                            >
                              {t.detail.saveRevision}
                            </Button>
                            <Button
                              styleType="outlined"
                              size="small"
                              onClick={() => setEditingSegId(null)}
                            >
                              {t.detail.cancel}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="stack-xs">
                          <div className="text-body">{text}</div>
                          {seg.edited && seg.edited !== seg.verbatim && (
                            <div className="muted">
                              {locale === "ja" ? "原文：" : "Original: "}
                              {seg.verbatim}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Summary Tab */}
      {!loading && tab === "summary" && (
        <section key="summary" className="card stack panel-transition">
          <div className="summary-controls-grid">
            <SerendieSelect
              items={summaryTemplates}
              value={templateId}
              onChange={setTemplateId}
              ariaLabel="Summary template"
            />
            <Button
              styleType="filled"
              size="medium"
              isLoading={generatingSummary}
              disabled={!canGenerateSummary}
              leftIcon={<SymIcon name="star" size="sm" />}
              onClick={() =>
                onGenerateSummary(
                  templateId,
                  templateId === "custom" ? customPrompt.trim() : undefined
                )
              }
            >
              {generatingSummary ? t.detail.generatingSummary : t.detail.generateSummary}
            </Button>
          </div>

          {templateId === "custom" && (
            <div className="stack-xs panel-transition">
              <label htmlFor="custom-summary-prompt" className="sd-field-label">
                {t.detail.customPromptLabel}
              </label>
              <TextArea
                id="custom-summary-prompt"
                fullWidth
                autoAdjustHeight
                rows={3}
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                placeholder={t.detail.customPromptPlaceholder}
              />
            </div>
          )}

          {summaries.length === 0 ? (
            <div className="empty-state">
              {locale === "ja" ? "まだ要約がありません。" : "No summaries yet."}
            </div>
          ) : (
            summaries.map((sum) => {
              const headerLabel = resolveTemplateLabel(sum.template_id);
              return (
                <article key={sum.summary_id} className="card-subtle stack-sm">
                  <div className="row-between">
                    <strong className="section-label">{headerLabel}</strong>
                    <span className="muted mono tabular-nums">
                      {sum.provider} · {sum.model_id}
                    </span>
                  </div>
                  <SummaryMarkdown
                    markdown={sum.markdown}
                    headerTitle={headerLabel}
                    templateId={sum.template_id}
                  />
                  {sum.citations.length > 0 && (
                    <div className="row">
                      <span className="muted">{locale === "ja" ? "根拠:" : "Sources:"}</span>
                      {sum.citations.map((c) => (
                        <button
                          key={c.segment_id}
                          type="button"
                          className="ts-chip mono tabular-nums"
                          onClick={() => {
                            setTab("transcript");
                            seekTo(c.start_ms);
                          }}
                        >
                          <SymIcon name="play" size="xs" />
                          {formatMsShort(c.start_ms)}
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </section>
      )}
    </div>
  );
};
