import React, { useMemo, useState } from "react";
import { Course, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Archive, CheckSquare, Filter, Lock, Radio, Search, Square } from "lucide-react";
import { Locale, getMessages } from "../i18n";

interface LibraryPageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  onOpenSession: (sessionId: string) => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  locale,
  courses,
  sessions,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [archivedIds, setArchivedIds] = useState<string[]>([]);

  const allTags = useMemo(
    () => Array.from(new Set(sessions.flatMap((s) => s.tags))).sort(),
    [sessions]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (archivedIds.includes(s.session_id)) return false;
      if (courseFilter !== "all" && s.course_id !== courseFilter) return false;
      if (tagFilter !== "all" && !s.tags.includes(tagFilter)) return false;
      if (q && !s.title.toLowerCase().includes(q) && !s.tags.some((tg) => tg.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }, [sessions, archivedIds, courseFilter, tagFilter, query]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <div className="stack">
      <div className="card">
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

          {selectedIds.length > 0 && (
            <button
              className="btn btn-sm"
              onClick={() => {
                setArchivedIds((prev) => [...prev, ...selectedIds]);
                setSelectedIds([]);
              }}
            >
              <Archive size={13} />
              {selectedIds.length} {t.library.selectedCount} · {t.library.archiveSelected}
            </button>
          )}
        </div>
      </div>

      <div className="stack" style={{ gap: 10 }}>
        {filtered.map((session) => {
          const course = courses.find((c) => c.course_id === session.course_id);
          const isSelected = selectedIds.includes(session.session_id);
          return (
            <div key={session.session_id} className="card" style={{ padding: 14 }}>
              <div className="row" style={{ alignItems: "flex-start" }}>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => toggleSelect(session.session_id)}
                  aria-label="Select session"
                  style={{ padding: 4 }}
                >
                  {isSelected ? <CheckSquare size={16} /> : <Square size={16} />}
                </button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <button
                      className="btn btn-ghost"
                      style={{ padding: 0, fontWeight: 600, fontSize: 15, color: "var(--text-primary)" }}
                      onClick={() => onOpenSession(session.session_id)}
                    >
                      {session.title}
                    </button>
                    <span className="mono muted">
                      {session.started_at.slice(0, 10)} · {formatMsShort(session.duration_ms)}
                    </span>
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
