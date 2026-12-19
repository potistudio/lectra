import { useCallback, useEffect, useState } from "react";
import { LlmRuntimeStatus, desktopApi, isLlmRuntimeActive } from "../api/client";

/** Install progress of the built-in llama.cpp runtime. Polls while an install runs. */
export function useLlmRuntime(enabled = true) {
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
    if (enabled) void refresh();
  }, [enabled, refresh]);

  const active = isLlmRuntimeActive(status);
  const installedNow = status?.state === "installed";
  useEffect(() => {
    // Poll only while an install is actively running so cloud API users don't incur idle IPC polling.
    if (!enabled || installedNow || (!active && !starting)) return;
    const id = window.setInterval(() => void refresh(), 500);
    return () => window.clearInterval(id);
  }, [active, installedNow, starting, refresh, enabled]);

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
