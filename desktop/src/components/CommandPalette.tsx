import React, { useEffect, useMemo, useRef, useState } from "react";
import { Course, SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import { IconButton, TextField } from "@serendie/ui";
import { desktopApi } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { HighlightText } from "./HighlightText";
import { StatusBadge, SymIcon, SymbolName } from "./SerendieControls";

export type CommandNavPage = "home" | "library" | "chat" | "jobs" | "settings";

interface CommandPaletteProps {
  isOpen: boolean;
  locale: Locale;
  sessions: SessionMetadata[];
  courses: Course[];
  recordingSessionId?: string | null;
  onClose: () => void;
  onNavigate: (page: CommandNavPage) => void;
  onOpenSession: (sessionId: string, jumpMs?: number) => void;
}

type PaletteEntry =
  | {
      id: string;
      kind: "session";
      title: string;
      subtitle: string;
      badge?: string;
      isRecording?: boolean;
      duration?: string;
      onSelect: () => void;
    }
  | {
      id: string;
      kind: "hit";
      title: string;
      excerpt: string;
      timestamp: string;
      onSelect: () => void;
    }
  | {
      id: string;
      kind: "nav";
      title: string;
      icon: SymbolName;
      onSelect: () => void;
    };

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  isOpen,
  locale,
  sessions,
  courses,
  recordingSessionId = null,
  onClose,
  onNavigate,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    setHits([]);
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void desktopApi
        .searchFulltext(trimmed)
        .then((res) => {
          if (!cancelled) setHits(res.slice(0, 6));
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, query]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const list: PaletteEntry[] = [];

    const matchedSessions = sessions
      .filter((s) => {
        if (!q) return true;
        const courseName =
          courses.find((c) => c.course_id === s.course_id)?.name.toLowerCase() ?? "";
        return (
          s.title.toLowerCase().includes(q) ||
          courseName.includes(q) ||
          s.tags.some((tg) => tg.toLowerCase().includes(q))
        );
      })
      .slice(0, q ? 5 : 4);

    for (const s of matchedSessions) {
      const course = courses.find((c) => c.course_id === s.course_id);
      const isRecording = recordingSessionId === s.session_id;
      list.push({
        id: `session:${s.session_id}`,
        kind: "session",
        title: s.title,
        subtitle: s.started_at.slice(0, 10),
        badge: course?.name,
        isRecording,
        duration: formatMsShort(s.duration_ms),
        onSelect: () => {
          if (isRecording) return;
          onOpenSession(s.session_id);
          onClose();
        },
      });
    }

    for (const hit of hits) {
      list.push({
        id: `hit:${hit.session_id}:${hit.segment_id}`,
        kind: "hit",
        title: hit.title,
        excerpt: hit.excerpt,
        timestamp: formatMsShort(hit.start_ms),
        onSelect: () => {
          onOpenSession(hit.session_id, hit.start_ms);
          onClose();
        },
      });
    }

    const navTargets: { id: CommandNavPage; label: string; icon: SymbolName }[] = [
      { id: "home", label: t.nav.home, icon: "home" },
      { id: "library", label: t.nav.library, icon: "book-open" },
      { id: "chat", label: t.nav.chat, icon: "chat-circle" },
      { id: "jobs", label: t.nav.jobs, icon: "activity" },
      { id: "settings", label: t.nav.settings, icon: "gear" },
    ];

    for (const nav of navTargets) {
      if (!q || nav.label.toLowerCase().includes(q) || nav.id.includes(q)) {
        list.push({
          id: `nav:${nav.id}`,
          kind: "nav",
          title: nav.label,
          icon: nav.icon,
          onSelect: () => {
            onNavigate(nav.id);
            onClose();
          },
        });
      }
    }

    return list;
  }, [courses, hits, onClose, onNavigate, onOpenSession, query, recordingSessionId, sessions, t.nav]);

  useEffect(() => {
    setActiveIndex(0);
  }, [entries.length, query]);

  if (!isOpen) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (entries.length === 0 ? 0 : (prev + 1) % entries.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) =>
        entries.length === 0 ? 0 : (prev - 1 + entries.length) % entries.length
      );
      return;
    }
    if (e.key === "Enter" && entries[activeIndex]) {
      e.preventDefault();
      entries[activeIndex].onSelect();
    }
  };

  return (
    <div
      className="palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t.palette.title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="palette-panel panel-transition">
        <div className="palette-input-row">
          <div className="sd-field-flex">
            <TextField
              ref={inputRef}
              fullWidth
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.palette.placeholder}
              aria-label={t.palette.placeholder}
              leftContent={<SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />}
            />
          </div>
          <IconButton
            shape="rectangle"
            styleType="ghost"
            size="small"
            icon={<SymIcon name="close" size="sm" />}
            onClick={onClose}
            aria-label={t.common.close}
          />
        </div>

        <div className="palette-results" role="listbox">
          {entries.length === 0 ? (
            <div className="palette-empty">
              {searching ? t.palette.searching : t.home.noHits}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const isSelected = idx === activeIndex;
              const isDisabled = entry.kind === "session" && Boolean(entry.isRecording);
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={isDisabled}
                  className={`palette-item${isSelected && !isDisabled ? " active" : ""}${isDisabled ? " is-recording-disabled" : ""}`}
                  onMouseEnter={() => {
                    if (!isDisabled) setActiveIndex(idx);
                  }}
                  onClick={entry.onSelect}
                >
                  {entry.kind === "session" && (
                    <>
                      <SymIcon name="audio-lines" size="sm" className={isDisabled ? "sd-icon-muted" : "sd-icon-primary"} />
                      <div className="palette-item-main">
                        <div className="palette-item-title">
                          <HighlightText text={entry.title} query={query} />
                        </div>
                        <div className="row muted">
                          <span className="mono tabular-nums">{entry.subtitle}</span>
                          {entry.isRecording && (
                            <StatusBadge tone="negative" size="small" pulse>
                              {t.status.recording}
                            </StatusBadge>
                          )}
                          {entry.badge && (
                            <StatusBadge tone="primary" size="small">
                              {entry.badge}
                            </StatusBadge>
                          )}
                        </div>
                      </div>
                      {entry.duration && (
                        <span className="muted mono tabular-nums">{entry.duration}</span>
                      )}
                    </>
                  )}
                  {entry.kind === "hit" && (
                    <>
                      <span className="ts-chip mono tabular-nums">{entry.timestamp}</span>
                      <div className="palette-item-main">
                        <div className="palette-item-title">{entry.title}</div>
                        <div className="muted palette-item-excerpt">
                          <HighlightText text={entry.excerpt} query={query} />
                        </div>
                      </div>
                    </>
                  )}
                  {entry.kind === "nav" && (
                    <>
                      <SymIcon name={entry.icon} size="sm" className="sd-icon-muted" />
                      <div className="palette-item-main">
                        <div className="palette-item-title">{entry.title}</div>
                      </div>
                      <span className="muted">{t.palette.sectionNav}</span>
                    </>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="palette-footer muted">
          <span>
            <kbd className="kbd-key">↑</kbd> <kbd className="kbd-key">↓</kbd> {t.palette.hintMove}
          </span>
          <span>
            <kbd className="kbd-key">Enter</kbd> {t.palette.hintOpen}
          </span>
          <span>
            <kbd className="kbd-key">Esc</kbd> {t.palette.hintClose}
          </span>
        </div>
      </div>
    </div>
  );
};
