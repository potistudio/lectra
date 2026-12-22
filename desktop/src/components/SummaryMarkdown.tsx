import React, { useMemo } from "react";
import { Citation, formatMsShort } from "@lectra/schema";

function normalizeHeading(text: string): string {
  return text.normalize("NFKC").replace(/:\s*$/, "").trim().toLowerCase();
}

/**
 * Strip a leading Markdown heading (`## ...` / `### ...`) ONLY for display when it duplicates
 * the summary card's header title. The persisted and exported markdown is never modified.
 */
export function stripLeadingDuplicateHeading(
  markdown: string,
  headerTitle: string,
  templateId: string
): string {
  const lines = markdown.split(/\r?\n/);
  let firstIdx = 0;
  while (firstIdx < lines.length && lines[firstIdx].trim() === "") {
    firstIdx++;
  }
  if (firstIdx >= lines.length) return markdown;

  const match = lines[firstIdx].match(/^#{1,6}\s+(.+?)\s*#*$/);
  if (!match) return markdown;

  const headingNorm = normalizeHeading(match[1]);
  const isDuplicate = [headerTitle, templateId].some((title) => headingNorm === normalizeHeading(title));

  if (!isDuplicate) return markdown;

  let nextIdx = firstIdx + 1;
  while (nextIdx < lines.length && lines[nextIdx].trim() === "") {
    nextIdx++;
  }
  return lines.slice(nextIdx).join("\n");
}

const TIME = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
/** `[05:13]`, `[05:13, 12:34]`, `(05:13)`, `（05:13）`, `【05:13】`. */
const TIME_GROUP = String.raw`[\[(（【]\s*${TIME}(?:\s*[,、，]\s*${TIME})*\s*[\])）】]`;
const LEADING_TIME_GROUP = new RegExp(String.raw`^(${TIME_GROUP})\s*(.+)$`);
const INLINE_PATTERN = new RegExp(
  "(\\s*`\\[seg:[^\\]`]+\\]`|\\s*" +
    TIME_GROUP +
    "|\\*\\*[^*]+\\*\\*|`[^`]+`|\\*[^*]+\\*)",
  "g"
);

/** "05:13" / "1:02:03" → milliseconds. */
export function parseTimestamp(text: string): number | null {
  const parts = text.trim().split(":").map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
}

/** Time references inside a bracket group, in order. */
export function extractTimestamps(group: string): number[] {
  return (group.match(new RegExp(TIME, "g")) ?? [])
    .map(parseTimestamp)
    .filter((ms): ms is number => ms !== null);
}

/** Old summaries started bullets with the time (`- [05:13] text`): show it at the end instead. */
export function moveLeadingTimeToEnd(text: string): string {
  const m = text.match(LEADING_TIME_GROUP);
  return m ? `${m[2]} ${m[1]}` : text;
}

interface InlineContext {
  onSeek?: (ms: number) => void;
  segmentTimes: Map<string, number>;
  seekLabel: string;
}

function TimeChip({ ms, ctx }: { ms: number; ctx: InlineContext }) {
  const label = formatMsShort(ms);
  if (!ctx.onSeek) {
    return <span className="ts-chip ts-chip-inline ts-chip-static mono tabular-nums">{label}</span>;
  }
  return (
    <button
      type="button"
      className="ts-chip ts-chip-inline mono tabular-nums"
      onClick={() => ctx.onSeek?.(ms)}
      title={`${ctx.seekLabel} ${label}`}
      aria-label={`${ctx.seekLabel} ${label}`}
    >
      {label}
    </button>
  );
}

/** Characters at the end of a growing text that may still be fading in. */
const FADE_CHARS = 40;

/** Text whose newest characters fade in one by one, like the live transcript. */
function fadingText(text: string, key: string): React.ReactNode {
  const start = Math.max(0, text.length - FADE_CHARS);
  // Keyed by position, so a character animates only when it first appears.
  const tail: React.ReactNode[] = [];
  let at = 0;
  let settled = "";
  for (const ch of text) {
    if (at < start) settled += ch;
    else tail.push(<span key={at} className="live-char">{ch}</span>);
    at += ch.length;
  }
  return <React.Fragment key={key}>{settled}{tail}</React.Fragment>;
}

function renderInlineWith(text: string, ctx: InlineContext, fade: boolean): React.ReactNode[] {
  const plain = (value: string, id: string) => (fade ? fadingText(value, id) : value);
  const nodes: React.ReactNode[] = [];
  const pattern = new RegExp(INLINE_PATTERN.source, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(plain(text.slice(lastIndex, match.index), `t${lastIndex}`));
    }
    const token = match[0].trim();
    if (token.startsWith("`[seg:")) {
      // Legacy raw segment ids: show the cited time instead (or nothing if unknown).
      const ms = ctx.segmentTimes.get(token.slice(6, -2));
      if (ms !== undefined) {
        nodes.push(<span key={key++} className="ts-chip-group"><TimeChip ms={ms} ctx={ctx} /></span>);
      }
    } else if (/^[\[(（【]/.test(token)) {
      const times = extractTimestamps(token);
      nodes.push(
        <span key={key++} className="ts-chip-group">
          {times.map((ms, i) => (
            <TimeChip key={i} ms={ms} ctx={ctx} />
          ))}
        </span>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key++}>{plain(token.slice(2, -2), "b")}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key++} className="summary-inline-code mono">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(plain(text.slice(lastIndex), `t${lastIndex}`));
  }
  return nodes;
}

interface SummaryMarkdownProps {
  markdown: string;
  headerTitle: string;
  templateId: string;
  /** Time references become small chips; clicking one seeks there. */
  onSeek?: (ms: number) => void;
  /** Resolves legacy `[seg:<id>]` references to their time. */
  citations?: Citation[];
  seekLabel?: string;
  /** The text is still growing: fade new characters in. */
  streaming?: boolean;
}

export const SummaryMarkdown: React.FC<SummaryMarkdownProps> = React.memo(({
  markdown,
  headerTitle,
  templateId,
  onSeek,
  citations,
  seekLabel = "",
  streaming = false,
}) => {
  const segmentTimes = useMemo(
    () => new Map((citations ?? []).map((c) => [c.segment_id, c.start_ms])),
    [citations]
  );

  const blocks = useMemo(() => {
    const ctx: InlineContext = { onSeek, segmentTimes, seekLabel };
  const displayMarkdown = stripLeadingDuplicateHeading(markdown, headerTitle, templateId);
  const lines = displayMarkdown.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;
  // Only the newest lines can hold characters that are still fading in.
  const renderInline = (text: string) => renderInlineWith(text, ctx, streaming && i >= lines.length - 3);

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2]);
      if (level <= 2) {
        blocks.push(
          <h3 key={key++} className="summary-md-h2">
            {content}
          </h3>
        );
      } else {
        blocks.push(
          <h4 key={key++} className="summary-md-h3">
            {content}
          </h4>
        );
      }
      i++;
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<hr key={key++} className="summary-md-hr" />);
      i++;
      continue;
    }

    if (/^[-*•・]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^[-*•・]\s+/.test(lines[i].trim())) {
        items.push(
          <li key={items.length}>
            {renderInline(moveLeadingTimeToEnd(lines[i].trim().replace(/^[-*•・]\s+/, "")))}
          </li>
        );
        i++;
      }
      blocks.push(
        <ul key={key++} className="summary-md-list">
          {items}
        </ul>
      );
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      // Lists interrupted by other lines (e.g. an answer under each question) keep counting.
      const start = Number.parseInt(trimmed, 10);
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(<li key={items.length}>{renderInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>);
        i++;
      }
      blocks.push(
        <ol key={key++} start={start} className="summary-md-list">
          {items}
        </ol>
      );
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={key++} className="summary-md-quote">
          {renderInline(quoteLines.join(" "))}
        </blockquote>
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^[-*•・]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith(">") &&
      !/^[-*_]{3,}$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <p key={key++} className="summary-md-p">
        {renderInline(paraLines.join("\n"))}
      </p>
    );
  }

    return blocks;
  }, [markdown, headerTitle, templateId, onSeek, segmentTimes, seekLabel, streaming]);

  return <div className="summary-markdown">{blocks}</div>;
});
