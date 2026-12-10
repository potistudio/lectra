import React, { useEffect, useState } from "react";
import {
  Course,
  Job,
  RecordingState,
  SearchHit,
  SessionMetadata,
  formatMsShort,
} from "@lectra/schema";
import {
  Clock,
  FileAudio,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  Upload,
  Video,
} from "lucide-react";
import { RecordingAudioSource, ZoomWindowStatus, isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";

interface HomePageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  jobs: Job[];
  recordingState: RecordingState;
  elapsedMs: number;
  meterLevels: number[];
  searchQuery: string;
  searchHits: SearchHit[];
  zoomStatus: ZoomWindowStatus | null;
  zoomAutoFillTitle: boolean;
  onRefreshZoom: () => void;
  onSearchChange: (q: string) => void;
  onStartRecording: (title: string, courseId: string | null, audioSource: RecordingAudioSource) => void;
  onPauseRecording: () => void;
  onResumeRecording: () => void;
  onStopRecording: () => void;
  onImportNativeFile: (courseId: string | null) => void;
  onImportDemoFile: (fileName: string, courseId: string | null) => void;
  onOpenSession: (sessionId: string, seekMs?: number) => void;
}

export const HomePage: React.FC<HomePageProps> = ({
  locale,
  courses,
  sessions,
  jobs,
  recordingState,
  elapsedMs,
  meterLevels,
  searchQuery,
  searchHits,
  zoomStatus,
  zoomAutoFillTitle,
  onRefreshZoom,
  onSearchChange,
  onStartRecording,
  onPauseRecording,
  onResumeRecording,
  onStopRecording,
  onImportNativeFile,
  onImportDemoFile,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const isJa = locale === "ja";
  const [title, setTitle] = useState("");
  const [courseId, setCourseId] = useState<string>("");
  const [audioSource, setAudioSource] = useState<RecordingAudioSource>("mic");
  const [audioSourceTouched, setAudioSourceTouched] = useState(false);
  const zoomCaptureSupported = zoomStatus?.audio_capture_supported ?? false;
  const isRecording = recordingState === "recording";
  const isPaused = recordingState === "paused";
  const isActive = isRecording || isPaused;

  const activeJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");

  // Auto-fill title & matched course when Zoom meeting window is detected
  useEffect(() => {
    if (!zoomAutoFillTitle || isActive || !zoomStatus?.in_meeting || !zoomStatus.suggested_title) {
      return;
    }
    setTitle((prev) => (prev.trim() === "" ? zoomStatus.suggested_title ?? prev : prev));
    if (zoomStatus.matched_course_id) {
      setCourseId((prev) => (prev === "" ? zoomStatus.matched_course_id ?? prev : prev));
    }
  }, [zoomStatus, zoomAutoFillTitle, isActive]);

  // Switch to Zoom audio once a meeting is detected, unless the user picked a source themselves.
  useEffect(() => {
    if (!audioSourceTouched && !isActive && zoomStatus?.in_meeting && zoomCaptureSupported) {
      setAudioSource("zoom");
    }
  }, [zoomStatus, zoomCaptureSupported, audioSourceTouched, isActive]);

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportDemoFile(file.name, courseId || null);
      e.target.value = "";
    }
  };

  return (
    <div className="stack">
      {/* Zoom Meeting Detection Bar */}
      {zoomStatus?.in_meeting && !isActive && (
        <section
          className="card row"
          style={{
            justifyContent: "space-between",
            borderColor: "var(--accent)",
            background: "var(--accent-soft)",
            padding: "12px 16px",
          }}
        >
          <div className="row" style={{ gap: 10 }}>
            <Video size={16} style={{ color: "var(--accent-text)" }} />
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                {isJa ? "Zoom 会議を検出:" : "Zoom Meeting Detected:"}{" "}
                <span>{zoomStatus.suggested_title ?? zoomStatus.raw_window_title}</span>
              </div>
              {zoomStatus.matched_course_name && (
                <div className="muted">
                  {isJa ? `一致科目: ${zoomStatus.matched_course_name}` : `Matched course: ${zoomStatus.matched_course_name}`}
                </div>
              )}
            </div>
          </div>
          <div className="row">
            <button
              className="btn btn-sm"
              onClick={() => {
                if (zoomStatus.suggested_title) setTitle(zoomStatus.suggested_title);
                if (zoomStatus.matched_course_id) setCourseId(zoomStatus.matched_course_id);
              }}
            >
              {isJa ? "タイトルに反映" : "Use Title"}
            </button>
            <button
              className="btn btn-primary btn-sm"
              onClick={() =>
                onStartRecording(
                  zoomStatus.suggested_title ?? title,
                  zoomStatus.matched_course_id ?? (courseId || null),
                  zoomCaptureSupported ? "zoom" : audioSource
                )
              }
            >
              <Mic size={13} />
              {t.home.recordMeeting}
            </button>
          </div>
        </section>
      )}

      {/* Recording Control Card */}
      <section className="card recorder-card" aria-label={t.home.recorderTitle}>
        <div className="card-header">
          <h2 className="card-title">
            <Mic size={16} />
            {t.home.recorderTitle}
          </h2>
          <div className="row">
            <button
              className="btn btn-ghost btn-sm"
              onClick={onRefreshZoom}
              title={isJa ? "Zoom 会議ウィンドウを再確認" : "Check active Zoom window"}
            >
              <RefreshCw size={12} />
              {zoomStatus?.in_meeting
                ? isJa
                  ? "Zoom 会議中"
                  : "Zoom In Meeting"
                : zoomStatus?.zoom_running
                  ? isJa
                    ? "Zoom 待機中"
                    : "Zoom Idle"
                  : isJa
                    ? "Zoom 確認"
                    : "Check Zoom"}
            </button>
            <span className={`status-pill ${isRecording ? "recording" : isPaused ? "warning" : ""}`}>
              {isRecording && <span className="pulse-dot" />}
              {isRecording ? t.status.recording : isPaused ? t.status.paused : t.status.idle}
            </span>
          </div>
        </div>

        <div className="grid-2" style={{ alignItems: "end" }}>
          <div className="stack" style={{ gap: 8 }}>
            <input
              className="input"
              value={title}
              disabled={isActive}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t.home.sessionPlaceholder}
              aria-label={t.home.sessionPlaceholder}
            />
            <div className="row">
              <select
                className="select"
                style={{ maxWidth: 240 }}
                value={courseId}
                disabled={isActive}
                onChange={(e) => setCourseId(e.target.value)}
                aria-label="Course"
              >
                <option value="">{t.library.allCourses}</option>
                {courses.map((c) => (
                  <option key={c.course_id} value={c.course_id}>
                    {c.code ? `${c.code} · ${c.name}` : c.name}
                  </option>
                ))}
              </select>
              <select
                className="select"
                style={{ maxWidth: 240 }}
                value={audioSource}
                disabled={isActive}
                onChange={(e) => {
                  setAudioSourceTouched(true);
                  setAudioSource(e.target.value as RecordingAudioSource);
                }}
                aria-label={t.home.audioSource}
                title={audioSource === "zoom" ? t.home.sourceZoomHint : t.home.audioSource}
              >
                <option value="mic">{t.home.sourceMic}</option>
                <option value="zoom" disabled={!zoomCaptureSupported}>
                  {zoomCaptureSupported ? t.home.sourceZoom : t.home.sourceZoomUnsupported}
                </option>
              </select>

              {!isActive ? (
                <>
                  <button
                    className="btn btn-primary"
                    onClick={() => onStartRecording(title, courseId || null, audioSource)}
                  >
                    <Mic size={14} />
                    {t.home.startRec}
                  </button>
                  {isTauriRuntime() ? (
                    <button className="btn" onClick={() => onImportNativeFile(courseId || null)}>
                      <Upload size={14} />
                      {t.home.importFile}
                    </button>
                  ) : (
                    <label className="btn" style={{ cursor: "pointer" }}>
                      <Upload size={14} />
                      {t.home.importFile}
                      <input
                        type="file"
                        accept=".wav,.flac,.mp3,.m4a"
                        onChange={handleFileInput}
                        style={{ display: "none" }}
                      />
                    </label>
                  )}
                </>
              ) : (
                <>
                  {isRecording ? (
                    <button className="btn" onClick={onPauseRecording}>
                      <Pause size={14} />
                      {t.home.pauseRec}
                    </button>
                  ) : (
                    <button className="btn btn-primary" onClick={onResumeRecording}>
                      <Play size={14} />
                      {t.home.resumeRec}
                    </button>
                  )}
                  <button className="btn btn-danger" onClick={onStopRecording}>
                    <Square size={14} />
                    {t.home.stopRec}
                  </button>
                </>
              )}
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              background: "var(--bg-subtle)",
              borderRadius: 10,
              padding: "12px 16px",
            }}
          >
            <div>
              <div className="muted">{isJa ? "録音時間" : "Elapsed"}</div>
              <div className="mono" style={{ fontSize: 24, fontWeight: 700 }}>
                {formatMsShort(elapsedMs)}
              </div>
            </div>
            <div className="meter-bars" aria-hidden="true">
              {meterLevels.map((lvl, idx) => (
                <span
                  key={idx}
                  className={`meter-bar ${isRecording ? "active" : ""}`}
                  style={{ height: `${Math.max(4, Math.round(Math.min(1, lvl) * 28))}px` }}
                />
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="row" style={{ gap: 10 }}>
          <Search size={16} style={{ color: "var(--text-muted)" }} />
          <input
            className="input"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t.home.quickSearchPlaceholder}
            aria-label={t.home.quickSearchPlaceholder}
          />
        </div>

        {searchQuery.trim() !== "" && (
          <div className="stack" style={{ marginTop: 14, gap: 8 }}>
            {searchHits.length === 0 ? (
              <div className="muted">{t.home.noHits}</div>
            ) : (
              searchHits.map((hit) => (
                <button
                  key={hit.segment_id}
                  className="segment-row"
                  style={{
                    width: "100%",
                    textAlign: "left",
                    background: "var(--bg-app)",
                    cursor: "pointer",
                  }}
                  onClick={() => onOpenSession(hit.session_id, hit.start_ms)}
                >
                  <span className="ts-chip mono">{formatMsShort(hit.start_ms)}</span>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{hit.title}</div>
                    <div className="muted" style={{ color: "var(--text-secondary)" }}>
                      {hit.excerpt}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        )}
      </section>

      <div className="grid-split">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">
              <FileAudio size={16} />
              {t.home.recentSessions}
            </h2>
            <span className="muted">{sessions.length} sessions</span>
          </div>
          {sessions.length === 0 ? (
            <div className="empty-state">
              {isJa
                ? "まだセッションがありません。上の「手動録音を開始」または「音声ファイル取り込み」から始められます。"
                : "No sessions yet. Start a recording or import an audio file above."}
            </div>
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              {sessions.slice(0, 6).map((session) => {
                const course = courses.find((c) => c.course_id === session.course_id);
                return (
                  <div
                    key={session.session_id}
                    onClick={() => onOpenSession(session.session_id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => e.key === "Enter" && onOpenSession(session.session_id)}
                    style={{
                      padding: "12px 14px",
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background: "var(--bg-app)",
                      cursor: "pointer",
                    }}
                  >
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <strong style={{ fontSize: 14 }}>{session.title}</strong>
                      <span className="mono muted">
                        <Clock size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                        {formatMsShort(session.duration_ms)}
                      </span>
                    </div>
                    <div className="row" style={{ marginTop: 6 }}>
                      {course && <span className="tag accent">{course.name}</span>}
                      <span className="tag">{session.source.toUpperCase()}</span>
                      <span className="muted mono" style={{ marginLeft: "auto" }}>
                        {session.started_at.slice(0, 10)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">{t.home.pendingJobs}</h2>
            <span className="tag">{activeJobs.length} active</span>
          </div>
          {jobs.length === 0 ? (
            <div className="empty-state">{t.jobs.empty}</div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {jobs.slice(0, 5).map((job) => (
                <div
                  key={job.job_id}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: "1px solid var(--border)",
                    background: "var(--bg-app)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span style={{ fontWeight: 600, textTransform: "uppercase", fontSize: 12 }}>
                      {job.kind}
                    </span>
                    <span className={`tag ${job.status === "succeeded" ? "accent" : ""}`}>
                      {job.status} · {job.execution_target ?? "local"}
                    </span>
                  </div>
                  <div className="muted mono" style={{ marginTop: 4 }}>
                    session {job.session_id.slice(0, 8)} · attempts {job.attempts}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
