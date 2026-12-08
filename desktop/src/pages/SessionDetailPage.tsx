import React, { useMemo, useState } from "react";
import {
  SessionMetadata,
  SessionPolicy,
  Summary,
  TranscriptRevision,
  formatMsShort,
} from "@lectra/schema";
import {
  Edit3,
  History,
  Pause,
  Play,
  RotateCcw,
  Shield,
  Sparkles,
  Volume2,
} from "lucide-react";
import { Locale, getMessages } from "../i18n";

interface SessionDetailPageProps {
  locale: Locale;
  session: SessionMetadata | null;
  revisions: TranscriptRevision[];
  summaries: Summary[];
  initialSeekMs?: number;
  onSaveDerivedEdit: (parentRevId: string, segmentId: string, text: string) => void;
  onRestoreRevision: (revisionId: string) => void;
  onGenerateSummary: (templateId: string) => void;
  onUpdatePolicy: (policy: SessionPolicy) => void;
}

const WAVEFORM_BARS = [
  18, 32, 48, 25, 64, 72, 40, 52, 85, 62, 30, 44, 76, 88, 55, 42, 68, 90, 58, 36,
  24, 50, 74, 82, 46, 38, 66, 78, 54, 40, 28, 60, 84, 70, 48, 34, 62, 52, 36, 22,
];

export const SessionDetailPage: React.FC<SessionDetailPageProps> = ({
  locale,
  session,
  revisions,
  summaries,
  initialSeekMs = 0,
  onSaveDerivedEdit,
  onRestoreRevision,
  onGenerateSummary,
  onUpdatePolicy,
}) => {
  const t = getMessages(locale);
  const [tab, setTab] = useState<"transcript" | "summary" | "policy">("transcript");
  const [playMs, setPlayMs] = useState<number>(initialSeekMs);
  const [playing, setPlaying] = useState(false);
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [templateId, setTemplateId] = useState("講義要約");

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

  if (!session) {
    return <div className="card empty-state">Select a session from Home or Library.</div>;
  }

  const totalMs = Math.max(session.duration_ms, 60_000);
  const progressRatio = Math.min(1, playMs / totalMs);

  const seekTo = (ms: number) => {
    setPlayMs(ms);
    setPlaying(true);
  };

  const togglePolicyField = (key: keyof SessionPolicy) => {
    onUpdatePolicy({ ...session.policy, [key]: !session.policy[key] });
  };

  return (
    <div className="stack">
      {/* Audio Player + Waveform Header */}
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17 }}>{session.title}</h2>
            <div className="muted mono" style={{ marginTop: 2 }}>
              {session.started_at} · v{session.version} · {activeRevision?.model_id ?? "No ASR yet"}
            </div>
          </div>
          <div className="row">
            <span className="tag accent">
              {activeRevision?.origin === "manual" ? t.detail.editedBadge : t.detail.originalBadge}
            </span>
            {originalRevision && activeRevision && originalRevision.revision_id !== activeRevision.revision_id && (
              <button
                className="btn btn-sm"
                onClick={() => onRestoreRevision(originalRevision.revision_id)}
              >
                <RotateCcw size={13} />
                {t.detail.restoreOriginal}
              </button>
            )}
          </div>
        </div>

        <div className="row" style={{ gap: 14 }}>
          <button
            className="btn btn-primary"
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? "Pause" : "Play"}
          >
            {playing ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <span className="mono" style={{ minWidth: 106, fontSize: 13 }}>
            {formatMsShort(playMs)} / {formatMsShort(totalMs)}
          </span>
          <div
            className="waveform"
            style={{ flex: 1 }}
            role="slider"
            aria-label="Audio timeline"
            aria-valuemin={0}
            aria-valuemax={totalMs}
            aria-valuenow={playMs}
            tabIndex={0}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
              setPlayMs(Math.round(ratio * totalMs));
            }}
          >
            {WAVEFORM_BARS.map((h, i) => (
              <div
                key={i}
                className={`waveform-bar ${i / WAVEFORM_BARS.length <= progressRatio ? "played" : ""}`}
                style={{ height: `${Math.round((h / 100) * 44)}px` }}
              />
            ))}
          </div>
          <Volume2 size={16} style={{ color: "var(--text-muted)" }} />
        </div>
      </section>

      {/* Tabs */}
      <div className="row">
        <button
          className={`btn ${tab === "transcript" ? "btn-primary" : ""}`}
          onClick={() => setTab("transcript")}
        >
          <History size={14} />
          {t.detail.transcriptTab}
        </button>
        <button
          className={`btn ${tab === "summary" ? "btn-primary" : ""}`}
          onClick={() => setTab("summary")}
        >
          <Sparkles size={14} />
          {t.detail.summaryTab}
        </button>
        <button
          className={`btn ${tab === "policy" ? "btn-primary" : ""}`}
          onClick={() => setTab("policy")}
        >
          <Shield size={14} />
          {t.detail.policyTab}
        </button>

        {revisions.length > 1 && tab === "transcript" && (
          <select
            className="select"
            style={{ width: 250, marginLeft: "auto" }}
            value={activeRevision?.revision_id ?? ""}
            onChange={(e) => onRestoreRevision(e.target.value)}
            aria-label="Revision selector"
          >
            {revisions.map((r, idx) => (
              <option key={r.revision_id} value={r.revision_id}>
                Rev #{idx + 1} · {r.origin} ({r.created_at.slice(11, 19)})
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Tab Content */}
      {tab === "transcript" && (
        <section className="card">
          {!activeRevision || activeRevision.segments.length === 0 ? (
            <div className="empty-state">No transcript segments yet.</div>
          ) : (
            <div className="stack" style={{ gap: 6 }}>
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
                      className="ts-chip mono"
                      onClick={() => seekTo(seg.start_ms)}
                      title="Jump audio to this segment"
                    >
                      {formatMsShort(seg.start_ms)}
                    </button>
                    <div>
                      <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
                        <span className="muted" style={{ fontWeight: 600 }}>
                          {seg.speaker_id ?? (seg.speaker_kind === "self" ? "Me" : "Unknown")}{" "}
                          <span className="tag">{seg.speaker_kind}</span>
                          {seg.edited && <span className="tag accent" style={{ marginLeft: 4 }}>edited</span>}
                        </span>
                        {!isEditing && (
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              setEditingSegId(seg.segment_id);
                              setDraftText(text);
                            }}
                          >
                            <Edit3 size={12} />
                            {t.detail.editSegment}
                          </button>
                        )}
                      </div>

                      {isEditing ? (
                        <div className="stack" style={{ gap: 8 }}>
                          <textarea
                            className="textarea"
                            rows={3}
                            value={draftText}
                            onChange={(e) => setDraftText(e.target.value)}
                          />
                          <div className="row">
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={() => {
                                onSaveDerivedEdit(activeRevision.revision_id, seg.segment_id, draftText);
                                setEditingSegId(null);
                              }}
                            >
                              {t.detail.saveRevision}
                            </button>
                            <button
                              className="btn btn-sm"
                              onClick={() => setEditingSegId(null)}
                            >
                              {t.detail.cancel}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <div>{text}</div>
                          {seg.edited && seg.edited !== seg.verbatim && (
                            <div className="muted" style={{ marginTop: 4, fontSize: 11 }}>
                              Verbatim原本: {seg.verbatim}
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

      {tab === "summary" && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div className="row">
              <select
                className="select"
                style={{ width: 200 }}
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
              >
                <option value="講義要約">講義要約</option>
                <option value="重要語句">重要語句</option>
                <option value="課題・試験情報">課題・試験情報</option>
                <option value="復習問題">復習問題</option>
              </select>
              <button className="btn btn-primary" onClick={() => onGenerateSummary(templateId)}>
                <Sparkles size={14} />
                {t.detail.generateSummary}
              </button>
            </div>
          </div>

          <div className="status-pill warning" style={{ borderRadius: 8 }}>
            {t.detail.aiDisclaimer}
          </div>

          {summaries.length === 0 ? (
            <div className="empty-state">No summaries generated for this session yet.</div>
          ) : (
            summaries.map((sum) => (
              <div
                key={sum.summary_id}
                style={{
                  padding: 16,
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--bg-app)",
                }}
              >
                <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                  <strong>{sum.template_id}</strong>
                  <span className="muted mono">
                    {sum.provider} · {sum.model_id}
                  </span>
                </div>
                <pre
                  style={{
                    margin: 0,
                    whiteSpace: "pre-wrap",
                    fontFamily: "inherit",
                    lineHeight: 1.65,
                  }}
                >
                  {sum.markdown}
                </pre>
                {sum.citations.length > 0 && (
                  <div className="row" style={{ marginTop: 12 }}>
                    <span className="muted">根拠:</span>
                    {sum.citations.map((c) => (
                      <button
                        key={c.segment_id}
                        className="ts-chip mono"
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
              </div>
            ))
          )}
        </section>
      )}

      {tab === "policy" && (
        <section className="card stack">
          <div className="status-pill local" style={{ borderRadius: 8 }}>
            <Shield size={14} />
            {t.detail.policyNotice}
          </div>
          {(
            [
              ["server_sync_allowed", "任意ホストサーバーへの同期を許可"],
              ["remote_audio_allowed", "元音声チャンクのリモート送信を許可"],
              ["remote_transcript_allowed", "文字起こしテキストのリモート送信を許可"],
              ["remote_summary_allowed", "要約データのリモート送信を許可"],
              ["cloud_ai_allowed", "外部クラウドAI APIへの送信を許可"],
              ["cloud_storage_allowed", "Google Drive 等の外部ストレージ同期を許可"],
              ["mcp_allowed", "サーバー経由の読み取り専用MCP公開を許可"],
            ] as [keyof SessionPolicy, string][]
          ).map(([key, label]) => (
            <label key={key} className="toggle-row" style={{ cursor: "pointer" }}>
              <div>
                <div style={{ fontWeight: 500 }}>{label}</div>
                <div className="muted mono">{key}</div>
              </div>
              <input
                type="checkbox"
                checked={session.policy[key]}
                onChange={() => togglePolicyField(key)}
              />
            </label>
          ))}
        </section>
      )}
    </div>
  );
};
