import { useCallback, useLayoutEffect, useRef } from "react";

export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Keeps a scroll area gliding along with content that grows at the bottom, until the user scrolls
 * up; returning to the bottom resumes it. Sets `has-scrolled` for the progressive blur edge.
 */
export function useFollowBottom<V extends HTMLElement, C extends HTMLElement>() {
  const viewportRef = useRef<V | null>(null);
  const contentRef = useRef<C | null>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const frame = useRef(0);

  const glide = useCallback(() => {
    if (frame.current) return;
    const step = () => {
      frame.current = 0;
      const el = viewportRef.current;
      if (!el || !pinned.current) return;
      const rest = el.scrollHeight - el.clientHeight - el.scrollTop;
      if (rest < 1) return;
      el.scrollTop += prefersReducedMotion() ? rest : Math.max(1, Math.ceil(rest * 0.16));
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, []);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const observer = new ResizeObserver(glide);
    observer.observe(content);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [glide]);

  const onScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    el.classList.toggle("has-scrolled", el.scrollTop > 0);
    // Gliding only ever moves down, so moving up away from the end is the user, however little.
    // (Content that shrinks also moves the position up, but leaves it at the end.)
    const rest = el.scrollHeight - el.clientHeight - el.scrollTop;
    const moved = el.scrollTop - lastTop.current;
    if (rest < 1 || (moved > 0 && rest < 24)) pinned.current = true;
    else if (moved < 0) pinned.current = false;
    lastTop.current = el.scrollTop;
  }, []);

  const follow = useCallback(() => {
    pinned.current = true;
    glide();
  }, [glide]);

  return { viewportRef, contentRef, onScroll, follow };
}
