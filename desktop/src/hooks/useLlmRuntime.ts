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
  const installedNow = status?.state === "installed";
  useEffect(() => {
    if (installedNow) return;
    // Fast while installing; slowly otherwise, since a model download or a summary can start
    // the install from the backend.
    const id = window.setInterval(() => void refresh(), active ? 500 : 3000);
    return () => window.clearInterval(id);
  }, [active, installedNow, refresh]);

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

  return { status, error, active: active || starting, installed: installedNow, start, cancel, refresh };
}
