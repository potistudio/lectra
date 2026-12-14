import React, { useMemo, useState } from "react";
import { Course, SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import { Banner, Button, Divider, TextField } from "@serendie/ui";
import { desktopApi } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SerendieSelect, SymIcon } from "../components/SerendieControls";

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
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      content: "講義の内容について質問できます。",
    },
  ]);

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

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = input.trim();
    if (!q) return;

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: q };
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
        ? `${hits.length} 件見つかりました。\n\n` +
          hits
            .slice(0, 3)
            .map((h) => `• **${h.title}** [${formatMsShort(h.start_ms)}]: ${h.excerpt}`)
            .join("\n")
        : "見つかりませんでした。";

    const assistantMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: answerContent,
      citations: hits.slice(0, 4),
      policyNote: cloudDenied ? t.chat.cloudBlocked : undefined,
    };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput("");
  };

  return (
    <section className="card stack chat-card">
      <div className="stack">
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
          </div>
        </div>

        <div className="stack-sm chat-scroll">
          {messages.map((m) => (
            <div
              key={m.id}
              className={`chat-bubble stack-xs ${
                m.role === "user" ? "chat-bubble-user" : "chat-bubble-assistant"
              }`}
            >
              <div className="row section-label">
                {m.role === "assistant" && (
                  <SymIcon name="star" size="xs" className="sd-icon-primary" />
                )}
                <span>{m.role === "user" ? "You" : "Lectra RAG"}</span>
              </div>
              {m.policyNote && (
                <Banner
                  type="warning"
                  title={locale === "ja" ? "ポリシー制限" : "Policy Restricted"}
                  description={m.policyNote}
                />
              )}
              <div className="chat-body">{m.content}</div>
              {m.citations && m.citations.length > 0 && (
                <div className="row">
                  <span className="muted">{t.chat.citationsLabel}:</span>
                  {m.citations.map((c) => (
                    <button
                      key={c.segment_id}
                      type="button"
                      className="ts-chip mono tabular-nums"
                      onClick={() => onOpenSession(c.session_id, c.start_ms)}
                    >
                      <SymIcon name="play" size="xs" />
                      {formatMsShort(c.start_ms)} · {c.title.slice(0, 18)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="stack-sm">
        <Divider color="light" />
        <form className="row" onSubmit={(e) => void handleSend(e)}>
          <div className="sd-field-flex">
            <TextField
              fullWidth
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t.chat.placeholder}
            />
          </div>
          <Button
            type="submit"
            styleType="filled"
            size="medium"
            leftIcon={<SymIcon name="send" size="sm" />}
          >
            {t.chat.send}
          </Button>
        </form>
      </div>
    </section>
  );
};
