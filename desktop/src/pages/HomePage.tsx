import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Course,
  Job,
  RecordingState,
  SearchHit,
  SessionMetadata,
  formatMsShort,
} from "@lectra/schema";
import {
  Button,
  IconButton,
  ProgressIndicator,
  ProgressIndicatorIndeterminate,
  TextField,
} from "@serendie/ui";
import { RecordingAudioSource, TimetableMatch, ZoomWindowStatus, isTauriRuntime, onFileDrop } from "../api/client";
import { AppUpdaterController } from "../hooks/useAppUpdater";
import { Locale, getMessages } from "../i18n";
import { HighlightText } from "../components/HighlightText";
import {
  DangerButton,
  EmptyState,
  SerendieSelect,
  StatusBadge,
  SymIcon,
} from "../components/SerendieControls";
import { RecordingElapsedClock, RecordingLiveWaveform } from "../components/RecordingMonitor";

/** How long "up to date" stays visible before the banner slides away. */
const UPDATE_RESULT_HOLD_MS = 3000;
/** Must match the update-banner-exit animation duration (--lectra-motion-slow). */
const UPDATE_BANNER_EXIT_MS = 300;

interface HomePageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  jobs: Job[];
  recordingState: RecordingState;
  recordingSessionId: string | null;
  waitingForZoom: boolean;
  elapsedBaseMs: number;
  recordingStartedAtMs: number | null;
  livePanel?: React.ReactNode;
  searchQuery: string;
  searchHits: SearchHit[];
  zoomStatus: ZoomWindowStatus | null;
  zoomAutoFillTitle: boolean;
  timetableMatch: TimetableMatch | null;
  onRefreshZoom: () => void;
  onSearchChange: (q: string) => void;
  onStartRecording: (title: string, courseId: string | null, audioSource: RecordingAudioSource) => void;
  onPauseRecording: () => void;
  onResumeRecording: () => void;
  onStopRecording: () => void;
  /** Imports `path`, or opens the file picker without one. Resolves to false when it failed. */
  onImportNativeFile: (courseId: string | null, path?: string) => Promise<boolean>;
  onImportDemoFile: (fileName: string, courseId: string | null) => void;
  onOpenSession: (sessionId: string, seekMs?: number) => void;
  onOpenTimetableUrl: (url: string) => void;
  onOpenLibrary: () => void;
  onOpenJobs: () => void;
  updater: AppUpdaterController;
  onOpenUpdateSettings: () => void;
}

export const HomePage: React.FC<HomePageProps> = ({
  locale,
  courses,
  sessions,
  jobs,
  recordingState,
  recordingSessionId,
  waitingForZoom,
  elapsedBaseMs,
  recordingStartedAtMs,
  livePanel,
  searchQuery,
  searchHits,
  zoomStatus,
  zoomAutoFillTitle,
  timetableMatch,
  onRefreshZoom,
  onSearchChange,
  onStartRecording,
  onPauseRecording,
  onResumeRecording,
  onStopRecording,
  onImportNativeFile,
  onImportDemoFile,
  onOpenSession,
  onOpenTimetableUrl,
  onOpenLibrary,
  onOpenJobs,
  updater,
  onOpenUpdateSettings,
}) => {
  const t = getMessages(locale);
  const isJa = locale === "ja";
  const [title, setTitle] = useState("");
  const [courseId, setCourseId] = useState<string>("");
  const zoomCaptureSupported = zoomStatus?.audio_capture_supported ?? false;
  const [audioSource, setAudioSource] = useState<RecordingAudioSource>(
    zoomCaptureSupported ? "zoom" : "mic"
  );
  const [audioSourceTouched, setAudioSourceTouched] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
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
      {
        value: "zoom",
        label: zoomCaptureSupported ? t.home.sourceZoom : t.home.sourceZoomUnsupported,
        disabled: !zoomCaptureSupported,
      },
      { value: "mic", label: t.home.sourceMic },
    ],
    [zoomCaptureSupported, t.home.sourceMic, t.home.sourceZoom, t.home.sourceZoomUnsupported]
  );

  // Auto-fill title & matched course when Zoom meeting window or timetable class is detected
  useEffect(() => {
    if (isActive) return;
    if (timetableMatch) {
      setTitle((prev) => (prev.trim() === "" ? timetableMatch.suggested_title : prev));
      const matchedCourse = courses.find((c) => c.name === timetableMatch.course_title);
      if (matchedCourse) {
        setCourseId((prev) => (prev === "" ? matchedCourse.course_id : prev));
      }
      return;
    }
    if (!zoomAutoFillTitle || !zoomStatus?.in_meeting || !zoomStatus.suggested_title) {
      return;
    }
    setTitle((prev) => (prev.trim() === "" ? zoomStatus.suggested_title ?? prev : prev));
    if (zoomStatus.matched_course_id) {
      setCourseId((prev) => (prev === "" ? zoomStatus.matched_course_id ?? prev : prev));
    }
  }, [zoomStatus, zoomAutoFillTitle, timetableMatch, courses, isActive]);

  // Default to Zoom audio whenever the OS supports Zoom process capture, unless the user changed it.
  useEffect(() => {
    if (!audioSourceTouched && !isActive && zoomCaptureSupported) {
      setAudioSource("zoom");
    }
  }, [zoomCaptureSupported, audioSourceTouched, isActive]);

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportDemoFile(file.name, courseId || null);
      e.target.value = "";
    }
  };

  // The desktop app receives OS file drops through Tauri; `handleDrop` only serves the browser demo.
  const nativeDropRef = useRef<(paths: string[]) => void>(() => {});
  nativeDropRef.current = async (paths) => {
    if (isActive) return;
    // Stop at the first failure so the next import does not clear its error message.
    for (const path of paths) {
      if (!(await onImportNativeFile(courseId || null, path))) return;
    }
  };
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onFileDrop({
      onHover: setIsDragOver,
      onDrop: (paths) => nativeDropRef.current(paths),
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (isActive) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onImportDemoFile(file.name, courseId || null);
    }
  };

  // Update-check banner: slides in while checking; on "no update" it shows the result
  // briefly, then slides back up and unmounts.
  const [checkBanner, setCheckBanner] = useState<"hidden" | "checking" | "up_to_date" | "leaving">(
    "hidden"
  );
  useEffect(() => {
    if (updater.checking) setCheckBanner("checking");
  }, [updater.checking]);
  // Only react to checks that finish while Home is mounted, not to a stale earlier result.
  const seenOutcomeSeqRef = useRef(updater.lastOutcome?.seq ?? 0);
  useEffect(() => {
    const outcome = updater.lastOutcome;
    if (!outcome || outcome.seq === seenOutcomeSeqRef.current) return;
    seenOutcomeSeqRef.current = outcome.seq;
    if (outcome.kind === "available") {
      setCheckBanner("hidden");
      return;
    }
    setCheckBanner(outcome.kind === "up_to_date" ? "up_to_date" : "leaving");
  }, [updater.lastOutcome]);
  useEffect(() => {
    if (checkBanner === "up_to_date") {
      const timer = window.setTimeout(() => setCheckBanner("leaving"), UPDATE_RESULT_HOLD_MS);
      return () => window.clearTimeout(timer);
    }
    if (checkBanner === "leaving") {
      const timer = window.setTimeout(() => setCheckBanner("hidden"), UPDATE_BANNER_EXIT_MS);
      return () => window.clearTimeout(timer);
    }
  }, [checkBanner]);

  const showUpdateNotice =
    updater.state.kind === "available" &&
    updater.prefs.dismissedVersion !== updater.state.version;
  const updateDownloadPct =
    updater.state.kind === "downloading" && updater.state.total && updater.state.total > 0
      ? Math.min(100, Math.round((updater.state.downloaded / updater.state.total) * 100))
      : undefined;

  return (
    <div className="stack">
      {/* App Update Check In Progress */}
      {checkBanner !== "hidden" && (
        <div className={`update-banner-slot${checkBanner === "leaving" ? " is-leaving" : ""}`}>
          <div>
            <section className="card-accent row-md" role="status" aria-live="polite">
              <span className="update-banner-icon">
                {checkBanner === "checking" ? (
                  <ProgressIndicatorIndeterminate type="circular" size="small" />
                ) : (
                  <SymIcon name="check-circle" size="sm" className="sd-icon-primary" />
                )}
              </span>
              <span className="section-label">
                {checkBanner === "checking" ? t.updater.homeChecking : t.updater.upToDate}
              </span>
            </section>
          </div>
        </div>
      )}

      {/* Available App Update Notice */}
      {checkBanner === "hidden" && showUpdateNotice && updater.state.kind === "available" && (
        <div className="update-banner-slot">
          <div>
            <section className="card-accent row-between" role="status">
              <div className="row-md">
                <SymIcon name="download" size="md" className="sd-icon-primary" />
                <div className="row">
                  <StatusBadge tone="primary" size="small" tabular>
                    v{updater.state.version}
                  </StatusBadge>
                  <span className="section-label">
                    {t.updater.availableTitle.replace("{version}", updater.state.version)}
                  </span>
                </div>
              </div>
              <div className="row">
                <Button
                  styleType="filled"
                  size="small"
                  leftIcon={<SymIcon name="download" size="xs" />}
                  onClick={onOpenUpdateSettings}
                >
                  {t.updater.homeViewUpdate}
                </Button>
                <IconButton
                  icon={<SymIcon name="close" size="xs" />}
                  shape="rectangle"
                  styleType="ghost"
                  size="small"
                  aria-label={t.updater.homeDismiss}
                  onClick={updater.dismissHomeNotice}
                />
              </div>
            </section>
          </div>
        </div>
      )}

      {(updater.state.kind === "downloading" || updater.state.kind === "restarting") && (
        <section className="card-subtle stack-xs panel-transition" role="status">
          <div className="row-between">
            <span className="muted">
              {updater.state.kind === "downloading"
                ? t.updater.downloading.replace("{version}", updater.state.version)
                : t.updater.restarting}
            </span>
            {updateDownloadPct !== undefined && (
              <span className="muted mono tabular-nums">{updateDownloadPct}%</span>
            )}
          </div>
          {updater.state.kind === "downloading" && (
            <ProgressIndicator
              type="linear"
              size="small"
              value={updateDownloadPct}
              max={100}
              className="sd-progress-full"
            />
          )}
        </section>
      )}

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

      {/* Timetable Current Lecture Bar (shown when not already covered by the Zoom meeting bar) */}
      {!zoomStatus?.in_meeting && timetableMatch && !isActive && (
        <section className="card-accent row-between">
          <div className="row-md">
            <SymIcon name="clock" size="md" className="sd-icon-primary" />
            <div>
              <div className="section-label">
                {t.timetable.homeDetected}{" "}
                <span>{timetableMatch.suggested_title}</span>
              </div>
              <div className="muted mono tabular-nums">
                {timetableMatch.start_time}–{timetableMatch.end_time}
                {timetableMatch.room ? ` · ${timetableMatch.room}` : ""}
              </div>
            </div>
          </div>
          <div className="row">
            {timetableMatch.online_url && (
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="external-link" size="xs" />}
                onClick={() => onOpenTimetableUrl(timetableMatch.online_url!)}
              >
                {t.timetable.joinClassBtn}
              </Button>
            )}
            <Button
              styleType="outlined"
              size="small"
              onClick={() => {
                setTitle(timetableMatch.suggested_title);
                const matchedCourse = courses.find((c) => c.name === timetableMatch.course_title);
                if (matchedCourse) setCourseId(matchedCourse.course_id);
              }}
            >
              {t.timetable.useTitle}
            </Button>
            <Button
              styleType="filled"
              size="medium"
              leftIcon={<SymIcon name="mic" size="sm" />}
              onClick={() => {
                const matchedCourse = courses.find((c) => c.name === timetableMatch.course_title);
                onStartRecording(
                  timetableMatch.suggested_title,
                  matchedCourse?.course_id ?? (courseId || null),
                  audioSource
                );
              }}
            >
              {t.timetable.recordClass}
            </Button>
          </div>
        </section>
      )}

      {/* Recording Control Card (with audio file drag-and-drop highlight) */}
      <section
        className={`card recorder-card${isRecording ? " is-recording" : ""}${isDragOver && !isActive ? " is-drag-over" : ""}`}
        aria-label={t.home.recorderTitle}
        onDragOver={(e) => {
          if (isActive) return;
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setIsDragOver(false);
        }}
        onDrop={handleDrop}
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
              {waitingForZoom
                ? t.zoomAuto.reconnecting
                : isRecording
                  ? t.status.recording
                  : isPaused
                    ? t.status.paused
                    : t.status.idle}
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
                size="medium"
                label={t.home.courseLabel}
                items={courseOptions}
                value={courseId}
                disabled={isActive}
                onChange={setCourseId}
                ariaLabel={t.home.courseLabel}
              />
              <SerendieSelect
                size="medium"
                label={t.home.audioSourceLabel}
                items={sourceOptions}
                value={audioSource}
                disabled={isActive}
                onChange={(val) => {
                  setAudioSourceTouched(true);
                  setAudioSource(val as RecordingAudioSource);
                }}
                ariaLabel={t.home.audioSourceLabel}
              />
            </div>
            <div className={isActive ? "row recorder-actions recorder-actions-active" : "row recorder-actions recorder-actions-idle"}>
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
                        accept=".wav,.flac,.mp3,.ogg,.m4a,.aac,.mp4,.mov"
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
                  ) : (
                    !waitingForZoom && (
                      <Button
                        styleType="filled"
                        size="medium"
                        leftIcon={<SymIcon name="play" size="sm" />}
                        onClick={onResumeRecording}
                      >
                        {t.home.resumeRec}
                      </Button>
                    )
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
            {isDragOver && !isActive && (
              <div className="drop-overlay-hint muted">
                <SymIcon name="file-upload" size="xs" className="sd-icon-primary" />
                <span>{t.home.dropHint}</span>
              </div>
            )}
          </div>

          {isActive && (
            <div className="recorder-meter-box panel-transition">
              <div className="stack-xs recorder-elapsed-col">
                <div className="muted">{isJa ? "録音時間" : "Elapsed"}</div>
                <RecordingElapsedClock
                  recordingState={recordingState}
                  elapsedBaseMs={elapsedBaseMs}
                  startedAtMs={recordingStartedAtMs}
                  className="metric-display mono tabular-nums"
                />
              </div>
              <RecordingLiveWaveform recordingState={recordingState} />
            </div>
          )}
        </div>
      </section>

      {livePanel}

      {/* Quick Search */}
      <section className="card stack-sm">
        <div className="row">
          <div className="sd-field-flex">
            <TextField
              fullWidth
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t.home.quickSearchPlaceholder}
              aria-label={t.home.quickSearchPlaceholder}
              leftContent={<SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />}
            />
          </div>
          {searchQuery.trim() !== "" && (
            <>
              <StatusBadge tone="notice" size="small" tabular>
                {t.home.searchHitsCount.replace("{count}", String(searchHits.length))}
              </StatusBadge>
              <IconButton
                shape="rectangle"
                styleType="ghost"
                size="small"
                icon={<SymIcon name="close" size="xs" />}
                onClick={() => onSearchChange("")}
                aria-label={t.common.clear}
              />
            </>
          )}
        </div>

        {searchQuery.trim() !== "" && (
          <div className="stack-xs">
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
                  <span className="ts-chip ts-chip-compact mono tabular-nums">
                    {formatMsShort(hit.start_ms)}
                  </span>
                  <div className="stack-xs">
                    <div className="section-label">
                      <HighlightText text={hit.title} query={searchQuery} />
                    </div>
                    <div className="muted">
                      <HighlightText text={hit.excerpt} query={searchQuery} />
                    </div>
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
              <SymIcon name="audio-lines" size="sm" className="sd-icon-primary" />
              {t.home.recentSessions}
            </h2>
            <div className="row">
              {sessions.length > 0 && (
                <StatusBadge size="small" tabular>
                  {sessions.length}
                </StatusBadge>
              )}
              {sessions.length > 0 && (
                <Button
                  styleType="ghost"
                  size="small"
                  rightIcon={<SymIcon name="arrow-right" size="xs" />}
                  onClick={onOpenLibrary}
                >
                  {t.home.viewAll}
                </Button>
              )}
            </div>
          </div>
          {sessions.length === 0 ? (
            <EmptyState
              icon="mic"
              title={t.home.emptySessionsTitle}
              description={t.home.emptySessionsDesc}
            />
          ) : (
            <div className="stack-xs">
              {sessions.slice(0, 6).map((session) => {
                const course = courses.find((c) => c.course_id === session.course_id);
                const isRecordingSession =
                  recordingSessionId === session.session_id && isActive;
                return (
                  <button
                    key={session.session_id}
                    type="button"
                    className={`card-interactive stack-xs${isRecordingSession ? " is-recording-disabled" : ""}`}
                    disabled={isRecordingSession}
                    onClick={() => {
                      if (!isRecordingSession) onOpenSession(session.session_id);
                    }}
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
                      {isRecordingSession ? (
                        <StatusBadge
                          tone={isRecording ? "negative" : "notice"}
                          size="small"
                          pulse={isRecording}
                        >
                          {isRecording ? t.status.recording : t.status.paused}
                        </StatusBadge>
                      ) : activeJobs.some(
                          (j) => j.session_id === session.session_id && j.kind === "asr"
                        ) ? (
                        <StatusBadge tone="notice" size="small" pulse>
                          {t.library.transcribingBadge}
                        </StatusBadge>
                      ) : (
                        session.current_revision_id && (
                          <StatusBadge tone="positive" size="small">
                            {t.library.transcribedBadge}
                          </StatusBadge>
                        )
                      )}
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
            <div className="row">
              {activeJobs.length > 0 && (
                <StatusBadge tone="notice" size="small" tabular>
                  {t.jobs.statuses.running} {activeJobs.length}
                </StatusBadge>
              )}
              {jobs.length > 0 && (
                <Button
                  styleType="ghost"
                  size="small"
                  rightIcon={<SymIcon name="arrow-right" size="xs" />}
                  onClick={onOpenJobs}
                >
                  {t.home.viewAll}
                </Button>
              )}
            </div>
          </div>
          {jobs.length === 0 ? (
            <EmptyState icon="activity" title={t.jobs.empty} />
          ) : (
            <div className="stack-xs">
              {jobs.slice(0, 5).map((job) => {
                const targetSession = sessions.find((s) => s.session_id === job.session_id);
                const status = job.status === "succeeded" && job.error ? "failed" : job.status;
                const isActive = status === "queued" || status === "running";
                const pct = Math.min(100, Math.max(0, Math.round((job.progress ?? 0) * 100)));
                return (
                  <button
                    key={job.job_id}
                    type="button"
                    className="card-interactive stack-xs"
                    disabled={!targetSession}
                    onClick={() => {
                      if (targetSession) onOpenSession(targetSession.session_id);
                    }}
                  >
                    <div className="row-between">
                      <span className="section-label">{t.jobs.kinds[job.kind] ?? job.kind}</span>
                      <div className="row">
                        {isActive && <span className="muted mono tabular-nums">{pct}%</span>}
                        <StatusBadge
                          tone={
                            status === "succeeded"
                              ? "positive"
                              : status === "failed"
                                ? "negative"
                                : "notice"
                          }
                          size="small"
                        >
                          {t.jobs.statuses[status] ?? status}
                        </StatusBadge>
                      </div>
                    </div>
                    {isActive &&
                      (pct > 0 ? (
                        <ProgressIndicator
                          type="linear"
                          size="small"
                          value={pct}
                          max={100}
                          className="sd-progress-full"
                        />
                      ) : (
                        <ProgressIndicatorIndeterminate
                          type="linear"
                          size="small"
                          className="sd-progress-full"
                        />
                      ))}
                    <div className="muted">{targetSession?.title ?? ""}</div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
