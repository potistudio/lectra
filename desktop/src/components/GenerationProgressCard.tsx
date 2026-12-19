import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, ProgressIndicator } from "@serendie/ui";
import { CLOUD_PROVIDERS, type GenerationProgress } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { SymIcon } from "./SerendieControls";
import { SummaryMarkdown } from "./SummaryMarkdown";

interface GenerationProgressCardProps {
  locale: Locale;
  progress: GenerationProgress | null;
  /** Known before the first backend event arrives so cloud APIs never show local-model loading copy. */
  isCloud?: boolean;
  providerName?: string;
  modelId?: string;
  onCancel?: () => void;
  cancelLabel?: string;
}

const PROVIDER_DISPLAY: Record<string, string> = {
  gemini: "Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
};

function formatProviderLabel(provider?: string, isCloud?: boolean, locale?: Locale): string {
  if (provider && PROVIDER_DISPLAY[provider]) return PROVIDER_DISPLAY[provider];
  if (isCloud) return locale === "ja" ? "クラウド API" : "Cloud API";
  return locale === "ja" ? "ローカル AI" : "Local AI";
}

interface ProcessStep {
  key: string;
  label: string;
  detail?: string;
}

/** Scrollable container that stays pinned to the newest streamed text unless the user scrolls up. */
const FollowingStreamBox: React.FC<{
  className: string;
  label: string;
  watch: string;
  children: React.ReactNode;
}> = ({ className, label, watch, children }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [watch]);
  return (
    <div
      ref={ref}
      className={className}
      aria-label={label}
      aria-live="off"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {children}
    </div>
  );
};

/**
 * Shows live AI generation status: process steps (retrieval / connection / thinking / streaming),
 * provider-accurate waiting message, collapsible thinking trace, and real-time streamed Markdown.
 */
export const GenerationProgressCard: React.FC<GenerationProgressCardProps> = ({
  locale,
  progress,
  isCloud: defaultIsCloud = false,
  providerName: defaultProvider,
  modelId: defaultModelId,
  onCancel,
  cancelLabel,
}) => {
  const t = getMessages(locale).generation;
  const [elapsed, setElapsed] = useState(0);
  const [showThinking, setShowThinking] = useState(true);
  const [steps, setSteps] = useState<ProcessStep[]>([]);

  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const resolvedProvider = progress?.provider || defaultProvider;
  const isCloud =
    progress?.is_cloud ??
    (resolvedProvider ? (CLOUD_PROVIDERS as string[]).includes(resolvedProvider) : defaultIsCloud);
  const resolvedModelId = progress?.model_id || defaultModelId;
  const providerLabel = formatProviderLabel(resolvedProvider, isCloud, locale);

  const stage = progress?.stage ?? "starting";
  const text = progress?.text ?? "";
  const thinking = progress?.thinking ?? "";
  const isThinkingNow = Boolean(thinking) && !text;

  // Accumulate distinct process steps so the user can see what happened up to this point.
  useEffect(() => {
    if (!progress) return;
    let step: ProcessStep | null = null;
    if (progress.stage === "searching") {
      step = { key: "searching", label: t.stages.searching };
    } else if (progress.stage === "retrieved") {
      const count = progress.passage_count ?? 0;
      const srcs = progress.sources?.slice(0, 3) ?? [];
      const more = (progress.sources?.length ?? 0) > 3 ? "…" : "";
      step = {
        key: "retrieved",
        label: t.stages.retrieved.replace("{count}", String(count)),
        detail: srcs.length > 0 ? t.sourcesSummary.replace("{sources}", `${srcs.join("、")}${more}`) : undefined,
      };
    } else if (progress.stage === "starting") {
      const lbl = isCloud
        ? t.stages.startingCloud.replace("{provider}", providerLabel)
        : t.stages.starting;
      step = {
        key: "starting",
        label: resolvedModelId ? `${lbl} (${resolvedModelId})` : lbl,
      };
    } else if (progress.stage === "part") {
      step = {
        key: `part-${progress.part ?? 1}`,
        label: t.stagePart
          .replace("{part}", String(progress.part ?? 1))
          .replace("{total}", String(progress.total ?? 1)),
      };
    } else if (progress.stage === "merge") {
      step = { key: "merge", label: t.stages.merge };
    } else if (progress.thinking && !progress.text) {
      step = { key: "thinking", label: t.stages.thinking };
    } else if (progress.text) {
      step = {
        key: "streaming",
        label: progress.stage === "answer" ? t.stages.answer : t.stages.generate,
      };
    }
    if (!step) return;
    setSteps((prev) => {
      const idx = prev.findIndex((s) => s.key === step!.key);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = step!;
        return next;
      }
      return [...prev, step!];
    });
  }, [progress, isCloud, providerLabel, resolvedModelId, t]);

  const stageLabel = (() => {
    if (isThinkingNow) return t.stages.thinking;
    if (stage === "starting") {
      return isCloud
        ? t.stages.startingCloud.replace("{provider}", providerLabel)
        : t.stages.starting;
    }
    if (stage === "retrieved") {
      return t.stages.retrieved.replace("{count}", String(progress?.passage_count ?? 0));
    }
    if (stage === "part") {
      return t.stagePart
        .replace("{part}", String(progress?.part ?? 1))
        .replace("{total}", String(progress?.total ?? 1));
    }
    return (t.stages as Record<string, string>)[stage] ?? t.stages.generate;
  })();

  const waiting = !text && !thinking;
  const waitingCopy = isCloud
    ? t.waitingCloud.replace("{provider}", providerLabel)
    : t.waitingLocal;
  const determinate =
    stage === "part" && progress?.total
      ? Math.round(((progress.part ?? 1) - 1) / progress.total * 100)
      : undefined;

  return (
    <div className="generation-card stack-xs panel-transition" role="status" aria-live="polite">
      <div className="row-between">
        <span className="row generation-stage">
          <SymIcon name="sparkles" size="xs" className="sd-icon-primary generation-pulse" />
          <span className="text-strong">{stageLabel}</span>
          {resolvedModelId && <span className="muted mono">{resolvedModelId}</span>}
        </span>
        <div className="row">
          <span className="muted mono tabular-nums">{t.elapsed.replace("{s}", String(elapsed))}</span>
          {onCancel && (
            <Button
              type="button"
              styleType="outlined"
              size="small"
              leftIcon={<SymIcon name="stop" size="xs" />}
              onClick={onCancel}
            >
              {cancelLabel ?? (locale === "ja" ? "停止" : "Stop")}
            </Button>
          )}
        </div>
      </div>
      <ProgressIndicator
        type="linear"
        size="small"
        className="sd-progress-full"
        value={determinate}
        max={100}
        aria-label={stageLabel}
      />

      {steps.length > 0 && (
        <ul className="generation-steps" aria-label={t.processSteps}>
          {steps.map((s, idx) => {
            const isCurrent = idx === steps.length - 1;
            return (
              <li key={s.key} className={`generation-step${isCurrent ? " is-current" : ""}`}>
                <SymIcon
                  name={isCurrent ? "sparkles" : "check-circle"}
                  size="xs"
                  className={isCurrent ? "sd-icon-primary" : "sd-icon-positive"}
                />
                <span>{s.label}</span>
                {s.detail && <span className="muted"> — {s.detail}</span>}
              </li>
            );
          })}
        </ul>
      )}

      {waiting && <div className="muted">{waitingCopy}</div>}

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
            <FollowingStreamBox
              className="generation-preview generation-thinking"
              label={t.thinking}
              watch={thinking}
            >
              <pre className="generation-thinking-pre">{thinking}</pre>
            </FollowingStreamBox>
          )}
        </div>
      )}

      {text && (
        <FollowingStreamBox
          className="generation-stream-markdown"
          label={t.output}
          watch={text}
        >
          <SummaryMarkdown markdown={text} headerTitle="" templateId="" />
          <span className="generation-stream-cursor" aria-hidden="true" />
        </FollowingStreamBox>
      )}
    </div>
  );
};
