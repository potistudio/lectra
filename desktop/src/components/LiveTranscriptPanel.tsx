import React, { useState } from "react";
import { formatMsShort } from "@lectra/schema";
import { Button, ProgressIndicator, ProgressIndicatorIndeterminate, TextField } from "@serendie/ui";
import { LiveTranscriptSnapshot, ModelItem, desktopApi, isTauriRuntime } from "../api/client";
import { Locale, useMessages } from "../i18n";
import { SymIcon } from "./SerendieControls";
import type { useLiveAsk } from "../hooks/useLiveAsk";
import { formatTokenUsage, GenerationProgressCard } from "./GenerationProgressCard";
import { SummaryMarkdown } from "./SummaryMarkdown";

interface LiveTranscriptPanelProps {
  chat: ReturnType<typeof useLiveAsk>;
  locale: Locale;
  snapshot: LiveTranscriptSnapshot | null;
  error: string | null;
  paused: boolean;
  model?: ModelItem;
  startingDownload: boolean;
  onDownload: () => void;
  onCancelDownload: () => void;
  onOpenSettings: () => void;
}

/** Clamp for the measured gap between text updates, over which a batch of new text is spread. */
const MIN_REVEAL_WINDOW_MS = 120;
const MAX_REVEAL_WINDOW_MS = 700;
/** Most a character may wait behind earlier ones before the queue is caught up. */
const MAX_REVEAL_LAG_MS = 500;

/** How long a removed character takes to fade and close its gap (matches --lectra-motion-slow). */
const EXIT_MS = 300;

function FlowChar({ ch, confirmed, delayMs, leaving }: {
  ch: string; confirmed: boolean; delayMs: number; leaving: boolean;
}) {
  // Not rendered until its turn, so a waiting character never reserves blank space in the line.
  // The delay is fixed at mount; the fade itself runs when the span is inserted.
  const [shown, setShown] = useState(delayMs <= 0);
  const [delay] = useState(delayMs);
  React.useEffect(() => {
    if (shown) return;
    const timer = window.setTimeout(() => setShown(true), delay);
    return () => window.clearTimeout(timer);
  }, [shown, delay]);
  if (!shown && !leaving) return null;
  const tone = confirmed ? "is-confirmed" : "is-tentative";
  return <span className={`live-char ${tone}${leaving ? " is-leaving" : ""}`}>{ch}</span>;
}

/** One rendered character: a current one (`until` null) or a removed one still closing. */
interface RenderedChar {
  id: number;
  ch: string;
  confirmed: boolean;
  until: number | null;
}

interface RevealState {
  chars: string[];
  /** Stable identity per character, so unchanged characters keep their DOM node. */
  ids: number[];
  confirmedChars: number;
  /** When each current character starts (or started) to show (performance.now() clock). */
  showAt: Map<number, number>;
  /** Current and leaving characters in display order. */
  rendered: RenderedChar[];
  nextId: number;
  /** When the next new character may start fading in. */
  revealAt: number;
  changedAt: number;
  /** Smoothed time between text updates. */
  windowMs: number;
}

/** Above this many DP cells the changed middle is treated as fully new (keeps updates cheap). */
const MAX_ALIGN_CELLS = 40_000;

/** Edit script from the old characters to the new: keep, delete (old index) or insert (new index). */
type AlignOp = { kind: "keep"; from: number; to: number } | { kind: "del"; from: number } | { kind: "ins"; to: number };

/**
 * Align the previous text with the next one: common prefix and suffix are kept, and the changed
 * middle is aligned by longest common subsequence, so a word the model rewrites early in a long
 * line does not re-create (and re-fade) everything after it.
 */
function alignChars(old: string[], chars: string[]): AlignOp[] {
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
  const ops: AlignOp[] = [];
  for (let i = 0; i < head; i += 1) ops.push({ kind: "keep", from: i, to: i });
  const aEnd = old.length - tail;
  const bEnd = chars.length - tail;
  const a = old.slice(head, aEnd);
  const b = chars.slice(head, bEnd);
  let x = 0;
  let y = 0;
  if (a.length > 0 && b.length > 0 && a.length * b.length <= MAX_ALIGN_CELLS) {
    const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    while (x < a.length && y < b.length) {
      if (a[x] === b[y]) {
        ops.push({ kind: "keep", from: head + x, to: head + y });
        x += 1;
        y += 1;
      } else if (lcs[x + 1][y] >= lcs[x][y + 1]) {
        ops.push({ kind: "del", from: head + x });
        x += 1;
      } else {
        ops.push({ kind: "ins", to: head + y });
        y += 1;
      }
    }
  }
  for (; x < a.length; x += 1) ops.push({ kind: "del", from: head + x });
  for (; y < b.length; y += 1) ops.push({ kind: "ins", to: head + y });
  for (let i = 0; i < tail; i += 1) ops.push({ kind: "keep", from: aEnd + i, to: bEnd + i });
  return ops;
}

/**
 * Live text rendered per character. Text arrives in batches every poll; instead of showing a
 * batch at once and then pausing, its new characters are spread evenly over the time until the
 * next batch is expected, in order, so the text flows at a steady pace. Characters that did not
 * change keep their node (and stay visible) even when earlier text is rewritten; removed ones
 * fade out while their gap closes. Tentative characters ease to the confirmed color when promoted.
 */
function FlowingText({ text, confirmedChars }: { text: string; confirmedChars: number }) {
  const chars = Array.from(text);
  const state = React.useRef<RevealState>({
    chars: [],
    ids: [],
    confirmedChars: 0,
    showAt: new Map(),
    rendered: [],
    nextId: 0,
    revealAt: 0,
    changedAt: 0,
    windowMs: 350,
  });
  const [, setTick] = useState(0);
  const prev = state.current;
  const now = performance.now();
  // Render stays pure (StrictMode renders twice): compute here, commit in the effect below.
  const ops = alignChars(prev.chars, chars);
  let nextId = prev.nextId;
  const ids = new Array<number>(chars.length);
  for (const op of ops) {
    if (op.kind === "keep") ids[op.to] = prev.ids[op.from];
    else if (op.kind === "ins") ids[op.to] = nextId++;
  }
  const freshCount = nextId - prev.nextId;
  let { revealAt, changedAt, windowMs } = prev;
  const showAt = new Map<number, number>();
  const delays = new Map<number, number>();
  if (freshCount > 0) {
    const gap = changedAt ? now - changedAt : windowMs;
    windowMs = Math.min(MAX_REVEAL_WINDOW_MS, Math.max(MIN_REVEAL_WINDOW_MS, windowMs * 0.6 + gap * 0.4));
    const step = windowMs / freshCount;
    let at = Math.max(now, Math.min(revealAt, now + MAX_REVEAL_LAG_MS));
    for (const op of ops) {
      if (op.kind !== "ins") continue;
      delays.set(ids[op.to], at - now);
      showAt.set(ids[op.to], at);
      at += step;
    }
    revealAt = at;
    changedAt = now;
  }
  // Leaving characters sit in the gap before the current character that followed them.
  const gaps: RenderedChar[][] = Array.from({ length: prev.chars.length + 1 }, () => []);
  let k = 0;
  for (const item of prev.rendered) {
    if (item.until === null) k += 1;
    else if (item.until > now) gaps[k].push(item);
  }
  const rendered: RenderedChar[] = [];
  const flush = (gap: number) => {
    rendered.push(...gaps[gap]);
    gaps[gap] = [];
  };
  for (const op of ops) {
    if (op.kind === "ins") {
      rendered.push({ id: ids[op.to], ch: chars[op.to], confirmed: op.to < confirmedChars, until: null });
      continue;
    }
    flush(op.from);
    const id = prev.ids[op.from];
    if (op.kind === "keep") {
      showAt.set(id, prev.showAt.get(id) ?? now);
      rendered.push({ id, ch: chars[op.to], confirmed: op.to < confirmedChars, until: null });
    } else if ((prev.showAt.get(id) ?? now) <= now) {
      // Only characters that were already visible animate out; never-shown ones just go.
      rendered.push({ id, ch: prev.chars[op.from], confirmed: op.from < prev.confirmedChars, until: now + EXIT_MS });
    }
  }
  flush(prev.chars.length);
  const next: RevealState = { chars, ids, confirmedChars, showAt, rendered, nextId, revealAt, changedAt, windowMs };
  const nextExpiry = rendered.reduce((min, item) => (item.until === null ? min : Math.min(min, item.until)), Infinity);
  React.useEffect(() => {
    state.current = next;
  });
  React.useEffect(() => {
    if (nextExpiry === Infinity) return;
    const timer = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, nextExpiry - performance.now()) + 16);
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);
  return (
    <span>
      {rendered.map((item) => (
        <FlowChar
          key={item.id}
          ch={item.ch}
          confirmed={item.confirmed}
          delayMs={delays.get(item.id) ?? 0}
          leaving={item.until !== null}
        />
      ))}
    </span>
  );
}

export const LiveTranscriptPanel: React.FC<LiveTranscriptPanelProps> = ({
  locale, snapshot, error, paused, model, startingDownload, onDownload, onCancelDownload, onOpenSettings, chat,
}) => {
  const t = useMessages();
  const live = t.liveRecording;
  const { turns, progress: answerProgress, asking, ask, cancel } = chat;
  const [question, setQuestion] = useState("");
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
  const progress = Math.round((model?.progress ?? 0) * 100);
  const downloading = startingDownload || model?.state === "downloading" || model?.state === "verifying";
  const statusKey = snapshot?.status ?? "listening";
  // While transcribing normally the transcript speaks for itself; only explain other states.
  const status = !isTauriRuntime()
    ? live.desktopOnly
    : statusKey === "listening"
      ? (paused ? live.paused : null)
      : live[statusKey];

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!hasAnyText || !text || asking) return;
    setQuestion("");
    void ask(text);
  };

  const answers = React.useRef<HTMLDivElement>(null);
  // A new question is brought into view; the answer then reads from its start.
  React.useEffect(() => {
    answers.current?.lastElementChild?.scrollIntoView({ block: "nearest" });
  }, [turns.length]);

  return (
    <section className="card stack panel-transition" aria-labelledby="live-transcript-title">
      <h3 id="live-transcript-title" className="card-title">
        <SymIcon name="mic" size="sm" className="sd-icon-primary" />
        {live.title}
      </h3>
      {status && <p className="muted" role="status">{status}</p>}
      {error && <p className="muted" role="alert">{live.transcriptionError} {error}</p>}
      {snapshot?.status === "missing_runtime" && (
        <div><Button styleType="outlined" size="small" onClick={onOpenSettings}>{live.openSettings}</Button></div>
      )}
      {snapshot?.status === "missing_model" && (
        <div className="stack-xs">
          <div className="row">
            <Button styleType="outlined" size="small" disabled={downloading}
              leftIcon={<SymIcon name="download" size="xs" />} onClick={onDownload}>
              {downloading ? t.onboarding.downloadsInProgress : live.downloadModel}
            </Button>
            {downloading && (
              <Button styleType="ghost" size="small" onClick={onCancelDownload}>{t.common.cancel}</Button>
            )}
          </div>
          {/* No percentage exists while the runtime is prepared, before the model's own download. */}
          {downloading && (progress > 0 ? (
            <ProgressIndicator type="linear" size="small" className="sd-progress-full"
              value={progress} max={100} aria-label={live.downloadModel} />
          ) : (
            <>
              <ProgressIndicatorIndeterminate type="linear" size="small" className="sd-progress-full"
                aria-label={live.downloadModel} />
              <div className="muted" role="status">{live.preparing}</div>
            </>
          ))}
        </div>
      )}
      {showTranscript && (
        <div className="card-subtle progressive-blur-frame live-transcript-frame">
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
          {turns.length > 0 && (
            <div className="stack-sm live-answers" ref={answers}>
              {turns.map((turn) => (
                <div className="card-subtle stack-xs" key={turn.id}>
                  <strong className="live-question">{turn.question}</strong>
                  {turn.result ? (
                    <>
                      {turn.result.search_only && <p className="muted">{live.searchOnly}</p>}
                      <SummaryMarkdown markdown={turn.result.answer} headerTitle="" templateId="" />
                      {turn.result.citations.length > 0 && (
                        <div className="row">
                          <span className="muted">{t.chat.citationsLabel}:</span>
                          {turn.result.citations.map((ms) => (
                            <span key={ms} className="ts-chip ts-chip-compact ts-chip-static mono tabular-nums">
                              {formatMsShort(ms)}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="muted mono tabular-nums">{formatTokenUsage(turn.result.usage, locale)}</div>
                    </>
                  ) : turn.cancelled ? (
                    <p className="muted">{t.chat.cancelled}</p>
                  ) : turn.error ? (
                    <p className="muted" role="alert">{live.answerError} {turn.error}</p>
                  ) : (
                    <GenerationProgressCard locale={locale} progress={answerProgress} onCancel={cancel} />
                  )}
                </div>
              ))}
            </div>
          )}
          <form className="live-question-form" onSubmit={submit}>
            <TextField fullWidth value={question} onChange={(event) => setQuestion(event.target.value)}
              maxLength={1000} placeholder={live.questionPlaceholder} aria-label={live.questionPlaceholder} />
            <Button styleType="filled" size="medium" type="submit" disabled={!hasAnyText || !question.trim() || asking}
              leftIcon={<SymIcon name="chat-circle" size="sm" />}>
              {asking ? live.asking : live.ask}
            </Button>
          </form>
        </div>
      )}
    </section>
  );
};
