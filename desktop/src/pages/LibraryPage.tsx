import React, { useMemo, useState } from "react";
import { Course, RecordingState, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Button, Divider, IconButton, ModalDialog, TextField } from "@serendie/ui";
import { DeletedSessionItem } from "../api/client";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { HighlightText } from "../components/HighlightText";
import {
  ConfirmDialog,
  EmptyState,
  SerendieSelect,
  StatusBadge,
  SymIcon,
} from "../components/SerendieControls";

type SortMode = "newest" | "oldest" | "longest" | "title";
type CourseFilter = "all" | "__unassigned__" | "__trash__" | string;

interface LibraryPageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  deletedSessions: DeletedSessionItem[];
  recordingState: RecordingState;
  recordingSessionId: string | null;
  transcribingSessionIds: Set<string>;
  onOpenSession: (sessionId: string) => void;
  onExportSession: (sessionId: string) => void;
  onUpdateSessionMetadata: (
    sessionId: string,
    patch: { title?: string; courseId?: string | null }
  ) => void;
  onCreateCourse: (name: string, code: string | null) => void;
  onUpdateCourse: (courseId: string, name: string) => void;
  onDeleteCourse: (courseId: string) => void;
  onDeleteSession: (sessionId: string, mode: "soft" | "hard") => void;
  onRestoreSession: (sessionId: string) => void;
  onEmptyTrash: () => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  locale,
  courses,
  sessions,
  deletedSessions,
  recordingState,
  recordingSessionId,
  transcribingSessionIds,
  onOpenSession,
  onExportSession,
  onUpdateSessionMetadata,
  onCreateCourse,
  onUpdateCourse,
  onDeleteCourse,
  onDeleteSession,
  onRestoreSession,
  onEmptyTrash,
}) => {
  const t = useMessages();
  const { t: translate } = useTranslation();
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }), [locale]);
  const time = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    [locale]
  );

  const [courseFilter, setCourseFilter] = useState<CourseFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [query, setQuery] = useState("");
  const [showAddCourse, setShowAddCourse] = useState(false);
  const [showManageCourses, setShowManageCourses] = useState(false);
  const [newCourseName, setNewCourseName] = useState("");
  const [newCourseCode, setNewCourseCode] = useState("");
  const [editingCourseId, setEditingCourseId] = useState<string | null>(null);
  const [courseNameDraft, setCourseNameDraft] = useState("");
  const [pendingDeleteCourse, setPendingDeleteCourse] = useState<Course | null>(null);

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [courseDraft, setCourseDraft] = useState<string>("");

  const [pendingDelete, setPendingDelete] = useState<SessionMetadata | null>(null);
  const [pendingHardDelete, setPendingHardDelete] = useState<SessionMetadata | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);

  const isTrashView = courseFilter === "__trash__";

  const sortOptions = useMemo(
    () => [
      { value: "newest", label: t.library.sortNewest },
      { value: "oldest", label: t.library.sortOldest },
      { value: "longest", label: t.library.sortLongest },
      { value: "title", label: t.library.sortTitle },
    ],
    [t.library]
  );

  const sessionCourseOptions = useMemo(
    () => [
      { value: "", label: t.library.unassignedCourse },
      ...courses.map((c) => ({
        value: c.course_id,
        label: c.code ? `${c.code} · ${c.name}` : c.name,
      })),
    ],
    [courses, t.library.unassignedCourse]
  );

  const hasActiveFilters = (!isTrashView && courseFilter !== "all") || query.trim().length > 0;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = sessions.filter((s) => {
      if (courseFilter === "__unassigned__") {
        if (s.course_id !== null) return false;
      } else if (courseFilter !== "all" && courseFilter !== "__trash__") {
        if (s.course_id !== courseFilter) return false;
      }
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

  const filteredTrash = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return deletedSessions;
    return deletedSessions.filter((s) => s.title.toLowerCase().includes(q));
  }, [deletedSessions, query]);

  const handleAddCourse = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCourseName.trim()) return;
    onCreateCourse(newCourseName.trim(), newCourseCode.trim() || null);
    setNewCourseName("");
    setNewCourseCode("");
    setShowAddCourse(false);
  };

  const commitSessionEdit = (sessionId: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      onUpdateSessionMetadata(sessionId, {
        title: trimmed,
        courseId: courseDraft === "" ? null : courseDraft,
      });
    }
    setEditingSessionId(null);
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
          {!isTrashView && (
            <SerendieSelect
              size="medium"
              className="sd-select-sm"
              items={sortOptions}
              value={sortMode}
              onChange={(val) => setSortMode(val as SortMode)}
              ariaLabel={t.library.sortNewest}
            />
          )}
          <Button
            type="button"
            styleType={showAddCourse ? "filled" : "outlined"}
            size="medium"
            leftIcon={<SymIcon name="folder-plus" size="sm" />}
            onClick={() => {
              setShowAddCourse((prev) => !prev);
              setShowManageCourses(false);
            }}
          >
            {t.library.addCourseBtn}
          </Button>
          {courses.length > 0 && (
            <Button
              type="button"
              styleType={showManageCourses ? "filled" : "outlined"}
              size="medium"
              leftIcon={<SymIcon name="edit" size="sm" />}
              onClick={() => {
                setShowManageCourses((prev) => !prev);
                setShowAddCourse(false);
              }}
            >
              {t.library.manageCoursesBtn}
            </Button>
          )}
        </div>

        {/* Course Quick Filter Chips + Trash + Result Count */}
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
            <button
              type="button"
              className={`toggle-chip${courseFilter === "__unassigned__" ? " active" : ""}`}
              onClick={() =>
                setCourseFilter(courseFilter === "__unassigned__" ? "all" : "__unassigned__")
              }
              aria-pressed={courseFilter === "__unassigned__"}
            >
              {t.library.unassignedCourse}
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
            <button
              type="button"
              className={`toggle-chip${isTrashView ? " active" : ""}`}
              onClick={() => setCourseFilter(isTrashView ? "all" : "__trash__")}
              aria-pressed={isTrashView}
            >
              <SymIcon name="trash" size="xs" />
              <span>
                {deletedSessions.length > 0
                  ? translate("library.trashCount", { count: deletedSessions.length })
                  : t.library.trashTab}
              </span>
            </button>
          </div>
          <div className="row">
            {isTrashView ? (
              deletedSessions.length > 0 && (
                <Button
                  styleType="outlined"
                  size="small"
                  className="sd-btn-ghost-danger"
                  leftIcon={<SymIcon name="trash" size="xs" />}
                  onClick={() => setConfirmEmptyTrash(true)}
                >
                  {t.library.emptyTrashBtn}
                </Button>
              )
            ) : (
              <>
                <span className="muted mono tabular-nums">
                  {translate("library.countSummary", {
                    shown: filtered.length,
                    total: sessions.length,
                  })}
                </span>
                {hasActiveFilters && (
                  <Button styleType="ghost" size="small" onClick={resetFilters}>
                    {t.library.resetFilters}
                  </Button>
                )}
              </>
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

        {/* Collapsible Manage Courses Panel */}
        {showManageCourses && courses.length > 0 && (
          <>
            <Divider color="light" className="section-divider" />
            <div className="stack-xs panel-transition">
              <div className="section-label">{t.library.manageCoursesTitle}</div>
              {courses.map((c) => {
                const isEditing = editingCourseId === c.course_id;
                return (
                  <div key={c.course_id} className="row-between card-subtle">
                    {isEditing ? (
                      <form
                        className="row rename-inline-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = courseNameDraft.trim();
                          if (trimmed) onUpdateCourse(c.course_id, trimmed);
                          setEditingCourseId(null);
                        }}
                      >
                        <div className="sd-field-flex">
                          <TextField
                            fullWidth
                            autoFocus
                            value={courseNameDraft}
                            onChange={(e) => setCourseNameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setEditingCourseId(null);
                            }}
                            aria-label={t.library.courseNamePlaceholder}
                          />
                        </div>
                        <Button
                          type="submit"
                          styleType="filled"
                          size="small"
                          disabled={!courseNameDraft.trim()}
                        >
                          {t.library.saveRename}
                        </Button>
                        <Button
                          type="button"
                          styleType="outlined"
                          size="small"
                          onClick={() => setEditingCourseId(null)}
                        >
                          {t.library.cancelRename}
                        </Button>
                      </form>
                    ) : (
                      <>
                        <span className="section-label">
                          {c.code ? `${c.code} · ${c.name}` : c.name}
                        </span>
                        <div className="row">
                          <Button
                            type="button"
                            styleType="ghost"
                            size="small"
                            leftIcon={<SymIcon name="edit" size="xs" />}
                            onClick={() => {
                              setEditingCourseId(c.course_id);
                              setCourseNameDraft(c.name);
                            }}
                          >
                            {t.library.renameCourse}
                          </Button>
                          <Button
                            type="button"
                            styleType="ghost"
                            size="small"
                            className="sd-btn-ghost-danger"
                            leftIcon={<SymIcon name="trash" size="xs" />}
                            onClick={() => setPendingDeleteCourse(c)}
                          >
                            {t.library.deleteCourse}
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {/* Trash List OR Active Session List */}
      {isTrashView ? (
        <div className="stack-xs">
          {filteredTrash.map((item) => {
            const course = courses.find((c) => c.course_id === item.course_id);
            const delDate = new Date(item.deleted_at);
            return (
              <article key={item.session_id} className="card stack-xs library-session-card">
                <div className="row-between">
                  <strong className="section-label">
                    <HighlightText text={item.title} query={query} />
                  </strong>
                  <span className="muted mono tabular-nums">
                    {translate("library.deletedAtLabel", {
                      date: `${date.format(delDate)} ${time.format(delDate)}`,
                    })}
                  </span>
                </div>
                <div className="row">
                  {course && (
                    <StatusBadge tone="primary" size="small">
                      {course.name}
                    </StatusBadge>
                  )}
                  <span className="row muted tabular-nums">
                    <SymIcon name="timer" size="sm" />
                    {formatMsShort(item.duration_ms)}
                  </span>
                  <div className="row ml-auto">
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      leftIcon={<SymIcon name="refresh" size="xs" />}
                      onClick={() => onRestoreSession(item.session_id)}
                    >
                      {t.library.restoreSession}
                    </Button>
                    <Button
                      type="button"
                      styleType="ghost"
                      size="small"
                      className="sd-btn-ghost-danger"
                      leftIcon={<SymIcon name="trash" size="xs" />}
                      onClick={() => setPendingHardDelete(item)}
                    >
                      {t.library.deletePermanent}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}

          {filteredTrash.length === 0 && (
            <section className="card">
              <EmptyState
                icon="trash"
                title={t.library.trashEmptyTitle}
                description={t.library.trashEmptyDesc}
              />
            </section>
          )}
        </div>
      ) : (
        <div className="stack-xs">
          {filtered.map((session) => {
            const course = courses.find((c) => c.course_id === session.course_id);
            const isRecordingSession =
              recordingSessionId === session.session_id &&
              (recordingState === "recording" || recordingState === "paused");
            const isEditing = !isRecordingSession && editingSessionId === session.session_id;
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
                    : isEditing
                      ? ""
                      : " library-card-clickable"
                }`}
                aria-disabled={isRecordingSession || undefined}
                onClick={() => {
                  if (!isEditing && !isRecordingSession) onOpenSession(session.session_id);
                }}
              >
                <div className="row-between">
                  {isEditing ? (
                    <form
                      className="row rename-inline-form panel-transition"
                      onClick={(e) => e.stopPropagation()}
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitSessionEdit(session.session_id);
                      }}
                    >
                      <div className="sd-field-flex">
                        <TextField
                          fullWidth
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setEditingSessionId(null);
                          }}
                          aria-label={t.library.renameSession}
                        />
                      </div>
                      <SerendieSelect
                        size="small"
                        className="sd-select-sm"
                        items={sessionCourseOptions}
                        value={courseDraft}
                        onChange={(val) => setCourseDraft(val)}
                        ariaLabel={t.library.courseFieldLabel}
                      />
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
                        onClick={() => setEditingSessionId(null)}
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
                        <>
                          {" "}
                          –{" "}
                          {date.format(start) !== date.format(end) && date.format(end) + " "}
                          {time.format(end)}
                        </>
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
                  ) : transcribingSessionIds.has(session.session_id) ? (
                    <StatusBadge tone="notice" size="small" pulse>
                      {t.library.transcribingBadge}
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
                          setEditingSessionId(session.session_id);
                          setRenameDraft(session.title);
                          setCourseDraft(session.course_id ?? "");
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
                        title={t.library.deleteTitle}
                        aria-label={t.library.deleteTitle}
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
      )}

      {/* Delete choice modal: Move to Trash vs Permanent Delete */}
      <ModalDialog
        isOpen={pendingDelete !== null}
        title={t.library.deleteTitle}
        submitButtonLabel={t.library.moveToTrash}
        cancelButtonLabel={t.library.cancelRename}
        onButtonClick={() => {
          if (pendingDelete) {
            onDeleteSession(pendingDelete.session_id, "soft");
          }
          setPendingDelete(null);
        }}
        onOpenChange={(details) => {
          if (!details.open) setPendingDelete(null);
        }}
      >
        <div className="stack-sm">
          <p className="text-body">
            {pendingDelete ? translate("library.deleteConfirm", { title: pendingDelete.title }) : ""}
          </p>
          <div className="row">
            <Button
              type="button"
              styleType="outlined"
              size="small"
              className="sd-btn-ghost-danger"
              leftIcon={<SymIcon name="trash" size="xs" />}
              onClick={() => {
                const target = pendingDelete;
                setPendingDelete(null);
                if (target) setPendingHardDelete(target);
              }}
            >
              {t.library.deletePermanent}
            </Button>
          </div>
        </div>
      </ModalDialog>

      {/* Permanent delete confirmation */}
      <ConfirmDialog
        isOpen={pendingHardDelete !== null}
        title={t.library.deletePermanentTitle}
        description={
          pendingHardDelete
            ? translate("library.deletePermanentConfirm", { title: pendingHardDelete.title })
            : ""
        }
        confirmLabel={t.library.deletePermanent}
        cancelLabel={t.library.cancelRename}
        danger
        onConfirm={() => {
          if (pendingHardDelete) {
            onDeleteSession(pendingHardDelete.session_id, "hard");
          }
        }}
        onClose={() => setPendingHardDelete(null)}
      />

      {/* Empty trash confirmation */}
      <ConfirmDialog
        isOpen={confirmEmptyTrash}
        title={t.library.emptyTrashTitle}
        description={translate("library.emptyTrashConfirm", {
          count: deletedSessions.length,
        })}
        confirmLabel={t.library.emptyTrashBtn}
        cancelLabel={t.library.cancelRename}
        danger
        onConfirm={() => onEmptyTrash()}
        onClose={() => setConfirmEmptyTrash(false)}
      />

      {/* Delete course confirmation */}
      <ConfirmDialog
        isOpen={pendingDeleteCourse !== null}
        title={t.library.deleteCourse}
        description={
          pendingDeleteCourse
            ? translate("library.deleteCourseConfirm", { name: pendingDeleteCourse.name })
            : ""
        }
        confirmLabel={t.library.deleteCourse}
        cancelLabel={t.library.cancelRename}
        danger
        onConfirm={() => {
          if (pendingDeleteCourse) {
            if (courseFilter === pendingDeleteCourse.course_id) {
              setCourseFilter("all");
            }
            onDeleteCourse(pendingDeleteCourse.course_id);
          }
        }}
        onClose={() => setPendingDeleteCourse(null)}
      />
    </div>
  );
};
