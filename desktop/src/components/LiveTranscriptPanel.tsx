import React, { useState } from "react";
import { formatMsShort } from "@lectra/schema";
import { Button, ProgressIndicator, TextField } from "@serendie/ui";
import { LiveTranscriptSnapshot, ModelItem, desktopApi, isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SymIcon } from "./SerendieControls";

interface LiveTranscriptPanelProps {
  locale: Locale;
  snapshot: LiveTranscriptSnapshot | null;
  error: string | null;
  paused: boolean;
  model?: ModelItem;
  startingDownload: boolean;
  onDownload: () => void;
  onOpenSettings: () => void;
}

/** Confirmed live text; the part the model just rewrote fades in from the tentative style. */
function ConfirmedText({
  text,
  revisedFrom,
  revision,
}: {
  text: string;
  revisedFrom: number | null;
  revision: number;
}) {
  const chars = Array.from(text);
  if (revisedFrom === null || revisedFrom >= chars.length) {
    return <span className="live-text-confirmed">{text}</span>;
  }
  return (
    <span className="live-text-confirmed">
      {chars.slice(0, revisedFrom).join("")}
      <span key={revision} className="live-text-revised">
        {chars.slice(revisedFrom).join("")}
      </span>
    </span>
  );
}

export const LiveTranscriptPanel: React.FC<LiveTranscriptPanelProps> = ({
  locale, snapshot, error, paused, model, startingDownload, onDownload, onOpenSettings,
}) => {
  const t = getMessages(locale);
  const live = t.liveRecording;
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const segments = snapshot?.segments ?? [];
  const active = snapshot?.active ?? null;
  const hasAnyText = segments.length > 0 || active !== null;
  const showTranscript = hasAnyText || snapshot?.status === "listening";
  const lines = React.useRef<HTMLOListElement>(null);
  React.useLayoutEffect(() => {
    const list = lines.current;
    const viewport = list?.parentElement;
    if (!list || !viewport) return;
    const observer = new ResizeObserver(() => {
      viewport.scrollTo({ top: viewport.scrollHeight });
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [showTranscript]);
  const downloading = startingDownload || model?.state === "downloading" || model?.state === "verifying";
  const statusKey = snapshot?.status ?? "listening";
  // While transcribing normally the transcript speaks for itself; only explain other states.
  const status = !isTauriRuntime()
    ? live.desktopOnly
    : statusKey === "listening"
      ? (paused ? live.paused : null)
      : live[statusKey];

  const ask = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!snapshot || !hasAnyText || !text || asking) return;
    setAsking(true);
    setAnswerError(null);
    setAnswer(null);
    setAsked(text);
    try {
      setAnswer(await desktopApi.askLiveRecording(snapshot.session_id, text, locale));
    } catch (err) {
      setAnswerError(String(err));
    } finally {
      setAsking(false);
    }
  };

  return (
    <section className="card stack panel-transition" aria-labelledby="live-transcript-title">
      <h3 id="live-transcript-title" className="card-title">
        <SymIcon name="mic" size="sm" className="sd-icon-primary" />
        {live.title}
      </h3>
      {status && <p className="muted" role="status">{status}</p>}
      {error && <p className="muted" role="alert">{live.transcriptionError} {error}</p>}
      {snapshot?.skipped_audio && <p className="muted">{live.skippedAudio}</p>}
      {snapshot?.status === "missing_runtime" && (
        <div><Button styleType="outlined" size="small" onClick={onOpenSettings}>{live.openSettings}</Button></div>
      )}
      {snapshot?.status === "missing_model" && (
        <div className="stack-xs">
          <div>
            <Button styleType="outlined" size="small" disabled={downloading}
              leftIcon={<SymIcon name="download" size="xs" />} onClick={onDownload}>
              {downloading ? t.onboarding.downloadsInProgress : live.downloadModel}
            </Button>
          </div>
          {downloading && <ProgressIndicator type="linear" size="small" className="sd-progress-full"
            value={startingDownload ? undefined : Math.round((model?.progress ?? 0) * 100)} max={100}
            aria-label={live.downloadModel} />}
        </div>
      )}
      {showTranscript && (
        <div className="card-subtle live-transcript-frame">
          <div className="live-transcript-viewport" onScroll={({ currentTarget }) =>
            currentTarget.classList.toggle("has-scrolled", currentTarget.scrollTop > 0)}>
            <ol ref={lines} className="stack-xs live-transcript-lines">
              {segments.map((segment, index) => (
                <li className="live-transcript-line" key={`${segment.start_ms}-${index}`}>
                  <span className="muted mono tabular-nums">{formatMsShort(segment.start_ms)}</span>
                  <span>{segment.text}</span>
                </li>
              ))}
              {active && (
                <li className="live-transcript-line" key={`active-${active.start_ms}`}>
                  <span className="muted mono tabular-nums">{formatMsShort(active.start_ms)}</span>
                  <span>
                    {active.confirmed && (
                      <ConfirmedText
                        text={active.confirmed}
                        revisedFrom={active.revised_from ?? null}
                        revision={active.revision ?? 0}
                      />
                    )}
                    {active.tentative && (
                      <span className="live-text-tentative">{active.tentative}</span>
                    )}
                  </span>
                </li>
              )}
            </ol>
          </div>
        </div>
      )}
      {isTauriRuntime() && (
        <div className="stack-sm">
          <form className="live-question-form" onSubmit={(event) => void ask(event)}>
            <TextField fullWidth value={question} onChange={(event) => setQuestion(event.target.value)}
              maxLength={1000} placeholder={live.questionPlaceholder} aria-label={live.questionPlaceholder} />
            <Button styleType="filled" size="medium" type="submit" disabled={!hasAnyText || !question.trim() || asking}
              leftIcon={<SymIcon name="chat-circle" size="sm" />}>
              {asking ? live.asking : live.ask}
            </Button>
          </form>
          {answerError && <p className="muted" role="alert">{live.answerError} {answerError}</p>}
          {answer && (
            <div className="card-subtle stack-xs" role="status">
              <strong>{asked}</strong>
              <p className="live-answer">{answer}</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
