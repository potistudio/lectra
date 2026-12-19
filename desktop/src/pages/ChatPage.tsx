import React, { useEffect, useMemo, useRef, useState } from "react";
import { Course, formatMsShort } from "@lectra/schema";
import { Banner, Button, Divider, TextField } from "@serendie/ui";
import { ChatCitation, GenerationProgress, desktopApi, onChatProgress } from "../api/client";
import { GenerationProgressCard } from "../components/GenerationProgressCard";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";
import { SummaryMarkdown } from "../components/SummaryMarkdown";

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
  const [courseFilter, setCourseFilter] = useState("all");
  const [provider, setProvider] = useState<"local" | "cloud">(defaultProvider);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [progress, setProgress] = useState<GenerationProgress | null>(null);
  const pendingRequest = useRef<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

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

    const requestId = crypto.randomUUID();
    pendingRequest.current = requestId;
    setProgress(null);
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
      const assistantMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content,
        thinking: out.thinking ?? undefined,
        citations: out.citations,
        note,
        modelLabel: out.fallback ? t.chat.searchOnlyLabel : [out.provider, out.model_id].filter(Boolean).join(" · "),
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: "assistant",
          content: "",
          note: { type: "warning", text: t.chat.failed.replace("{reason}", String(err)) },
        },
      ]);
    } finally {
      pendingRequest.current = null;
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
