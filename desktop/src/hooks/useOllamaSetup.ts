import { useCallback, useEffect, useRef, useState } from "react";
import { OllamaSetupStatus, desktopApi, isOllamaSetupActive } from "../api/client";

/**
 * Ollama install/start progress. Polls while a setup runs and calls `onReady` once when Ollama
 * becomes reachable through a setup started from here.
 */
export function useOllamaSetup(onReady?: () => void) {
  const [status, setStatus] = useState<OllamaSetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const waiting = useRef(false);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;

  const refresh = useCallback(async () => {
    try {
      const s = await desktopApi.getOllamaSetupStatus();
      setStatus(s);
      setError(null);
      if (waiting.current && !isOllamaSetupActive(s)) {
        waiting.current = false;
        if (s.state === "done" || s.running) readyRef.current?.();
      }
      return s;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const active = isOllamaSetupActive(status);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => void refresh(), 1000);
    return () => window.clearInterval(id);
  }, [active, refresh]);

  const start = useCallback(async () => {
    setError(null);
    setStarting(true);
    try {
      const started = await desktopApi.startOllamaSetup();
      waiting.current = true;
      setStatus(started);
      await refresh();
    } catch (e) {
      waiting.current = false;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  }, [refresh]);

  const cancel = useCallback(async () => {
    try {
      setStatus(await desktopApi.cancelOllamaSetup());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  return { status, error, active: active || starting, start, cancel, refresh };
}
