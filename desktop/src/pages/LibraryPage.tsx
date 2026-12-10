import React, { useMemo, useState } from "react";
import { Course, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Button, Divider, IconButton, TextField } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, StatusBadge, SymIcon } from "../components/SerendieControls";

interface LibraryPageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  onOpenSession: (sessionId: string) => void;
  onCreateCourse: (name: string, code: string | null) => void;
  onDeleteSession: (sessionId: string, mode: "soft" | "hard") => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  locale,
  courses,
  sessions,
  onOpenSession,
  onCreateCourse,
  onDeleteSession,
}) => {
  const t = getMessages(locale);
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [newCourseName, setNewCourseName] = useState("");
  const [newCourseCode, setNewCourseCode] = useState("");

  const allTags = useMemo(
    () => Array.from(new Set(sessions.flatMap((s) => s.tags))).sort(),
    [sessions]
  );

  const courseOptions = useMemo(
    () => [
      { value: "all", label: t.library.allCourses },
      ...courses.map((c) => ({ value: c.course_id, label: c.name })),
    ],
    [courses, t.library.allCourses]
  );

  const tagOptions = useMemo(
    () => [
      { value: "all", label: t.library.allTags },
      ...allTags.map((tg) => ({ value: tg, label: `#${tg}` })),
    ],
    [allTags, t.library.allTags]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (courseFilter !== "all" && s.course_id !== courseFilter) return false;
      if (tagFilter !== "all" && !s.tags.includes(tagFilter)) return false;
      if (
        q &&
        !s.title.toLowerCase().includes(q) &&
        !s.tags.some((tg) => tg.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });
  }, [sessions, courseFilter, tagFilter, query]);

  const handleAddCourse = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCourseName.trim()) return;
    onCreateCourse(newCourseName.trim(), newCourseCode.trim() || null);
    setNewCourseName("");
    setNewCourseCode("");
  };

  return (
    <div className="stack">
      <section className="card stack-sm">
        <div className="row-md">
          <div className="sd-field-flex">
            <TextField
              fullWidth
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.library.searchPlaceholder}
              leftContent={<SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />}
            />
          </div>

          <SymIcon name="filter" size="sm" className="sd-icon-muted" />
          <SerendieSelect
            className="sd-select-md"
            items={courseOptions}
            value={courseFilter}
            onChange={setCourseFilter}
            ariaLabel={t.library.allCourses}
          />
          <SerendieSelect
            className="sd-select-sm"
            items={tagOptions}
            value={tagFilter}
            onChange={setTagFilter}
            ariaLabel={t.library.allTags}
          />
        </div>

        <Divider color="light" className="section-divider" />

        <form className="row" onSubmit={handleAddCourse}>
          <div className="sd-select-md">
            <TextField
              fullWidth
              value={newCourseName}
              onChange={(e) => setNewCourseName(e.target.value)}
              placeholder={locale === "ja" ? "科目名" : "Course name"}
            />
          </div>
          <div className="sd-field-number">
            <TextField
              fullWidth
              className="mono"
              value={newCourseCode}
              onChange={(e) => setNewCourseCode(e.target.value)}
              placeholder="Code"
            />
          </div>
          <Button
            type="submit"
            styleType="outlined"
            size="small"
            disabled={!newCourseName.trim()}
            leftIcon={<SymIcon name="plus" size="xs" />}
          >
            {locale === "ja" ? "科目を追加" : "Add Course"}
          </Button>
        </form>
      </section>

      <div className="stack-sm">
        {filtered.map((session) => {
          const course = courses.find((c) => c.course_id === session.course_id);
          return (
            <article key={session.session_id} className="card stack-sm">
              <div className="row-between">
                <Button
                  styleType="ghost"
                  size="small"
                  className="title-link-btn"
                  onClick={() => onOpenSession(session.session_id)}
                >
                  {session.title}
                </Button>
                <div className="row">
                  <span className="muted mono tabular-nums">
                    {session.started_at.slice(0, 10)} · {formatMsShort(session.duration_ms)}
                  </span>
                  <IconButton
                    shape="rectangle"
                    styleType="ghost"
                    size="small"
                    className="sd-btn-ghost-danger"
                    icon={<SymIcon name="trash" size="xs" />}
                    onClick={() => {
                      if (
                        window.confirm(`「${session.title}」を削除しますか？元に戻せません。`)
                      ) {
                        onDeleteSession(session.session_id, "soft");
                      }
                    }}
                    aria-label="Delete session"
                  />
                </div>
              </div>

              <div className="row">
                {course && (
                  <StatusBadge tone="primary" size="small">
                    {course.name}
                  </StatusBadge>
                )}
                {session.tags.map((tg) => (
                  <StatusBadge key={tg} tone="neutral" size="small">
                    #{tg}
                  </StatusBadge>
                ))}
                <StatusBadge
                  tone={session.policy.server_sync_allowed ? "positive" : "neutral"}
                  size="small"
                  icon={session.policy.server_sync_allowed ? "radio" : "lock"}
                  className="ml-auto"
                >
                  {session.policy.server_sync_allowed
                    ? t.library.syncedBadge
                    : t.library.localBadge}
                </StatusBadge>
                {session.policy.mcp_allowed && (
                  <StatusBadge tone="primary" size="small">
                    {t.library.mcpBadge}
                  </StatusBadge>
                )}
              </div>
            </article>
          );
        })}
        {filtered.length === 0 && <div className="card empty-state">{t.home.noHits}</div>}
      </div>
    </div>
  );
};
