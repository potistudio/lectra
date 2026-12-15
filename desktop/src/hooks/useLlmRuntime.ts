import { useCallback, useEffect, useState } from "react";
import { LlmRuntimeStatus, desktopApi, isLlmRuntimeActive } from "../api/client";

/** Install progress of the built-in llama.cpp runtime. Polls while an install runs. */
export function useLlmRuntime() {
  const [status, setStatus] = useState<LlmRuntimeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const s = await desktopApi.getLlmRuntimeStatus();
      setStatus(s);
      setError(null);
      return s;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const active = isLlmRuntimeActive(status);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => void refresh(), 500);
    return () => window.clearInterval(id);
  }, [active, refresh]);

  const start = useCallback(async () => {
    setError(null);
    setStarting(true);
    try {
      setStatus(await desktopApi.startLlmRuntimeInstall());
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  }, [refresh]);

  const cancel = useCallback(async () => {
    try {
      setStatus(await desktopApi.cancelLlmRuntimeInstall());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const installed = status?.state === "installed";
  return { status, error, active: active || starting, installed, start, cancel, refresh };
}
