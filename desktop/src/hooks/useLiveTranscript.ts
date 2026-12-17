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
    const poll = async () => {
      let delay = 250;
      try {
        const update = await desktopApi.pollLiveTranscript();
        if (cancelled) return;
        if (update) {
          setSnapshot(update);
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
