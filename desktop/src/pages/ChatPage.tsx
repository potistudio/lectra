import React, { useEffect, useMemo, useRef, useState } from "react";
import { Course, SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Banner, Button, Divider, TextField } from "@serendie/ui";
import { desktopApi } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";
import { SummaryMarkdown } from "../components/SummaryMarkdown";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: SearchHit[];
  policyNote?: string;
}

interface ChatPageProps {
  locale: Locale;
  courses: Course[];
  sessions: SessionMetadata[];
  onOpenSession: (sessionId: string, seekMs?: number) => void;
}

export const ChatPage: React.FC<ChatPageProps> = ({
  locale,
  courses,
  sessions,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [courseFilter, setCourseFilter] = useState("all");
  const [provider, setProvider] = useState<"local" | "cloud">("local");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length]);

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

    try {
      const scopedSessionIds = new Set(
        sessions
          .filter((s) => courseFilter === "all" || s.course_id === courseFilter)
          .map((s) => s.session_id)
      );

      const rawHits = await desktopApi.searchFulltext(q);
      const hits = rawHits.filter((h) => scopedSessionIds.has(h.session_id));

      const cloudDenied =
        provider === "cloud" &&
        !sessions.some((s) => scopedSessionIds.has(s.session_id) && s.policy.cloud_ai_allowed);

      const answerContent =
        hits.length > 0
          ? `${t.chat.hitsHeader.replace("{count}", String(hits.length))}\n\n` +
            hits
              .slice(0, 4)
              .map((h) => `- **${h.title}** \`${formatMsShort(h.start_ms)}\`: ${h.excerpt}`)
              .join("\n")
          : t.chat.noMatch;

      const assistantMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: answerContent,
        citations: hits.slice(0, 4),
        policyNote: cloudDenied ? t.chat.cloudBlocked : undefined,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } finally {
      setSending(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    await sendQuestion(input);
  };

  return (
    <section className="card stack chat-card chat-card-full">
      <div className="stack chat-main-area">
        <div className="card-header card-header-tight">
          <h2 className="card-title">
            <SymIcon name="chat-circle" size="sm" className="sd-icon-primary" />
            {t.chat.title}
          </h2>
          <div className="row">
            <SerendieSelect
              className="sd-select-md"
              items={courseOptions}
              value={courseFilter}
              onChange={setCourseFilter}
              ariaLabel={t.chat.scopeAll}
            />
            <SerendieSelect
              className="sd-select-lg"
              items={providerOptions}
              value={provider}
              onChange={(val) => setProvider(val as "local" | "cloud")}
              ariaLabel="Provider"
            />
            {messages.length > 0 && (
              <Button
                styleType="ghost"
                size="small"
                leftIcon={<SymIcon name="trash" size="xs" />}
                onClick={() => setMessages([])}
              >
                {t.chat.clearChat}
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
                  <span>{m.role === "user" ? (locale === "ja" ? "あなた" : "You") : "Lectra RAG"}</span>
                </div>
                {m.policyNote && (
                  <Banner
                    type="warning"
                    title={locale === "ja" ? "ポリシー制限" : "Policy Restricted"}
                    description={m.policyNote}
                  />
                )}
                {m.role === "assistant" ? (
                  <SummaryMarkdown markdown={m.content} headerTitle="" templateId="" />
                ) : (
                  <div className="chat-body">{m.content}</div>
                )}
                {m.citations && m.citations.length > 0 && (
                  <div className="row">
                    <span className="muted">{t.chat.citationsLabel}:</span>
                    {m.citations.map((c) => (
                      <button
                        key={c.segment_id}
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
          <div ref={scrollEndRef} />
        </div>
      </div>

      <div className="stack-sm">
        <Divider color="light" />
        <form className="row" onSubmit={(e) => void handleSend(e)}>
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
  );
};
