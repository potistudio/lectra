import React, { useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../hooks/useFollowBottom";
import { SummaryMarkdown } from "./SummaryMarkdown";

/** Most of the waiting text appears within this time, however large the received chunk was. */
const CATCH_UP_MS = 350;
const MIN_CHARS_PER_MS = 0.06;
const FRAME_MS = 32;

/** Reveals `target` character by character at a steady pace instead of chunk by chunk. */
function useSmoothText(target: string, from: number, revealed?: React.RefObject<number>): string {
  const [count, setCount] = useState(() => Math.min(from, target.length));
  const position = useRef(count);

  useEffect(() => {
    const show = (value: number) => {
      position.current = value;
      if (revealed) revealed.current = Math.floor(value);
      setCount(Math.floor(value));
    };
    // The text was replaced by a shorter one: continue from its end.
    if (position.current > target.length) show(target.length);
    if (prefersReducedMotion()) {
      show(target.length);
      return;
    }
    let last = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const dt = now - last;
      if (dt >= FRAME_MS) {
        last = now;
        const rest = target.length - position.current;
        const step = Math.max(rest * (1 - Math.exp(-dt / CATCH_UP_MS)), dt * MIN_CHARS_PER_MS);
        show(Math.min(target.length, position.current + step));
      }
      if (position.current < target.length) frame = requestAnimationFrame(tick);
    };
    if (position.current < target.length) frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, revealed]);

  // Never cut an emoji in half.
  const end = /[\uD800-\uDBFF]/.test(target.charAt(count - 1)) ? count - 1 : count;
  return target.slice(0, end);
}

/** Source markers become citations once the answer is complete; hide them while streaming. */
const stripMarkers = (text: string): string =>
  text.replace(/\s*\[\s*[CS]\d+(?:\s*[,、，〜~–-]\s*[CS]?\d+)*\s*\]/g, "").replace(/\s*\[\s*[CS][\dCS,、，\s〜~–-]*$/, "");

/** Close bold text that is still being written, so its asterisks do not flash. */
function closeBold(text: string): string {
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  if ((line.match(/\*\*/g) ?? []).length % 2 === 0) return text;
  const open = line.replace(/\*+$/, "");
  return text.slice(0, start) + ((open.match(/\*\*/g) ?? []).length % 2 === 0 ? open : `${open}**`);
}

interface StreamedMarkdownProps {
  markdown: string;
  /** Characters that were already on screen before this component took over. */
  from?: number;
  /** Receives the number of characters shown so far. */
  revealed?: React.RefObject<number>;
  cursor?: boolean;
}

export const StreamedMarkdown: React.FC<StreamedMarkdownProps> = ({ markdown, from = 0, revealed, cursor }) => {
  const clean = stripMarkers(markdown);
  const text = useSmoothText(clean, from, revealed);
  const streaming = cursor || text.length < clean.length;
  return (
    <>
      <SummaryMarkdown
        markdown={streaming ? closeBold(text) : text}
        headerTitle=""
        templateId=""
        streaming={streaming}
      />
      {cursor && <span className="generation-stream-cursor" aria-hidden="true" />}
    </>
  );
};
