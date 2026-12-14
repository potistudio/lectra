import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ProgressIndicator } from "@serendie/ui";
import type { GenerationProgress } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SymIcon } from "./SerendieControls";

interface GenerationProgressCardProps {
  locale: Locale;
  progress: GenerationProgress | null;
}

/** Scrollable preview that stays pinned to the newest text unless the user scrolls up. */
const FollowingPreview: React.FC<{ text: string; className: string; label: string }> = ({
  text,
  className,
  label,
}) => {
  const ref = useRef<HTMLPreElement | null>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      className={className}
      aria-label={label}
      aria-live="off"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {text}
    </pre>
  );
};

/**
 * Shows that an AI generation is alive: current stage, elapsed time, the text generated so far
 * and (collapsible) the model's thinking, streamed from the local worker.
 */
export const GenerationProgressCard: React.FC<GenerationProgressCardProps> = ({ locale, progress }) => {
  const t = getMessages(locale).generation;
  const [elapsed, setElapsed] = useState(0);
  const [showThinking, setShowThinking] = useState(true);

  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const stage = progress?.stage ?? "starting";
  const stageLabel =
    stage === "part"
      ? t.stagePart.replace("{part}", String(progress?.part ?? 1)).replace("{total}", String(progress?.total ?? 1))
      : (t.stages as Record<string, string>)[stage] ?? t.stages.generate;
  const text = progress?.text ?? "";
  const thinking = progress?.thinking ?? "";
  const waiting = !text && !thinking;
  const determinate = stage === "part" && progress?.total ? Math.round(((progress.part ?? 1) - 1) / progress.total * 100) : undefined;

  return (
    <div className="generation-card stack-xs panel-transition" role="status" aria-live="polite">
      <div className="row-between">
        <span className="row generation-stage">
          <SymIcon name="sparkles" size="xs" className="sd-icon-primary generation-pulse" />
          <span className="text-strong">{stageLabel}</span>
        </span>
        <span className="muted mono tabular-nums">{t.elapsed.replace("{s}", String(elapsed))}</span>
      </div>
      <ProgressIndicator
        type="linear"
        size="small"
        className="sd-progress-full"
        value={determinate}
        max={100}
        aria-label={stageLabel}
      />
      {waiting && <div className="muted">{t.waiting}</div>}
      {thinking && (
        <div className="stack-xs">
          <button
            type="button"
            className="summary-evidence-toggle"
            aria-expanded={showThinking}
            onClick={() => setShowThinking((v) => !v)}
          >
            <SymIcon name="brain" size="xs" />
            <span>{t.thinking}</span>
            <SymIcon name={showThinking ? "chevron-up" : "chevron-down"} size="xs" />
          </button>
          {showThinking && (
            <FollowingPreview text={thinking} className="generation-preview generation-thinking" label={t.thinking} />
          )}
        </div>
      )}
      {text && <FollowingPreview text={text} className="generation-preview" label={t.output} />}
    </div>
  );
};
