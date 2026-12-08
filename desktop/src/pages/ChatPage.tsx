import React, { useState } from "react";
import { Course, SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import { MessageSquare, Send, ShieldAlert, Sparkles } from "lucide-react";
import { desktopApi } from "../api/client";
import { Locale, getMessages } from "../i18n";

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
      content:
        "ローカルの全文索引・埋め込み検索を使って講義アーカイブに質問できます。回答の根拠タイムスタンプをクリックすると該当箇所の音声を開きます。",
    },
  ]);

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
        ? `該当する発言が ${hits.length} 件見つかりました。\n\n` +
          hits
            .slice(0, 3)
            .map((h) => `• **${h.title}** [${formatMsShort(h.start_ms)}]: ${h.excerpt}`)
            .join("\n")
        : "該当する記録が見つかりませんでした。検索語を短くするか、対象科目の絞り込みを解除して再試行してください。";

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
    <div className="card stack" style={{ minHeight: 540, justifyContent: "space-between" }}>
      <div className="stack">
        <div className="card-header" style={{ marginBottom: 4 }}>
          <h2 className="card-title">
            <MessageSquare size={16} />
            {t.chat.title}
          </h2>
          <div className="row">
            <select
              className="select"
              style={{ width: 190 }}
              value={courseFilter}
              onChange={(e) => setCourseFilter(e.target.value)}
            >
              <option value="all">{t.chat.scopeAll}</option>
              {courses.map((c) => (
                <option key={c.course_id} value={c.course_id}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 250 }}
              value={provider}
              onChange={(e) => setProvider(e.target.value as "local" | "cloud")}
            >
              <option value="local">{t.chat.modelLocal}</option>
              <option value="cloud">{t.chat.modelCloud}</option>
            </select>
          </div>
        </div>

        <div className="stack" style={{ gap: 12, maxHeight: 420, overflowY: "auto", paddingRight: 4 }}>
          {messages.map((m) => (
            <div
              key={m.id}
              style={{
                alignSelf: m.role === "user" ? "flex-end" : "stretch",
                maxWidth: m.role === "user" ? "76%" : "100%",
                padding: "12px 14px",
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: m.role === "user" ? "var(--accent-soft)" : "var(--bg-app)",
              }}
            >
              <div className="row" style={{ marginBottom: 4, fontSize: 12, fontWeight: 600 }}>
                {m.role === "assistant" && <Sparkles size={13} />}
                {m.role === "user" ? "You" : "Lectra RAG"}
              </div>
              {m.policyNote && (
                <div className="status-pill warning" style={{ marginBottom: 8, borderRadius: 6 }}>
                  <ShieldAlert size={13} />
                  {m.policyNote}
                </div>
              )}
              <div style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
              {m.citations && m.citations.length > 0 && (
                <div className="row" style={{ marginTop: 10 }}>
                  <span className="muted">{t.chat.citationsLabel}:</span>
                  {m.citations.map((c) => (
                    <button
                      key={c.segment_id}
                      className="ts-chip mono"
                      onClick={() => onOpenSession(c.session_id, c.start_ms)}
                    >
                      ▶ {formatMsShort(c.start_ms)} · {c.title.slice(0, 18)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <form className="row" onSubmit={handleSend} style={{ paddingTop: 8, borderTop: "1px solid var(--border)" }}>
        <input
          className="input"
          style={{ flex: 1 }}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t.chat.placeholder}
        />
        <button type="submit" className="btn btn-primary">
          <Send size={14} />
          {t.chat.send}
        </button>
      </form>
    </div>
  );
};
