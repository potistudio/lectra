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

/** Clamp for the measured gap between text updates, over which a batch of new text is spread. */
const MIN_REVEAL_WINDOW_MS = 120;
const MAX_REVEAL_WINDOW_MS = 700;
/** Most a character may wait behind earlier ones before the queue is caught up. */
const MAX_REVEAL_LAG_MS = 500;

function FlowChar({ ch, confirmed, delayMs }: { ch: string; confirmed: boolean; delayMs: number }) {
  // Fixed at mount: changing animation-delay later would restart a finished fade.
  const [delay] = useState(delayMs);
  return (
    <span
      className={`live-char ${confirmed ? "is-confirmed" : "is-tentative"}`}
      style={{ animationDelay: `${Math.round(delay)}ms` }}
    >
      {ch}
    </span>
  );
}

interface RevealState {
  chars: string[];
  /** When the next new character may start fading in (performance.now() clock). */
  revealAt: number;
  changedAt: number;
  /** Smoothed time between text updates. */
  windowMs: number;
}

/**
 * Live text rendered per character. Text arrives in batches every poll; instead of showing a
 * batch at once and then pausing, its new characters are spread evenly over the time until the
 * next batch is expected, in order, so the text flows at a steady pace. Tentative characters
 * ease to the confirmed color when promoted.
 */
function FlowingText({ text, confirmedChars }: { text: string; confirmedChars: number }) {
  const chars = Array.from(text);
  const state = React.useRef<RevealState>({ chars: [], revealAt: 0, changedAt: 0, windowMs: 350 });
  const prev = state.current;
  let unchanged = 0;
  while (
    unchanged < chars.length &&
    unchanged < prev.chars.length &&
    chars[unchanged] === prev.chars[unchanged]
  ) {
    unchanged += 1;
  }
  // Render stays pure (StrictMode renders twice): compute here, commit in the effect below.
  const fresh = chars.length - unchanged;
  const delays: number[] = [];
  let next: RevealState = { ...prev, chars };
  if (fresh > 0) {
    const now = performance.now();
    const gap = prev.changedAt ? now - prev.changedAt : prev.windowMs;
    const windowMs = Math.min(
      MAX_REVEAL_WINDOW_MS,
      Math.max(MIN_REVEAL_WINDOW_MS, prev.windowMs * 0.6 + gap * 0.4)
    );
    const step = windowMs / fresh;
    let at = Math.max(now, Math.min(prev.revealAt, now + MAX_REVEAL_LAG_MS));
    for (let i = 0; i < fresh; i += 1) {
      delays.push(at - now);
      at += step;
    }
    next = { chars, revealAt: at, changedAt: now, windowMs };
  }
  React.useEffect(() => {
    state.current = next;
  });
  return (
    <span>
      {chars.map((ch, i) => (
        <FlowChar
          key={`${i}:${ch}`}
          ch={ch}
          confirmed={i < confirmedChars}
          delayMs={i < unchanged ? 0 : delays[i - unchanged]}
        />
      ))}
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
  // Keys by start time (not list index), so trimming old lines keeps DOM nodes, and the active
  // line keeps its node when it is committed with the same start time.
  const lineKey = (startMs: number, seen: Map<number, number>) => {
    const n = seen.get(startMs) ?? 0;
    seen.set(startMs, n + 1);
    return `${startMs}-${n}`;
  };
  const seenStarts = new Map<number, number>();
  const lineKeys = segments.map((segment) => lineKey(segment.start_ms, seenStarts));
  const activeKey = active ? lineKey(active.start_ms, seenStarts) : "";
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
              {[
                ...segments.map((segment, index) => (
                  <li className="live-transcript-line" key={lineKeys[index]}>
                    <span className="muted mono tabular-nums">{formatMsShort(segment.start_ms)}</span>
                    {/* The newest line keeps its per-character spans so finishing it doesn't snap. */}
                    {index === segments.length - 1 ? (
                      <FlowingText text={segment.text} confirmedChars={Infinity} />
                    ) : (
                      <span>{segment.text}</span>
                    )}
                  </li>
                )),
                // Same array as the committed lines, so the active line keeps its node on commit.
                active && (
                  <li className="live-transcript-line" key={activeKey}>
                    <span className="muted mono tabular-nums">{formatMsShort(active.start_ms)}</span>
                    <FlowingText
                      text={active.confirmed + active.tentative}
                      confirmedChars={Array.from(active.confirmed).length}
                    />
                  </li>
                ),
              ]}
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
