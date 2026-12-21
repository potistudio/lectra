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
  // Not rendered until its turn, so a waiting character never reserves blank space in the line.
  // The delay is fixed at mount; the fade itself runs when the span is inserted.
  const [shown, setShown] = useState(delayMs <= 0);
  const [delay] = useState(delayMs);
  React.useEffect(() => {
    if (shown) return;
    const timer = window.setTimeout(() => setShown(true), delay);
    return () => window.clearTimeout(timer);
  }, [shown, delay]);
  if (!shown) return null;
  return <span className={`live-char ${confirmed ? "is-confirmed" : "is-tentative"}`}>{ch}</span>;
}

interface RevealState {
  chars: string[];
  /** Stable identity per character, so unchanged characters keep their DOM node. */
  ids: number[];
  nextId: number;
  /** When the next new character may start fading in (performance.now() clock). */
  revealAt: number;
  changedAt: number;
  /** Smoothed time between text updates. */
  windowMs: number;
}

/** Above this many DP cells the changed middle is treated as fully new (keeps updates cheap). */
const MAX_ALIGN_CELLS = 40_000;

/**
 * Carry character identities from the previous text to the next one: common prefix and suffix
 * keep theirs, and the changed middle is aligned by longest common subsequence, so a word the
 * model rewrites early in a long line does not re-create (and re-fade) everything after it.
 */
function alignIds(prev: RevealState, chars: string[]): { ids: number[]; fresh: boolean[]; nextId: number } {
  const old = prev.chars;
  let head = 0;
  while (head < old.length && head < chars.length && old[head] === chars[head]) head += 1;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < chars.length - head &&
    old[old.length - 1 - tail] === chars[chars.length - 1 - tail]
  ) {
    tail += 1;
  }
  const a = old.slice(head, old.length - tail);
  const b = chars.slice(head, chars.length - tail);
  // matchOf[j] = index in `a` matched to b[j], or -1.
  const matchOf = new Array<number>(b.length).fill(-1);
  if (a.length > 0 && b.length > 0 && a.length * b.length <= MAX_ALIGN_CELLS) {
    const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let x = a.length - 1; x >= 0; x -= 1) {
      for (let y = b.length - 1; y >= 0; y -= 1) {
        lcs[x][y] = a[x] === b[y] ? lcs[x + 1][y + 1] + 1 : Math.max(lcs[x + 1][y], lcs[x][y + 1]);
      }
    }
    let x = 0;
    let y = 0;
    while (x < a.length && y < b.length) {
      if (a[x] === b[y]) {
        matchOf[y] = x;
        x += 1;
        y += 1;
      } else if (lcs[x + 1][y] >= lcs[x][y + 1]) {
        x += 1;
      } else {
        y += 1;
      }
    }
  }
  let nextId = prev.nextId;
  const ids: number[] = [];
  const fresh: boolean[] = [];
  chars.forEach((_, i) => {
    if (i < head) {
      ids.push(prev.ids[i]);
      fresh.push(false);
    } else if (i >= chars.length - tail) {
      ids.push(prev.ids[old.length - (chars.length - i)]);
      fresh.push(false);
    } else if (matchOf[i - head] >= 0) {
      ids.push(prev.ids[head + matchOf[i - head]]);
      fresh.push(false);
    } else {
      ids.push(nextId);
      nextId += 1;
      fresh.push(true);
    }
  });
  return { ids, fresh, nextId };
}

/**
 * Live text rendered per character. Text arrives in batches every poll; instead of showing a
 * batch at once and then pausing, its new characters are spread evenly over the time until the
 * next batch is expected, in order, so the text flows at a steady pace. Characters that did not
 * change keep their node (and stay visible) even when earlier text is rewritten. Tentative
 * characters ease to the confirmed color when promoted.
 */
function FlowingText({ text, confirmedChars }: { text: string; confirmedChars: number }) {
  const chars = Array.from(text);
  const state = React.useRef<RevealState>({
    chars: [],
    ids: [],
    nextId: 0,
    revealAt: 0,
    changedAt: 0,
    windowMs: 350,
  });
  const prev = state.current;
  // Render stays pure (StrictMode renders twice): compute here, commit in the effect below.
  const { ids, fresh, nextId } = alignIds(prev, chars);
  const freshCount = fresh.filter(Boolean).length;
  const delays = new Map<number, number>();
  let next: RevealState = { ...prev, chars, ids, nextId };
  if (freshCount > 0) {
    const now = performance.now();
    const gap = prev.changedAt ? now - prev.changedAt : prev.windowMs;
    const windowMs = Math.min(
      MAX_REVEAL_WINDOW_MS,
      Math.max(MIN_REVEAL_WINDOW_MS, prev.windowMs * 0.6 + gap * 0.4)
    );
    const step = windowMs / freshCount;
    let at = Math.max(now, Math.min(prev.revealAt, now + MAX_REVEAL_LAG_MS));
    fresh.forEach((isFresh, i) => {
      if (!isFresh) return;
      delays.set(ids[i], at - now);
      at += step;
    });
    next = { chars, ids, nextId, revealAt: at, changedAt: now, windowMs };
  }
  React.useEffect(() => {
    state.current = next;
  });
  return (
    <span>
      {chars.map((ch, i) => (
        <FlowChar
          key={ids[i]}
          ch={ch}
          confirmed={i < confirmedChars}
          delayMs={delays.get(ids[i]) ?? 0}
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
