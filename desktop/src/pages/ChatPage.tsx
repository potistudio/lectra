import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Course, formatMsShort } from "@lectra/schema";
import { Banner, Button, Divider, IconButton, TextField } from "@serendie/ui";
import {
  ChatCitation,
  ChatSessionSummary,
  GenerationProgress,
  StoredChatMessage,
  desktopApi,
  onChatProgress,
} from "../api/client";
import { GenerationProgressCard } from "../components/GenerationProgressCard";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";
import { SummaryMarkdown } from "../components/SummaryMarkdown";

const LAST_CHAT_STORAGE_KEY = "lectra.lastChatSessionId";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  citations?: ChatCitation[];
  /** Shown above the answer (fallback / policy explanation). */
  note?: { type: "warning" | "information"; text: string };
  modelLabel?: string;
}

function fromStoredMessage(m: StoredChatMessage): ChatMessage {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    thinking: m.thinking ?? undefined,
    citations: m.citations && m.citations.length > 0 ? m.citations : undefined,
    note: m.note ?? undefined,
    modelLabel: m.model_label ?? undefined,
  };
}

function toStoredMessage(m: ChatMessage): StoredChatMessage {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    thinking: m.thinking ?? null,
    citations: m.citations ?? [],
    note: m.note ?? null,
    model_label: m.modelLabel ?? null,
    created_at: new Date().toISOString(),
  };
}

function titleFromQuestion(question: string): string {
  const compact = question.replace(/\s+/g, " ").trim();
  return compact.length > 32 ? `${compact.slice(0, 32)}…` : compact;
}

function readLastChatId(): string | null {
  try {
    return window.localStorage.getItem(LAST_CHAT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeLastChatId(chatId: string | null): void {
  try {
    if (chatId) {
      window.localStorage.setItem(LAST_CHAT_STORAGE_KEY, chatId);
    } else {
      window.localStorage.removeItem(LAST_CHAT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
}

interface ChatPageProps {
  locale: Locale;
  courses: Course[];
  defaultProvider?: "local" | "cloud";
  cloudProvider?: string;
  cloudModelId?: string;
  localModelId?: string;
  onOpenSession: (sessionId: string, seekMs?: number) => void;
}

export const ChatPage: React.FC<ChatPageProps> = ({
  locale,
  courses,
  defaultProvider = "local",
  cloudProvider,
  cloudModelId,
  localModelId,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [courseFilter, setCourseFilter] = useState("all");
  const [provider, setProvider] = useState<"local" | "cloud">(defaultProvider);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [progress, setProgress] = useState<GenerationProgress | null>(null);
  const pendingRequest = useRef<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const loadSessionDetail = useCallback(async (chatId: string) => {
    try {
      const detail = await desktopApi.getChatSession(chatId);
      setActiveChatId(detail.session.chat_id);
      writeLastChatId(detail.session.chat_id);
      setMessages(detail.messages.map(fromStoredMessage));
      setCourseFilter(detail.session.course_id ?? "all");
      setProvider(detail.session.provider === "cloud" ? "cloud" : "local");
      setExpandedThinking({});
    } catch {
      // Session may have been deleted; stay on a clean state.
      setActiveChatId(null);
      setMessages([]);
    }
  }, []);

  // Automatically resume the previous chat session when reopening AI Chat.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await desktopApi.listChatSessions();
        if (cancelled) return;
        setSessions(list);
        if (list.length === 0) return;
        const lastId = readLastChatId();
        const target =
          (lastId && list.find((s) => s.chat_id === lastId)) || list[0];
        if (target && !cancelled) {
          await loadSessionDetail(target.chat_id);
        }
      } catch {
        // Non-fatal: chat remains usable in-memory
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSessionDetail]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, sending]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onChatProgress((requestId, data) => {
      if (pendingRequest.current === requestId) setProgress(data);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await desktopApi.listChatSessions());
    } catch {
      // Ignore transient list errors
    }
  }, []);

  const startNewChat = () => {
    if (sending) return;
    setActiveChatId(null);
    writeLastChatId(null);
    setMessages([]);
    setExpandedThinking({});
    setCourseFilter("all");
    setProvider(defaultProvider);
  };

  const handleSelectSession = (chatId: string) => {
    if (sending || chatId === activeChatId) return;
    void loadSessionDetail(chatId);
  };

  const handleDeleteSession = async (chatId: string) => {
    if (sending) return;
    try {
      await desktopApi.deleteChatSession(chatId);
      const nextList = sessions.filter((s) => s.chat_id !== chatId);
      setSessions(nextList);
      if (activeChatId === chatId) {
        if (nextList.length > 0) {
          await loadSessionDetail(nextList[0].chat_id);
        } else {
          startNewChat();
        }
      }
    } catch {
      // Ignore delete error
    }
  };

  const handleChangeCourse = (nextCourse: string) => {
    setCourseFilter(nextCourse);
    if (activeChatId) {
      void desktopApi
        .updateChatSession(activeChatId, {
          courseId: nextCourse === "all" ? null : nextCourse,
        })
        .then(() => refreshSessions())
        .catch(() => {});
    }
  };

  const handleChangeProvider = (nextProvider: "local" | "cloud") => {
    setProvider(nextProvider);
    if (activeChatId) {
      void desktopApi
        .updateChatSession(activeChatId, { provider: nextProvider })
        .then(() => refreshSessions())
        .catch(() => {});
    }
  };

  const courseOptions = useMemo(
    () => [
      { value: "all", label: t.chat.scopeAll },
      ...courses.map((c) => ({ value: c.course_id, label: c.name })),
    ],
    [courses, t.chat.scopeAll]
  );

  const providerOptions = useMemo(
    () => [
      { value: "local", label: t.chat.modelLocal },
      { value: "cloud", label: t.chat.modelCloud },
    ],
    [t.chat.modelLocal, t.chat.modelCloud]
  );

  const sendQuestion = async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || sending) return;

    setSending(true);
    setInput("");
    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: q };
    setMessages((prev) => [...prev, userMsg]);

    // Ensure a persisted chat session exists before calling the LLM so reopening immediately resumes.
    let sessionId = activeChatId;
    try {
      if (!sessionId) {
        const created = await desktopApi.createChatSession(
          titleFromQuestion(q) || t.chat.untitledChat,
          courseFilter === "all" ? null : courseFilter,
          provider
        );
        sessionId = created.chat_id;
        setActiveChatId(sessionId);
        writeLastChatId(sessionId);
      }
      await desktopApi.appendChatMessage(sessionId, toStoredMessage(userMsg));
      void refreshSessions();
    } catch {
      // Continue answering even if persistence temporarily fails
    }

    const requestId = crypto.randomUUID();
    pendingRequest.current = requestId;
    setProgress(null);
    let assistantMsg: ChatMessage;
    try {
      const out = await desktopApi.askLectures(
        requestId,
        q,
        courseFilter === "all" ? null : courseFilter,
        provider
      );
      let note: ChatMessage["note"];
      let content = out.answer;
      if (out.fallback) {
        if (out.fallback_reason === "no_passages") {
          content = t.chat.noMatch;
        } else if (out.fallback_reason === "cloud_not_allowed") {
          note = { type: "warning", text: t.chat.cloudBlocked };
          content = t.chat.cloudNothingSent;
        } else {
          note = {
            type: "warning",
            text: t.chat.fallbackNote.replace("{reason}", out.fallback_reason ?? ""),
          };
        }
      } else if (out.withheld_sessions > 0) {
        note = {
          type: "information",
          text: t.chat.withheldNote.replace("{count}", String(out.withheld_sessions)),
        };
      }
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        content,
        thinking: out.thinking ?? undefined,
        citations: out.citations,
        note,
        modelLabel: out.fallback
          ? t.chat.searchOnlyLabel
          : [out.provider, out.model_id].filter(Boolean).join(" · "),
      };
    } catch (err) {
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
        note: { type: "warning", text: t.chat.failed.replace("{reason}", String(err)) },
      };
    } finally {
      pendingRequest.current = null;
      setSending(false);
    }

    setMessages((prev) => [...prev, assistantMsg]);
    if (sessionId) {
      try {
        await desktopApi.appendChatMessage(sessionId, toStoredMessage(assistantMsg));
        await refreshSessions();
      } catch {
        // Non-fatal
      }
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    await sendQuestion(input);
  };

  return (
    <div className={`chat-workspace${historyOpen ? "" : " is-history-collapsed"}`}>
      {historyOpen && (
        <aside className="card stack-sm chat-history-sidebar" aria-label={t.chat.sessionsTitle}>
          <div className="row-between">
            <span className="section-label">{t.chat.sessionsTitle}</span>
            <Button
              type="button"
              styleType="outlined"
              size="small"
              disabled={sending}
              leftIcon={<SymIcon name="plus" size="xs" />}
              onClick={startNewChat}
            >
              {t.chat.newChat}
            </Button>
          </div>
          <div className="stack-xs chat-session-list">
            {sessions.length === 0 ? (
              <div className="muted chat-session-empty">{t.chat.sessionsEmpty}</div>
            ) : (
              sessions.map((s) => {
                const isActive = s.chat_id === activeChatId;
                return (
                  <div
                    key={s.chat_id}
                    className={`chat-session-item${isActive ? " active" : ""}`}
                  >
                    <button
                      type="button"
                      className="chat-session-select"
                      disabled={sending}
                      onClick={() => handleSelectSession(s.chat_id)}
                      aria-current={isActive ? "true" : undefined}
                    >
                      <span className="chat-session-title">{s.title}</span>
                      <span className="muted mono tabular-nums chat-session-meta">
                        {s.updated_at.slice(0, 10)} · {t.chat.messageCount.replace("{count}", String(s.message_count))}
                      </span>
                    </button>
                    <IconButton
                      shape="rectangle"
                      styleType="ghost"
                      size="small"
                      disabled={sending}
                      className="sd-icon-btn-compact sd-btn-ghost-danger chat-session-delete"
                      icon={<SymIcon name="trash" size="xs" />}
                      title={t.chat.deleteSession}
                      aria-label={t.chat.deleteSession}
                      onClick={() => void handleDeleteSession(s.chat_id)}
                    />
                  </div>
                );
              })
            )}
          </div>
        </aside>
      )}

      <section className="card stack chat-card chat-card-full">
        <div className="stack chat-main-area">
          <div className="card-header card-header-tight">
            <div className="row">
              <IconButton
                shape="rectangle"
                styleType="ghost"
                size="small"
                className="sd-icon-btn-compact"
                icon={<SymIcon name="list" size="xs" />}
                title={t.chat.toggleHistory}
                aria-label={t.chat.toggleHistory}
                aria-pressed={historyOpen}
                onClick={() => setHistoryOpen((v) => !v)}
              />
              <h2 className="card-title">
                <SymIcon name="chat-circle" size="sm" className="sd-icon-primary" />
                {t.chat.title}
              </h2>
            </div>
            <div className="row">
              <SerendieSelect
                className="sd-select-md"
                items={courseOptions}
                value={courseFilter}
                onChange={handleChangeCourse}
                ariaLabel={t.chat.scopeAll}
              />
              <SerendieSelect
                className="sd-select-lg"
                items={providerOptions}
                value={provider}
                onChange={(val) => handleChangeProvider(val as "local" | "cloud")}
                ariaLabel="Provider"
              />
              {!historyOpen && (
                <Button
                  type="button"
                  styleType="outlined"
                  size="small"
                  disabled={sending}
                  leftIcon={<SymIcon name="plus" size="xs" />}
                  onClick={startNewChat}
                >
                  {t.chat.newChat}
                </Button>
              )}
            </div>
          </div>

          <div className="stack-sm chat-scroll chat-scroll-flex">
            {messages.length === 0 ? (
              <div className="chat-welcome-box stack-sm">
                <div className="chat-bubble chat-bubble-assistant stack-xs">
                  <div className="row section-label">
                    <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                    <span>Lectra RAG</span>
                  </div>
                  <div className="text-body">{t.chat.welcome}</div>
                </div>
                <div className="filter-chip-row">
                  {t.chat.starters.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="toggle-chip"
                      onClick={() => void sendQuestion(prompt)}
                    >
                      <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`chat-bubble stack-xs ${
                    m.role === "user" ? "chat-bubble-user" : "chat-bubble-assistant"
                  }`}
                >
                  <div className="row section-label">
                    {m.role === "assistant" && (
                      <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                    )}
                    <span>{m.role === "user" ? t.chat.you : "Lectra RAG"}</span>
                    {m.modelLabel && <span className="muted mono">{m.modelLabel}</span>}
                  </div>
                  {m.note && <Banner type={m.note.type} title={t.chat.noteTitle} description={m.note.text} />}
                  {m.role === "assistant" && m.thinking && (
                    <div className="stack-xs">
                      <button
                        type="button"
                        className="summary-evidence-toggle"
                        aria-expanded={Boolean(expandedThinking[m.id])}
                        onClick={() =>
                          setExpandedThinking((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                        }
                      >
                        <SymIcon name="brain" size="xs" />
                        <span>{t.generation.thinking}</span>
                        <SymIcon
                          name={expandedThinking[m.id] ? "chevron-up" : "chevron-down"}
                          size="xs"
                        />
                      </button>
                      {expandedThinking[m.id] && (
                        <div className="generation-preview generation-thinking">
                          <pre className="generation-thinking-pre">{m.thinking}</pre>
                        </div>
                      )}
                    </div>
                  )}
                  {m.role === "assistant" ? (
                    m.content && <SummaryMarkdown markdown={m.content} headerTitle="" templateId="" />
                  ) : (
                    <div className="chat-body">{m.content}</div>
                  )}
                  {m.citations && m.citations.length > 0 && (
                    <div className="row">
                      <span className="muted">{t.chat.citationsLabel}:</span>
                      {m.citations.map((c, i) => (
                        <button
                          key={`${c.session_id}-${c.segment_id ?? i}`}
                          type="button"
                          className="ts-chip ts-chip-compact mono tabular-nums"
                          onClick={() => onOpenSession(c.session_id, c.start_ms)}
                        >
                          <SymIcon name="play" size="xs" />
                          {formatMsShort(c.start_ms)} · {c.title.slice(0, 20)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
            {sending && (
              <div className="chat-bubble chat-bubble-assistant stack-xs">
                <div className="row section-label">
                  <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                  <span>Lectra RAG</span>
                </div>
                <GenerationProgressCard
                  locale={locale}
                  progress={progress}
                  isCloud={provider === "cloud"}
                  providerName={provider === "cloud" ? cloudProvider : "llamacpp"}
                  modelId={provider === "cloud" ? cloudModelId : localModelId}
                />
              </div>
            )}
            <div ref={scrollEndRef} />
          </div>
        </div>

        <div className="stack-sm">
          <Divider color="light" />
          <form className="row chat-input-row" onSubmit={(e) => void handleSend(e)}>
            <div className="sd-field-flex">
              <TextField
                fullWidth
                value={input}
                disabled={sending}
                onChange={(e) => setInput(e.target.value)}
                placeholder={t.chat.placeholder}
              />
            </div>
            <Button
              type="submit"
              styleType="filled"
              size="medium"
              isLoading={sending}
              disabled={!input.trim() || sending}
              leftIcon={<SymIcon name="send" size="sm" />}
            >
              {sending ? t.chat.sending : t.chat.send}
            </Button>
          </form>
        </div>
      </section>
    </div>
  );
};
