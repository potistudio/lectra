import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  SessionMetadata,
  SessionPolicy,
  Summary,
  TranscriptRevision,
  formatMsShort,
} from "@lectra/schema";
import {
  Banner,
  Button,
  IconButton,
  Switch,
  TabItem,
  Tabs,
  TextArea,
} from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";

interface SessionDetailPageProps {
  locale: Locale;
  session: SessionMetadata | null;
  revisions: TranscriptRevision[];
  summaries: Summary[];
  audioDataUrl: string | null;
  loading: boolean;
  transcribing: boolean;
  initialSeekMs?: number;
  onTranscribe: () => void;
  onSaveDerivedEdit: (parentRevId: string, segmentId: string, text: string) => void;
  onRestoreRevision: (revisionId: string) => void;
  onGenerateSummary: (templateId: string) => void;
  onUpdatePolicy: (policy: SessionPolicy) => void;
}

const WAVEFORM_BARS = [
  18, 32, 48, 25, 64, 72, 40, 52, 85, 62, 30, 44, 76, 88, 55, 42, 68, 90, 58, 36,
  24, 50, 74, 82, 46, 38, 66, 78, 54, 40, 28, 60, 84, 70, 48, 34, 62, 52, 36, 22,
];

const SUMMARY_TEMPLATES = [
  { value: "講義要約", label: "講義要約" },
  { value: "重要語句", label: "重要語句" },
  { value: "課題・試験情報", label: "課題・試験情報" },
  { value: "復習問題", label: "復習問題" },
];

export const SessionDetailPage: React.FC<SessionDetailPageProps> = ({
  locale,
  session,
  revisions,
  summaries,
  audioDataUrl,
  loading,
  transcribing,
  initialSeekMs = 0,
  onTranscribe,
  onSaveDerivedEdit,
  onRestoreRevision,
  onGenerateSummary,
  onUpdatePolicy,
}) => {
  const t = getMessages(locale);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [tab, setTab] = useState<"transcript" | "summary" | "policy">("transcript");
  const [playMs, setPlayMs] = useState<number>(initialSeekMs);
  const [audioDurationMs, setAudioDurationMs] = useState<number>(0);
  const [playing, setPlaying] = useState(false);
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [templateId, setTemplateId] = useState("講義要約");

  useEffect(() => {
    setPlayMs(initialSeekMs);
    setPlaying(false);
    setAudioDurationMs(0);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = initialSeekMs / 1000;
    }
  }, [session?.session_id, initialSeekMs]);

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
    return <div className="card empty-state">セッションを選んでください。</div>;
  }

  const totalMs = Math.max(audioDurationMs, session.duration_ms, 1000);
  const progressRatio = Math.min(1, playMs / totalMs);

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

  const seekTo = (ms: number) => {
    setPlayMs(ms);
    const el = audioRef.current;
    if (el && audioDataUrl) {
      el.currentTime = ms / 1000;
      void el
        .play()
        .then(() => setPlaying(true))
        .catch(() => {});
    }
  };

  const setPolicyField = (key: keyof SessionPolicy, checked: boolean) => {
    onUpdatePolicy({ ...session.policy, [key]: checked });
  };

  return (
    <div className="stack">
      <audio
        ref={audioRef}
        src={audioDataUrl ?? undefined}
        onTimeUpdate={(e) => setPlayMs(Math.round(e.currentTarget.currentTime * 1000))}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) {
            setAudioDurationMs(Math.round(e.currentTarget.duration * 1000));
          }
        }}
        onEnded={() => setPlaying(false)}
      />

      {/* Audio Player & Header Card */}
      <section className="card stack-sm">
        <div className="row-between row-start">
          <div className="stack-xs">
            <h2 className="page-heading">{session.title}</h2>
            <div className="muted mono tabular-nums">
              {new Date(session.started_at).toLocaleString(locale === "ja" ? "ja-JP" : "en-US")} ·{" "}
              {activeRevision?.model_id ?? (locale === "ja" ? "未文字起こし" : "Not transcribed")}
            </div>
          </div>
          <div className="row">
            <Button
              styleType="filled"
              size="small"
              isLoading={transcribing}
              disabled={transcribing || loading}
              leftIcon={<SymIcon name="music" size="xs" />}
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
                  size="small"
                  leftIcon={<SymIcon name="refresh" size="xs" />}
                  onClick={() => onRestoreRevision(originalRevision.revision_id)}
                >
                  {t.detail.restoreOriginal}
                </Button>
              )}
          </div>
        </div>

        <div className="row-md">
          <IconButton
            shape="rectangle"
            styleType="filled"
            size="medium"
            onClick={togglePlay}
            disabled={!audioDataUrl}
            title={audioDataUrl ? "Play / Pause" : "音声がありません"}
            aria-label={playing ? "Pause" : "Play"}
            icon={<SymIcon name={playing ? "pause" : "play"} size="sm" />}
          />
          <span className="mono tabular-nums text-strong">
            {formatMsShort(playMs)} / {formatMsShort(totalMs)}
          </span>
          <div
            className="waveform"
            role="slider"
            aria-label="Audio timeline"
            aria-valuemin={0}
            aria-valuemax={totalMs}
            aria-valuenow={playMs}
            tabIndex={0}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
              seekTo(Math.round(ratio * totalMs));
            }}
          >
            {WAVEFORM_BARS.map((h, i) => (
              <div
                key={i}
                className={`waveform-bar ${i / WAVEFORM_BARS.length <= progressRatio ? "played" : ""}`}
                style={{ height: `${h}%` }}
              />
            ))}
          </div>
          <SymIcon
            name="volume-high"
            size="sm"
            className={audioDataUrl ? "sd-icon-primary" : "sd-icon-muted"}
          />
        </div>
        {!audioDataUrl && <div className="muted">音声がありません。</div>}
      </section>

      {/* Tabs + Revision Selector */}
      <div className="row-between">
        <Tabs
          value={tab}
          className="sd-tabs-bar sd-tabs-inline"
          onValueChange={(details) => {
            if (
              details.value === "transcript" ||
              details.value === "summary" ||
              details.value === "policy"
            ) {
              setTab(details.value);
            }
          }}
        >
          <TabItem title={t.detail.transcriptTab} value="transcript" />
          <TabItem
            title={t.detail.summaryTab}
            value="summary"
            badge={summaries.length > 0 ? summaries.length : undefined}
          />
          <TabItem title={t.detail.policyTab} value="policy" />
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

      {loading && <div className="card muted">読み込み中...</div>}

      {/* Transcript Tab */}
      {!loading && tab === "transcript" && (
        <section className="card">
          {!activeRevision || activeRevision.segments.length === 0 ? (
            <div className="empty-state">まだ文字起こししていません。</div>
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
                        <div className="stack-sm">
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
                            <div className="muted">原文：{seg.verbatim}</div>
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
        <section className="card stack">
          <div className="row">
            <SerendieSelect
              className="sd-select-md"
              items={SUMMARY_TEMPLATES}
              value={templateId}
              onChange={setTemplateId}
              ariaLabel="Summary template"
            />
            <Button
              styleType="filled"
              size="small"
              disabled={!activeRevision}
              leftIcon={<SymIcon name="star" size="xs" />}
              onClick={() => onGenerateSummary(templateId)}
            >
              {t.detail.generateSummary}
            </Button>
          </div>

          <Banner
            type="warning"
            title={locale === "ja" ? "AI 要約について" : "AI Summary Notice"}
            description={t.detail.aiDisclaimer}
          />

          {summaries.length === 0 ? (
            <div className="empty-state">まだ要約がありません。</div>
          ) : (
            summaries.map((sum) => (
              <article key={sum.summary_id} className="card-subtle stack-sm">
                <div className="row-between">
                  <strong className="section-label">{sum.template_id}</strong>
                  <span className="muted mono tabular-nums">
                    {sum.provider} · {sum.model_id}
                  </span>
                </div>
                <pre className="summary-prose">{sum.markdown}</pre>
                {sum.citations.length > 0 && (
                  <div className="row">
                    <span className="muted">根拠:</span>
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
                        ▶ {formatMsShort(c.start_ms)}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            ))
          )}
        </section>
      )}

      {/* Policy Tab */}
      {!loading && tab === "policy" && (
        <section className="card stack">
          <Banner
            type="information"
            title={locale === "ja" ? "既定拒否ポリシー (Default Deny)" : "Default Deny Policy"}
            description={t.detail.policyNotice}
            icon={<SymIcon name="shield" size="md" />}
          />
          <div>
            {(
              [
                ["server_sync_allowed", "サーバーに同期"],
                ["remote_audio_allowed", "音声をサーバーに送信"],
                ["remote_transcript_allowed", "文字起こしをサーバーに送信"],
                ["remote_summary_allowed", "要約をサーバーに送信"],
                ["cloud_ai_allowed", "クラウド AI に送信"],
                ["cloud_storage_allowed", "Google Drive などに保存"],
                ["mcp_allowed", "MCP で公開"],
              ] as [keyof SessionPolicy, string][]
            ).map(([key, label]) => (
              <div key={key} className="switch-row">
                <Switch
                  label={label}
                  checked={session.policy[key]}
                  onCheckedChange={(details) => setPolicyField(key, details.checked)}
                />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
