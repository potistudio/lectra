import React, { useMemo, useState } from "react";
import { Course, RecordingState, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Button, Divider, IconButton, TextField } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { HighlightText } from "../components/HighlightText";
import {
  ConfirmDialog,
  EmptyState,
  SerendieSelect,
  StatusBadge,
  SymIcon,
} from "../components/SerendieControls";

type SortMode = "newest" | "oldest" | "longest" | "title";

interface LibraryPageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  recordingState: RecordingState;
  recordingSessionId: string | null;
  onOpenSession: (sessionId: string) => void;
  onExportSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onCreateCourse: (name: string, code: string | null) => void;
  onDeleteSession: (sessionId: string, mode: "soft" | "hard") => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  locale,
  courses,
  sessions,
  recordingState,
  recordingSessionId,
  onOpenSession,
  onExportSession,
  onRenameSession,
  onCreateCourse,
  onDeleteSession,
}) => {
  const t = getMessages(locale);
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }), [locale]);
  const time = useMemo(() => new Intl.DateTimeFormat(locale, {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }), [locale]);
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [query, setQuery] = useState("");
  const [showAddCourse, setShowAddCourse] = useState(false);
  const [newCourseName, setNewCourseName] = useState("");
  const [newCourseCode, setNewCourseCode] = useState("");
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<SessionMetadata | null>(null);

  const sortOptions = useMemo(
    () => [
      { value: "newest", label: t.library.sortNewest },
      { value: "oldest", label: t.library.sortOldest },
      { value: "longest", label: t.library.sortLongest },
      { value: "title", label: t.library.sortTitle },
    ],
    [t.library]
  );

  const hasActiveFilters =
    courseFilter !== "all" || query.trim().length > 0;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = sessions.filter((s) => {
      if (courseFilter !== "all" && s.course_id !== courseFilter) return false;
      return !q || s.title.toLowerCase().includes(q);
    });

    const sorted = [...matched];
    sorted.sort((a, b) => {
      switch (sortMode) {
        case "oldest":
          return a.started_at.localeCompare(b.started_at);
        case "longest":
          return b.duration_ms - a.duration_ms;
        case "title":
          return a.title.localeCompare(b.title, locale);
        case "newest":
        default:
          return b.started_at.localeCompare(a.started_at);
      }
    });
    return sorted;
  }, [sessions, courseFilter, query, sortMode, locale]);

  const handleAddCourse = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCourseName.trim()) return;
    onCreateCourse(newCourseName.trim(), newCourseCode.trim() || null);
    setNewCourseName("");
    setNewCourseCode("");
    setShowAddCourse(false);
  };

  const commitRename = (sessionId: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      onRenameSession(sessionId, trimmed);
    }
    setRenamingSessionId(null);
  };

  const resetFilters = () => {
    setCourseFilter("all");
    setQuery("");
  };

  return (
    <div className="stack">
      {/* Search, Sort & Quick Course Filter Bar */}
      <section className="card stack-sm">
        <div className="library-toolbar-row">
          <div className="sd-field-flex">
            <TextField
              fullWidth
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.library.searchPlaceholder}
              leftContent={<SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />}
            />
          </div>
          <SerendieSelect
            size="medium"
            className="sd-select-sm"
            items={sortOptions}
            value={sortMode}
            onChange={(val) => setSortMode(val as SortMode)}
            ariaLabel={t.library.sortNewest}
          />
          <Button
            type="button"
            styleType={showAddCourse ? "filled" : "outlined"}
            size="medium"
            leftIcon={<SymIcon name="folder-plus" size="sm" />}
            onClick={() => setShowAddCourse((prev) => !prev)}
          >
            {t.library.addCourseBtn}
          </Button>
        </div>

        {/* Course Quick Filter Chips + Result Count */}
        <div className="row-between">
          <div className="filter-chip-row" role="group" aria-label={t.library.allCourses}>
            <button
              type="button"
              className={`toggle-chip${courseFilter === "all" ? " active" : ""}`}
              onClick={() => setCourseFilter("all")}
              aria-pressed={courseFilter === "all"}
            >
              {t.library.allCourses}
            </button>
            {courses.map((c) => {
              const selected = courseFilter === c.course_id;
              return (
                <button
                  key={c.course_id}
                  type="button"
                  className={`toggle-chip${selected ? " active" : ""}`}
                  onClick={() => setCourseFilter(selected ? "all" : c.course_id)}
                  aria-pressed={selected}
                >
                  {c.code ? `${c.code} · ${c.name}` : c.name}
                </button>
              );
            })}
          </div>
          <div className="row">
            <span className="muted mono tabular-nums">
              {t.library.countSummary
                .replace("{shown}", String(filtered.length))
                .replace("{total}", String(sessions.length))}
            </span>
            {hasActiveFilters && (
              <Button styleType="ghost" size="small" onClick={resetFilters}>
                {t.library.resetFilters}
              </Button>
            )}
          </div>
        </div>

        {/* Collapsible Add Course Form */}
        {showAddCourse && (
          <>
            <Divider color="light" className="section-divider" />
            <form className="library-course-grid panel-transition" onSubmit={handleAddCourse}>
              <TextField
                fullWidth
                autoFocus
                value={newCourseName}
                onChange={(e) => setNewCourseName(e.target.value)}
                placeholder={t.library.courseNamePlaceholder}
                aria-label={t.library.courseNamePlaceholder}
              />
              <TextField
                fullWidth
                className="mono"
                value={newCourseCode}
                onChange={(e) => setNewCourseCode(e.target.value)}
                placeholder={t.library.courseCodePlaceholder}
                aria-label={t.library.courseCodePlaceholder}
              />
              <Button
                type="submit"
                styleType="filled"
                size="medium"
                disabled={!newCourseName.trim()}
                leftIcon={<SymIcon name="plus" size="sm" />}
              >
                {t.library.addCourseBtn}
              </Button>
            </form>
          </>
        )}
      </section>

      {/* Session List */}
      <div className="stack-xs">
        {filtered.map((session) => {
          const course = courses.find((c) => c.course_id === session.course_id);
          const isRecordingSession =
            recordingSessionId === session.session_id &&
            (recordingState === "recording" || recordingState === "paused");
          const isRenaming = !isRecordingSession && renamingSessionId === session.session_id;
          const start = new Date(session.started_at);
          const end = session.ended_at ? new Date(session.ended_at) : null;
          const sync = session.policy.server_sync_allowed;
          const storageLabel = sync ? t.library.syncedBadge : t.library.localBadge;
          return (
            <article
              key={session.session_id}
              className={`card stack-xs library-session-card${
                isRecordingSession
                  ? " library-card-recording"
                  : isRenaming
                    ? ""
                    : " library-card-clickable"
              }`}
              aria-disabled={isRecordingSession || undefined}
              onClick={() => {
                if (!isRenaming && !isRecordingSession) onOpenSession(session.session_id);
              }}
            >
              <div className="row-between">
                {isRenaming ? (
                  <form
                    className="row rename-inline-form panel-transition"
                    onClick={(e) => e.stopPropagation()}
                    onSubmit={(e) => {
                      e.preventDefault();
                      commitRename(session.session_id);
                    }}
                  >
                    <div className="sd-field-flex">
                      <TextField
                        fullWidth
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingSessionId(null);
                        }}
                        aria-label={t.library.renameSession}
                      />
                    </div>
                    <Button
                      type="submit"
                      styleType="filled"
                      size="small"
                      disabled={!renameDraft.trim()}
                    >
                      {t.library.saveRename}
                    </Button>
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      onClick={() => setRenamingSessionId(null)}
                    >
                      {t.library.cancelRename}
                    </Button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="library-title-btn"
                    disabled={isRecordingSession}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isRecordingSession) onOpenSession(session.session_id);
                    }}
                  >
                    <HighlightText text={session.title} query={query} />
                  </button>
                )}

                <div className="row" onClick={(e) => e.stopPropagation()}>
                  <span className="muted mono tabular-nums">
                    {date.format(start)} {time.format(start)}
                    {session.source !== "file" && end && (
                      <> – {date.format(start) !== date.format(end) && date.format(end) + " "}{time.format(end)}</>
                    )}
                  </span>
                  <span role="img" title={storageLabel} aria-label={storageLabel}>
                    <SymIcon name={sync ? "cloud" : "hard-drive"} size="sm" />
                  </span>
                  {session.policy.mcp_allowed && (
                    <StatusBadge tone="primary" size="small">
                      {t.library.mcpBadge}
                    </StatusBadge>
                  )}
                </div>
              </div>

              <div className="row">
                {isRecordingSession ? (
                  <StatusBadge
                    tone={recordingState === "recording" ? "negative" : "notice"}
                    size="small"
                    pulse={recordingState === "recording"}
                  >
                    {recordingState === "recording" ? t.status.recording : t.status.paused}
                  </StatusBadge>
                ) : (
                  <StatusBadge
                    tone={session.current_revision_id ? "positive" : "neutral"}
                    size="small"
                  >
                    {session.current_revision_id
                      ? t.library.transcribedBadge
                      : t.library.untranscribedBadge}
                  </StatusBadge>
                )}
                {course && (
                  <StatusBadge tone="primary" size="small">
                    {course.name}
                  </StatusBadge>
                )}
                <div className="row ml-auto library-actions" onClick={(e) => e.stopPropagation()}>
                  <span className="row muted tabular-nums" title={t.library.duration}>
                    <SymIcon name="timer" size="sm" />
                    {formatMsShort(session.duration_ms)}
                  </span>
                  <div className="library-action-buttons">
                    <IconButton
                      shape="rectangle"
                      styleType="ghost"
                      size="small"
                      className="sd-icon-btn-compact"
                      disabled={isRecordingSession}
                      icon={<SymIcon name="download" size="xs" />}
                      title={t.library.exportSession}
                      aria-label={t.library.exportSession}
                      onClick={() => onExportSession(session.session_id)}
                    />
                    <IconButton
                      shape="rectangle"
                      styleType="ghost"
                      size="small"
                      className="sd-icon-btn-compact"
                      disabled={isRecordingSession}
                      icon={<SymIcon name="edit" size="xs" />}
                      onClick={() => {
                        setRenamingSessionId(session.session_id);
                        setRenameDraft(session.title);
                      }}
                      title={t.library.renameSession}
                      aria-label={t.library.renameSession}
                    />
                    <IconButton
                      shape="rectangle"
                      styleType="ghost"
                      size="small"
                      disabled={isRecordingSession}
                      className="sd-icon-btn-compact sd-btn-ghost-danger"
                      icon={<SymIcon name="trash" size="xs" />}
                      onClick={() => setPendingDelete(session)}
                      title={t.library.deleteAction}
                      aria-label={t.library.deleteAction}
                    />
                  </div>
                </div>
              </div>
            </article>
          );
        })}

        {filtered.length === 0 && (
          <section className="card">
            <EmptyState
              icon="book-open"
              title={t.library.emptyTitle}
              description={t.library.emptyDesc}
              action={
                hasActiveFilters ? (
                  <Button styleType="outlined" size="small" onClick={resetFilters}>
                    {t.library.resetFilters}
                  </Button>
                ) : undefined
              }
            />
          </section>
        )}
      </div>

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={t.library.deleteTitle}
        description={
          pendingDelete
            ? t.library.deleteConfirm.replace("{title}", pendingDelete.title)
            : ""
        }
        confirmLabel={t.library.deleteAction}
        cancelLabel={t.library.cancelRename}
        danger
        onConfirm={() => {
          if (pendingDelete) {
            onDeleteSession(pendingDelete.session_id, "soft");
          }
        }}
        onClose={() => setPendingDelete(null)}
      />
    </div>
  );
};
