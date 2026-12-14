import React, { useEffect, useMemo, useState } from "react";
import {
  Course,
  Job,
  RecordingState,
  SearchHit,
  SessionMetadata,
  formatMsShort,
} from "@lectra/schema";
import { Button, TextField } from "@serendie/ui";
import { RecordingAudioSource, ZoomWindowStatus, isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";
import {
  DangerButton,
  SerendieSelect,
  StatusBadge,
  SymIcon,
} from "../components/SerendieControls";
import { LiveWaveform } from "../components/LiveWaveform";

interface HomePageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  jobs: Job[];
  recordingState: RecordingState;
  waitingForZoom: boolean;
  elapsedMs: number;
  meterLevels: number[];
  livePanel?: React.ReactNode;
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
  waitingForZoom,
  elapsedMs,
  meterLevels,
  livePanel,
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

  const courseOptions = useMemo(
    () => [
      { value: "", label: t.library.allCourses },
      ...courses.map((c) => ({
        value: c.course_id,
        label: c.code ? `${c.code} · ${c.name}` : c.name,
      })),
    ],
    [courses, t.library.allCourses]
  );

  const sourceOptions = useMemo(
    () => [
      { value: "mic", label: t.home.sourceMic },
      {
        value: "zoom",
        label: zoomCaptureSupported ? t.home.sourceZoom : t.home.sourceZoomUnsupported,
        disabled: !zoomCaptureSupported,
      },
    ],
    [zoomCaptureSupported, t.home.sourceMic, t.home.sourceZoom, t.home.sourceZoomUnsupported]
  );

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
        <section className="card-accent row-between">
          <div className="row-md">
            <SymIcon name="video" size="md" className="sd-icon-primary" />
            <div>
              <div className="section-label">
                {isJa ? "Zoom 会議を検出:" : "Zoom Meeting Detected:"}{" "}
                <span>{zoomStatus.suggested_title ?? zoomStatus.raw_window_title}</span>
              </div>
              {zoomStatus.matched_course_name && (
                <div className="muted">
                  {isJa
                    ? `科目：${zoomStatus.matched_course_name}`
                    : `Course: ${zoomStatus.matched_course_name}`}
                </div>
              )}
            </div>
          </div>
          <div className="row">
            <Button
              styleType="outlined"
              size="small"
              onClick={() => {
                if (zoomStatus.suggested_title) setTitle(zoomStatus.suggested_title);
                if (zoomStatus.matched_course_id) setCourseId(zoomStatus.matched_course_id);
              }}
            >
              {isJa ? "タイトルに反映" : "Use Title"}
            </Button>
            <Button
              styleType="filled"
              size="medium"
              leftIcon={<SymIcon name="mic" size="sm" />}
              onClick={() =>
                onStartRecording(
                  zoomStatus.suggested_title ?? title,
                  zoomStatus.matched_course_id ?? (courseId || null),
                  zoomCaptureSupported ? "zoom" : audioSource
                )
              }
            >
              {t.home.recordMeeting}
            </Button>
          </div>
        </section>
      )}

      {/* Recording Control Card */}
      <section
        className={`card recorder-card${isRecording ? " is-recording" : ""}`}
        aria-label={t.home.recorderTitle}
      >
        <div className="card-header">
          <h2 className="card-title">
            <SymIcon name="mic" size="sm" className="sd-icon-primary" />
            {t.home.recorderTitle}
          </h2>
          <div className="row">
            <Button
              styleType="ghost"
              size="small"
              leftIcon={<SymIcon name="refresh" size="xs" />}
              onClick={onRefreshZoom}
              title={isJa ? "Zoom 会議ウィンドウを再確認" : "Check active Zoom window"}
            >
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
            </Button>
            <StatusBadge
              tone={isRecording ? "negative" : isPaused ? "notice" : "neutral"}
              pulse={isRecording}
            >
              {waitingForZoom ? t.zoomAuto.reconnecting : isRecording ? t.status.recording : isPaused ? t.status.paused : t.status.idle}
            </StatusBadge>
          </div>
        </div>

        <div className={isActive ? "recorder-active-grid" : "recorder-idle-grid"}>
          <div className="stack-sm">
            <TextField
              fullWidth
              value={title}
              disabled={isActive}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t.home.sessionPlaceholder}
              aria-label={t.home.sessionPlaceholder}
            />
            <div className="grid-2">
              <SerendieSelect
                items={courseOptions}
                value={courseId}
                disabled={isActive}
                onChange={setCourseId}
                ariaLabel="Course"
              />
              <SerendieSelect
                items={sourceOptions}
                value={audioSource}
                disabled={isActive}
                onChange={(val) => {
                  setAudioSourceTouched(true);
                  setAudioSource(val as RecordingAudioSource);
                }}
                ariaLabel={t.home.audioSource}
              />
            </div>
            <div className="row recorder-actions">
              {!isActive ? (
                <>
                  <Button
                    styleType="filled"
                    size="medium"
                    leftIcon={<SymIcon name="mic" size="sm" />}
                    onClick={() => onStartRecording(title, courseId || null, audioSource)}
                  >
                    {t.home.startRec}
                  </Button>
                  {isTauriRuntime() ? (
                    <Button
                      styleType="outlined"
                      size="medium"
                      leftIcon={<SymIcon name="file-upload" size="sm" />}
                      onClick={() => onImportNativeFile(courseId || null)}
                    >
                      {t.home.importFile}
                    </Button>
                  ) : (
                    <label className="sd-file-label sd-file-label-md">
                      <SymIcon name="file-upload" size="sm" />
                      <span>{t.home.importFile}</span>
                      <input
                        type="file"
                        accept=".wav,.flac,.mp3,.m4a"
                        onChange={handleFileInput}
                        className="sd-sr-input"
                      />
                    </label>
                  )}
                </>
              ) : (
                <>
                  {isRecording ? (
                    <Button
                      styleType="outlined"
                      size="medium"
                      leftIcon={<SymIcon name="pause" size="sm" />}
                      onClick={onPauseRecording}
                    >
                      {t.home.pauseRec}
                    </Button>
                  ) : !waitingForZoom && (
                    <Button
                      styleType="filled"
                      size="medium"
                      leftIcon={<SymIcon name="play" size="sm" />}
                      onClick={onResumeRecording}
                    >
                      {t.home.resumeRec}
                    </Button>
                  )}
                  <DangerButton
                    size="medium"
                    leftIcon={<SymIcon name="stop" size="sm" />}
                    onClick={onStopRecording}
                  >
                    {waitingForZoom ? t.home.saveNow : t.home.stopRec}
                  </DangerButton>
                </>
              )}
            </div>
          </div>

          {isActive && (
            <div className="recorder-meter-box panel-transition">
              <div className="stack-xs recorder-elapsed-col">
                <div className="muted">{isJa ? "録音時間" : "Elapsed"}</div>
                <div className="metric-display mono tabular-nums">{formatMsShort(elapsedMs)}</div>
              </div>
              <LiveWaveform levels={meterLevels} active={isRecording} paused={isPaused} />
            </div>
          )}
        </div>
      </section>

      {livePanel}

      {/* Quick Search */}
      <section className="card stack-sm">
        <TextField
          fullWidth
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t.home.quickSearchPlaceholder}
          aria-label={t.home.quickSearchPlaceholder}
          leftContent={<SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />}
        />

        {searchQuery.trim() !== "" && (
          <div className="stack-sm">
            {searchHits.length === 0 ? (
              <div className="muted">{t.home.noHits}</div>
            ) : (
              searchHits.map((hit) => (
                <button
                  key={hit.segment_id}
                  type="button"
                  className="segment-row segment-hit-btn"
                  onClick={() => onOpenSession(hit.session_id, hit.start_ms)}
                >
                  <span className="ts-chip mono tabular-nums">{formatMsShort(hit.start_ms)}</span>
                  <div className="stack-xs">
                    <div className="section-label">{hit.title}</div>
                    <div className="muted">{hit.excerpt}</div>
                  </div>
                </button>
              ))
            )}
          </div>
        )}
      </section>

      {/* Recent Sessions & Pending Jobs */}
      <div className="grid-split">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">
              <SymIcon name="music" size="sm" className="sd-icon-primary" />
              {t.home.recentSessions}
            </h2>
            {sessions.length > 0 && (
              <StatusBadge size="small" tabular>
                {sessions.length}
              </StatusBadge>
            )}
          </div>
          {sessions.length === 0 ? (
            <div className="empty-state">
              {isJa ? "まだセッションがありません。" : "No sessions yet."}
            </div>
          ) : (
            <div className="stack-sm">
              {sessions.slice(0, 6).map((session) => {
                const course = courses.find((c) => c.course_id === session.course_id);
                return (
                  <button
                    key={session.session_id}
                    type="button"
                    className="card-interactive stack-xs"
                    onClick={() => onOpenSession(session.session_id)}
                  >
                    <div className="row-between">
                      <span className="section-label">{session.title}</span>
                      <span className="row muted mono tabular-nums">
                        <SymIcon name="clock" size="xs" />
                        {formatMsShort(session.duration_ms)}
                      </span>
                    </div>
                    <div className="row">
                      {course && (
                        <StatusBadge tone="primary" size="small">
                          {course.name}
                        </StatusBadge>
                      )}
                      <StatusBadge tone="neutral" size="small">
                        {t.common.sources[session.source] ?? session.source}
                      </StatusBadge>
                      <span className="muted mono tabular-nums ml-auto">
                        {session.started_at.slice(0, 10)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">
              <SymIcon name="activity" size="sm" className="sd-icon-primary" />
              {t.home.pendingJobs}
            </h2>
            {activeJobs.length > 0 && (
              <StatusBadge tone="notice" size="small" tabular>
                {t.jobs.statuses.running} {activeJobs.length}
              </StatusBadge>
            )}
          </div>
          {jobs.length === 0 ? (
            <div className="empty-state">{t.jobs.empty}</div>
          ) : (
            <div className="stack-sm">
              {jobs.slice(0, 5).map((job) => (
                <div key={job.job_id} className="card-subtle stack-xs">
                  <div className="row-between">
                    <span className="section-label">{t.jobs.kinds[job.kind] ?? job.kind}</span>
                    <StatusBadge
                      tone={
                        job.status === "succeeded"
                          ? "positive"
                          : job.status === "failed"
                            ? "negative"
                            : "notice"
                      }
                      size="small"
                    >
                      {t.jobs.statuses[job.status] ?? job.status}
                    </StatusBadge>
                  </div>
                  <div className="muted">
                    {sessions.find((s) => s.session_id === job.session_id)?.title ?? ""}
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
