import React from "react";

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

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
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
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

interface SummaryMarkdownProps {
  markdown: string;
  headerTitle: string;
  templateId: string;
}

export const SummaryMarkdown: React.FC<SummaryMarkdownProps> = ({
  markdown,
  headerTitle,
  templateId,
}) => {
  const displayMarkdown = stripLeadingDuplicateHeading(markdown, headerTitle, templateId);
  const lines = displayMarkdown.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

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
        items.push(<li key={items.length}>{renderInline(lines[i].trim().replace(/^[-*•・]\s+/, ""))}</li>);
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
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(<li key={items.length}>{renderInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>);
        i++;
      }
      blocks.push(
        <ol key={key++} className="summary-md-list">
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

  return <div className="summary-markdown">{blocks}</div>;
};
