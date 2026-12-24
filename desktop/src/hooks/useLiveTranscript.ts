import { useEffect, useState } from "react";
import { LiveTranscriptSnapshot, desktopApi, isTauriRuntime } from "../api/client";

export function useLiveTranscript(active: boolean) {
  const [snapshot, setSnapshot] = useState<LiveTranscriptSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !isTauriRuntime()) {
      setSnapshot(null);
      setError(null);
      return;
    }
    let cancelled = false;
    let timer: number;
    // Committed lines never change, so each poll only brings the ones not held yet.
    let sessionId = "";
    let segments: LiveTranscriptSnapshot["segments"] = [];
    const poll = async () => {
      let delay = 250;
      try {
        const update = await desktopApi.pollLiveTranscript(sessionId, segments.length);
        if (cancelled) return;
        if (update) {
          sessionId = update.session_id;
          segments = [...segments.slice(0, update.first_index), ...update.segments];
          setSnapshot({ ...update, first_index: 0, segments });
          setError(null);
        }
      } catch (err) {
        if (cancelled) return;
        setError(String(err));
        delay = 4000;
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active]);
  return { snapshot: active ? snapshot : null, error: active ? error : null };
}
