import React, { useEffect, useRef, useState } from "react";
import { Button, ProgressIndicator } from "@serendie/ui";
import { CLOUD_PROVIDERS, type GenerationProgress, type TokenUsage } from "../api/client";
import { useFollowBottom } from "../hooks/useFollowBottom";
import { Locale, getMessages, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { SymIcon } from "./SerendieControls";
import { StreamedMarkdown } from "./StreamedMarkdown";

interface GenerationProgressCardProps {
  locale: Locale;
  progress: GenerationProgress | null;
  /** Known before the first backend event arrives so cloud APIs never show local-model loading copy. */
  isCloud?: boolean;
  providerName?: string;
  modelId?: string;
  /** The surrounding view already names the model. */
  hideModel?: boolean;
  onCancel?: () => void;
  cancelLabel?: string;
  /** Receives how much of the text is on screen, so the finished answer can continue from there. */
  revealed?: React.RefObject<number>;
}

const PROVIDER_DISPLAY: Record<string, string> = {
  gemini: "Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  cerebras: "Cerebras",
};

interface ProviderLabels {
  custom: string;
  cloud: string;
  local: string;
}

function formatProviderLabel(
  provider: string | undefined,
  isCloud: boolean | undefined,
  labels: ProviderLabels
): string {
  if (provider === "custom") return labels.custom;
  if (provider && PROVIDER_DISPLAY[provider]) return PROVIDER_DISPLAY[provider];
  if (isCloud) return labels.cloud;
  return labels.local;
}

/** "入力 1,234 / 出力 567 トークン", or null when the provider reported nothing. */
export function formatTokenUsage(usage: TokenUsage | null | undefined, locale: Locale): string | null {
  if (!usage) return null;
  return getMessages(locale)
    .generation.tokens.replace("{input}", usage.input_tokens.toLocaleString(locale))
    .replace("{output}", usage.output_tokens.toLocaleString(locale));
}

/** Counts up to `target` so growing token numbers are visible as motion. */
function useCountUp(target: number): number {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  useEffect(() => {
    const from = current.current;
    if (from === target) return;
    const show = (value: number) => {
      current.current = value;
      setShown(value);
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      show(target);
      return;
    }
    const started = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const p = Math.min(1, Math.max(0, (now - started) / 500));
      show(Math.round(from + (target - from) * (1 - (1 - p) ** 3)));
      if (p < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return shown;
}

interface ProcessStep {
  key: string;
  label: string;
  detail?: string;
}

/** Scrollable container that glides along with streamed text unless the user scrolls up. */
const FollowingStreamBox: React.FC<{
  className: string;
  label: string;
  children: React.ReactNode;
}> = ({ className, label, children }) => {
  const { viewportRef, contentRef, onScroll } = useFollowBottom<HTMLDivElement, HTMLDivElement>();
  return (
    <div className="progressive-blur-frame generation-stream-frame">
      <div ref={viewportRef} className={className} aria-label={label} aria-live="off" onScroll={onScroll}>
        <div ref={contentRef}>{children}</div>
      </div>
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
  hideModel = false,
  onCancel,
  cancelLabel,
  revealed,
}) => {
  const t = useMessages().generation;
  const { t: translate } = useTranslation();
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
  const providerLabel = formatProviderLabel(resolvedProvider, isCloud, {
    custom: translate("generation.providerCustom"),
    cloud: translate("generation.providerCloud"),
    local: translate("generation.providerLocal"),
  });

  const inputTokens = useCountUp(progress?.usage?.input_tokens ?? 0);
  const outputTokens = useCountUp(progress?.usage?.output_tokens ?? 0);
  const shownUsage = progress?.usage ? { input_tokens: inputTokens, output_tokens: outputTokens } : null;

  const stage = progress?.stage ?? "starting";
  const text = progress?.text ?? "";
  const thinking = progress?.thinking ?? "";
  const isThinkingNow = Boolean(thinking) && !text;

  // Accumulate only meaningful prior milestones (e.g., search hits, multi-part progress)
  // without repeating the currently displayed header stageLabel.
  useEffect(() => {
    if (!progress) return;
    let step: ProcessStep | null = null;
    if (progress.stage === "retrieved") {
      const count = progress.passage_count ?? 0;
      const srcs = progress.sources?.slice(0, 3) ?? [];
      const more = (progress.sources?.length ?? 0) > 3 ? "…" : "";
      step = {
        key: "retrieved",
        label: translate("generation.stages.retrieved", { count }),
        detail:
          srcs.length > 0
            ? translate("generation.sourcesSummary", { sources: `${srcs.join("、")}${more}` })
            : undefined,
      };
    } else if (progress.stage === "part") {
      step = {
        key: `part-${progress.part ?? 1}`,
        label: translate("generation.stagePart", {
          part: progress.part ?? 1,
          total: progress.total ?? 1,
        }),
      };
    } else if (progress.stage === "merge") {
      step = { key: "merge", label: t.stages.merge };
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
  }, [progress, t, translate]);

  // A lookup itself takes milliseconds: keep naming it for a moment so it can be read.
  const toolCount = progress?.tool_steps?.length ?? 0;
  const [showTool, setShowTool] = useState(false);
  useEffect(() => {
    if (toolCount === 0) return;
    setShowTool(true);
    const timer = window.setTimeout(() => setShowTool(false), 1200);
    return () => window.clearTimeout(timer);
  }, [toolCount]);
  const currentTool = progress?.tool_steps?.[toolCount - 1]?.tool;

  const stageLabel = (() => {
    if (stage === "rate_wait") return t.stages.rate_wait;
    if (currentTool && !text && (showTool || stage === "tool")) {
      return (t.toolsRunning as Record<string, string>)[currentTool] ?? t.stages.tool;
    }
    if (isThinkingNow || (stage === "answer" && !text)) return t.stages.thinking;
    if (stage === "starting") {
      return isCloud
        ? translate("generation.stages.startingCloud", { provider: providerLabel })
        : t.stages.starting;
    }
    if (stage === "retrieved") {
      return translate("generation.stages.retrieved", { count: progress?.passage_count ?? 0 });
    }
    if (stage === "part") {
      return translate("generation.stagePart", {
        part: progress?.part ?? 1,
        total: progress?.total ?? 1,
      });
    }
    return (t.stages as Record<string, string>)[stage] ?? t.stages.generate;
  })();

  const toolLabel = (tool: string) => (t.tools as Record<string, string>)[tool] ?? tool;
  const toolSteps: ProcessStep[] = (progress?.tool_steps ?? []).map((s, i) => ({
    key: `tool-${i}`,
    label: toolLabel(s.tool),
    detail: s.detail ?? undefined,
  }));
  const visibleSteps = [...toolSteps, ...steps].filter((s) => s.label !== stageLabel);
  const showLocalWaitingHint = !isCloud && !text && !thinking;
  const determinate =
    stage === "part" && progress?.total
      ? Math.round(((progress.part ?? 1) - 1) / progress.total * 100)
      : undefined;

  return (
    <div className="generation-card stack-xs panel-transition" role="status" aria-live="polite">
      <div className="row-between">
        <span className="row generation-stage">
          <SymIcon name="sparkles" size="xs" className="sd-icon-primary generation-pulse" />
          {/* Keyed so each new status slides in. */}
          <span key={stageLabel} className="generation-stage-enter">
            <span className="text-strong generation-shimmer">{stageLabel}</span>
          </span>
          {resolvedModelId && !hideModel && <span className="muted mono">{resolvedModelId}</span>}
        </span>
        <div className="row">
          <span className="muted mono tabular-nums" aria-live="off">
            {[
              stage === "rate_wait" && t.waitRemaining.replace("{s}", String(progress?.wait_seconds ?? 0)),
              t.elapsed.replace("{s}", String(elapsed)), formatTokenUsage(shownUsage, locale)]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {onCancel && (
            <Button
              type="button"
              styleType="outlined"
              size="small"
              leftIcon={<SymIcon name="stop" size="xs" />}
              onClick={onCancel}
            >
              {cancelLabel ?? translate("common.stop")}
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

      {visibleSteps.length > 0 && (
        <ul className="generation-steps" aria-label={t.processSteps}>
          {visibleSteps.map((s) => (
            <li key={s.key} className="generation-step">
              <SymIcon name="check-circle" size="xs" className="sd-icon-positive" />
              <span>{s.label}</span>
              {s.detail && <span className="muted"> — {s.detail}</span>}
            </li>
          ))}
        </ul>
      )}

      {showLocalWaitingHint && <div className="muted">{t.waitingLocal}</div>}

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
        >
          <StreamedMarkdown markdown={text} revealed={revealed} cursor />
        </FollowingStreamBox>
      )}
    </div>
  );
};
