import React, { useMemo } from "react";

interface HighlightTextProps {
  text: string;
  query: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Highlights case-insensitive occurrences of space-separated query terms within text.
 */
export const HighlightText: React.FC<HighlightTextProps> = ({ text, query }) => {
  const parts = useMemo(() => {
    const terms = query
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (terms.length === 0) return null;

    const regex = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
    const split = text.split(regex);
    const lowerTerms = new Set(terms.map((t) => t.toLowerCase()));
    return split.map((part) => ({
      text: part,
      matched: lowerTerms.has(part.toLowerCase()),
    }));
  }, [text, query]);

  if (!parts) return <>{text}</>;

  return (
    <>
      {parts.map((part, idx) =>
        part.matched ? (
          <mark key={idx} className="text-highlight">
            {part.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{part.text}</React.Fragment>
        )
      )}
    </>
  );
};
