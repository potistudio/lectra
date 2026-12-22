import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Course, formatMsShort } from "@lectra/schema";
import { Banner, Button, Divider, IconButton } from "@serendie/ui";
import {
  ChatCitation,
  ChatSessionSummary,
  ChatStats,
  GenerationProgress,
  StoredChatMessage,
  TokenUsage,
  desktopApi,
  onChatProgress,
} from "../api/client";
import { GenerationProgressCard, formatTokenUsage } from "../components/GenerationProgressCard";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";
import { useFollowBottom } from "../hooks/useFollowBottom";
import { StreamedMarkdown } from "../components/StreamedMarkdown";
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
  stats?: ChatStats;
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
    stats: m.stats ?? undefined,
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
    stats: m.stats ?? null,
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
  const t = useMessages();
  const { t: translate } = useTranslation();
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [courseFilter, setCourseFilter] = useState("all");
  const [provider, setProvider] = useState<"local" | "cloud">(defaultProvider);
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [progress, setProgress] = useState<GenerationProgress | null>(null);
  const pendingRequest = useRef<string | null>(null);
  // Tokens of the running request: still known when it is stopped or fails.
  const latestUsage = useRef<TokenUsage | null>(null);
  // How much of the streamed answer is on screen; the finished message continues from there.
  const revealed = useRef(0);
  const [fresh, setFresh] = useState<{ id: string; from: number } | null>(null);
  const { viewportRef, contentRef, onScroll, follow } = useFollowBottom<HTMLDivElement, HTMLDivElement>();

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
    follow();
  }, [follow, messages.length, sending]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onChatProgress((requestId, data) => {
      if (pendingRequest.current !== requestId) return;
      if (data.usage) latestUsage.current = data.usage;
      // These events carry no text: keep what is on screen until the next one.
      setProgress((prev) => (data.stage === "done" || data.stage === "rate_wait" ? { ...prev, ...data } : data));
      if (data.stage !== "done" && !data.text) revealed.current = 0;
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

  const sendQuestion = useCallback(async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || sending) return;

    setSending(true);
    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: q };
    setMessages((prev) => [...prev, userMsg]);

    // Ensure a persisted chat session exists before calling the LLM so reopening immediately resumes.
    let sessionId = activeChatId;
    try {
      if (!sessionId) {
        const created = await desktopApi.createChatSession(
          titleFromQuestion(q) || t.chat.untitledChat,
          courseFilter === "all" ? null : courseFilter,
          provider,
          locale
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
    latestUsage.current = null;
    revealed.current = 0;
    const startedAt = performance.now();
    const stats = (usage?: TokenUsage | null): ChatStats => ({
      elapsed_ms: Math.round(performance.now() - startedAt),
      usage: usage ?? latestUsage.current,
    });
    let assistantMsg: ChatMessage;
    try {
      const out = await desktopApi.askLectures(
        requestId,
        q,
        courseFilter === "all" ? null : courseFilter,
        provider,
        sessionId,
        locale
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
            text: translate("chat.fallbackNote", { reason: out.fallback_reason ?? "" }),
          };
        }
      } else if (out.withheld_sessions > 0) {
        note = {
          type: "information",
          text: translate("chat.withheldNote", { count: out.withheld_sessions }),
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
        stats: stats(out.usage),
      };
    } catch (err) {
      const errStr = String(err);
      const isCancelled = errStr.toLowerCase().includes("cancel");
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
        note: {
          type: isCancelled ? "information" : "warning",
          text: isCancelled ? t.chat.cancelled : translate("chat.failed", { reason: errStr }),
        },
        stats: stats(),
      };
    } finally {
      pendingRequest.current = null;
      setSending(false);
    }

    setFresh({ id: assistantMsg.id, from: revealed.current });
    setMessages((prev) => [...prev, assistantMsg]);
    if (sessionId) {
      try {
        await desktopApi.appendChatMessage(sessionId, toStoredMessage(assistantMsg));
        await refreshSessions();
      } catch {
        // Non-fatal
      }
    }
  }, [activeChatId, courseFilter, locale, provider, refreshSessions, sending, t.chat]);

  // Same form as the label of a finished answer.
  const runningModel = [
    progress?.provider ?? (provider === "cloud" ? cloudProvider : "llamacpp"),
    progress?.model_id ?? (provider === "cloud" ? cloudModelId : localModelId),
  ]
    .filter(Boolean)
    .join(" · ");

  const handleCancelGeneration = useCallback(() => {
    const reqId = pendingRequest.current;
    if (!reqId) return;
    void desktopApi.cancelChatStream(reqId);
  }, []);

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
                        {s.updated_at.slice(0, 10)} · {translate("chat.messageCount", { count: s.message_count })}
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

          <div className="progressive-blur-frame chat-scroll-frame">
          <div ref={viewportRef} className="chat-scroll chat-scroll-flex" onScroll={onScroll}>
          <div ref={contentRef} className="stack-sm">
            {messages.length === 0 ? (
              <div className="chat-welcome-box stack-sm">
                <div className="chat-bubble chat-bubble-assistant stack-xs">
                  <div className="row section-label">
                    <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                    <span>{t.chat.assistantName}</span>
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
                    <span>{m.role === "user" ? t.chat.you : t.chat.assistantName}</span>
                    {m.modelLabel && <span className="muted mono chat-model-label">{m.modelLabel}</span>}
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
                    m.content &&
                    (fresh?.id === m.id ? (
                      <StreamedMarkdown markdown={m.content} from={fresh.from} />
                    ) : (
                      <SummaryMarkdown markdown={m.content} headerTitle="" templateId="" />
                    ))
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
                  {m.stats && (
                    <div className="muted mono tabular-nums">
                      {[
                        t.generation.took.replace("{s}", (m.stats.elapsed_ms / 1000).toFixed(1)),
                        formatTokenUsage(m.stats.usage, locale),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
              ))
            )}
            {sending && (
              <div className="chat-bubble chat-bubble-assistant stack-xs">
                <div className="row section-label">
                  <SymIcon name="sparkles" size="xs" className="sd-icon-primary" />
                  <span>{t.chat.assistantName}</span>
                  {runningModel && <span className="muted mono chat-model-label">{runningModel}</span>}
                </div>
                <GenerationProgressCard
                  hideModel
                  locale={locale}
                  progress={progress}
                  isCloud={provider === "cloud"}
                  providerName={provider === "cloud" ? cloudProvider : "llamacpp"}
                  modelId={provider === "cloud" ? cloudModelId : localModelId}
                  onCancel={handleCancelGeneration}
                  cancelLabel={t.chat.stopGeneration}
                  revealed={revealed}
                />
              </div>
            )}
          </div>
          </div>
          </div>
        </div>

        <ChatComposer
          placeholder={t.chat.placeholder}
          sendLabel={t.chat.send}
          stopLabel={t.chat.stopGeneration}
          sending={sending}
          onSend={sendQuestion}
          onCancel={handleCancelGeneration}
        />
      </section>
    </div>
  );
};

interface ChatComposerProps {
  placeholder: string;
  sendLabel: string;
  stopLabel: string;
  sending: boolean;
  onSend: (question: string) => Promise<void>;
  onCancel: () => void;
}

/**
 * Isolated multiline composer so typing does not re-render the chat message history.
 * Supports Enter to send (guarding IME composition) and Shift+Enter for newlines.
 */
const ChatComposer: React.FC<ChatComposerProps> = React.memo(
  ({ placeholder, sendLabel, stopLabel, sending, onSend, onCancel }) => {
    const [draft, setDraft] = useState("");
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    const adjustHeight = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    };

    const submit = () => {
      const q = draft.trim();
      if (!q || sending) return;
      setDraft("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      void onSend(q);
    };

    return (
      <div className="stack-sm">
        <Divider color="light" />
        <form
          className="row chat-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="sd-field-flex">
            <textarea
              ref={textareaRef}
              rows={1}
              className="chat-composer-textarea"
              value={draft}
              disabled={sending}
              placeholder={placeholder}
              onChange={(e) => {
                setDraft(e.target.value);
                adjustHeight();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
          </div>
          {sending ? (
            <Button
              type="button"
              styleType="outlined"
              size="medium"
              leftIcon={<SymIcon name="stop" size="sm" />}
              onClick={onCancel}
            >
              {stopLabel}
            </Button>
          ) : (
            <Button
              type="submit"
              styleType="filled"
              size="medium"
              disabled={!draft.trim()}
              leftIcon={<SymIcon name="send" size="sm" />}
            >
              {sendLabel}
            </Button>
          )}
        </form>
      </div>
    );
  }
);
