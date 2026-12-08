import React, { useMemo, useState } from "react";
import { Course, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Filter, Lock, Plus, Radio, Search, Trash2 } from "lucide-react";
import { Locale, getMessages } from "../i18n";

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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (courseFilter !== "all" && s.course_id !== courseFilter) return false;
      if (tagFilter !== "all" && !s.tags.includes(tagFilter)) return false;
      if (q && !s.title.toLowerCase().includes(q) && !s.tags.some((tg) => tg.toLowerCase().includes(q))) {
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
      <div className="card stack" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 10 }}>
          <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
            <Search
              size={15}
              style={{
                position: "absolute",
                left: 10,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-muted)",
              }}
            />
            <input
              className="input"
              style={{ paddingLeft: 32 }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.library.searchPlaceholder}
            />
          </div>

          <Filter size={15} style={{ color: "var(--text-muted)" }} />
          <select
            className="select"
            style={{ width: 200 }}
            value={courseFilter}
            onChange={(e) => setCourseFilter(e.target.value)}
          >
            <option value="all">{t.library.allCourses}</option>
            {courses.map((c) => (
              <option key={c.course_id} value={c.course_id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            className="select"
            style={{ width: 150 }}
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          >
            <option value="all"># All Tags</option>
            {allTags.map((tg) => (
              <option key={tg} value={tg}>
                #{tg}
              </option>
            ))}
          </select>
        </div>

        <form className="row" onSubmit={handleAddCourse} style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <input
            className="input"
            style={{ maxWidth: 220 }}
            value={newCourseName}
            onChange={(e) => setNewCourseName(e.target.value)}
            placeholder={locale === "ja" ? "新しい科目名（例：法学概論）" : "New course name"}
          />
          <input
            className="input mono"
            style={{ maxWidth: 120 }}
            value={newCourseCode}
            onChange={(e) => setNewCourseCode(e.target.value)}
            placeholder="Code"
          />
          <button type="submit" className="btn btn-sm" disabled={!newCourseName.trim()}>
            <Plus size={13} />
            {locale === "ja" ? "科目を追加" : "Add Course"}
          </button>
        </form>
      </div>

      <div className="stack" style={{ gap: 10 }}>
        {filtered.map((session) => {
          const course = courses.find((c) => c.course_id === session.course_id);
          return (
            <div key={session.session_id} className="card" style={{ padding: 14 }}>
              <div className="row" style={{ alignItems: "flex-start" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <button
                      className="btn btn-ghost"
                      style={{ padding: 0, fontWeight: 600, fontSize: 15, color: "var(--text-primary)" }}
                      onClick={() => onOpenSession(session.session_id)}
                    >
                      {session.title}
                    </button>
                    <div className="row">
                      <span className="mono muted">
                        {session.started_at.slice(0, 10)} · {formatMsShort(session.duration_ms)}
                      </span>
                      <button
                        className="btn btn-ghost btn-sm"
                        style={{ color: "var(--recording)" }}
                        onClick={() => {
                          if (
                            window.confirm(
                              `セッション「${session.title}」を削除しますか？（ローカル原本を削除します。同期先にコピーが残る場合は通知されます）`
                            )
                          ) {
                            onDeleteSession(session.session_id, "soft");
                          }
                        }}
                        aria-label="Delete session"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="row" style={{ marginTop: 8 }}>
                    {course && <span className="tag accent">{course.name}</span>}
                    {session.tags.map((tg) => (
                      <span key={tg} className="tag">
                        #{tg}
                      </span>
                    ))}
                    <span className="tag" style={{ marginLeft: "auto" }}>
                      {session.policy.server_sync_allowed ? <Radio size={11} /> : <Lock size={11} />}
                      {session.policy.server_sync_allowed ? t.library.syncedBadge : t.library.localBadge}
                    </span>
                    {session.policy.mcp_allowed && <span className="tag accent">{t.library.mcpBadge}</span>}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
        {filtered.length === 0 && <div className="card empty-state">{t.home.noHits}</div>}
      </div>
    </div>
  );
};
