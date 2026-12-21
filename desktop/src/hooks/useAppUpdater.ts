import { version as pkgVersion } from "../../package.json";
import { useCallback, useEffect, useRef, useState } from "react";
import { isTauriRuntime } from "../api/client";

export type UpdateCheckIntervalHours = 0 | 6 | 24 | 168;

export interface UpdateCheckPrefs {
  /** Default Deny: automatic network checks stay off until the user opts in. */
  autoCheck: boolean;
  /** 0 = on startup only; otherwise check interval in hours. */
  intervalHours: UpdateCheckIntervalHours;
  lastCheckedAt: string | null;
  dismissedVersion: string | null;
}

export type AppUpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up_to_date" }
  | { kind: "available"; version: string; body: string }
  | { kind: "downloading"; version: string; downloaded: number; total: number | null }
  | { kind: "restarting"; version: string }
  | { kind: "error"; message: string };

/** One update check, surfaced in the Jobs list alongside backend jobs. */
export interface UpdateCheckRun {
  id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  /** True when started by the background auto-check rather than the user. */
  automatic: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** Version found, or null when already up to date. */
  availableVersion: string | null;
  error: string | null;
}

interface PendingTauriUpdate {
  version: string;
  body?: string;
  downloadAndInstall: (
    onEvent?: (event: {
      event: "Started" | "Progress" | "Finished";
      data?: { contentLength?: number; chunkLength?: number };
    }) => void
  ) => Promise<void>;
}

export interface AppUpdaterController {
  currentVersion: string;
  state: AppUpdateState;
  prefs: UpdateCheckPrefs;
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>;
  installUpdate: () => Promise<void>;
  setAutoCheck: (enabled: boolean) => void;
  setIntervalHours: (hours: UpdateCheckIntervalHours) => void;
  dismissHomeNotice: () => void;
  checkRuns: UpdateCheckRun[];
  deleteCheckRun: (id: string) => void;
  /** Removes finished check runs and returns how many were removed. */
  clearFinishedCheckRuns: () => number;
}

const STORAGE_KEY = "lectra.updater.prefs.v1";
const RUNS_STORAGE_KEY = "lectra.updater.runs.v1";
const MAX_CHECK_RUNS = 20;
const VALID_INTERVALS: readonly UpdateCheckIntervalHours[] = [0, 6, 24, 168];

const DEFAULT_PREFS: UpdateCheckPrefs = {
  autoCheck: false,
  intervalHours: 24,
  lastCheckedAt: null,
  dismissedVersion: null,
};

function loadPrefs(): UpdateCheckPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<UpdateCheckPrefs>;
    const interval = VALID_INTERVALS.includes(parsed.intervalHours as UpdateCheckIntervalHours)
      ? (parsed.intervalHours as UpdateCheckIntervalHours)
      : DEFAULT_PREFS.intervalHours;
    return {
      autoCheck: Boolean(parsed.autoCheck),
      intervalHours: interval,
      lastCheckedAt: typeof parsed.lastCheckedAt === "string" ? parsed.lastCheckedAt : null,
      dismissedVersion: typeof parsed.dismissedVersion === "string" ? parsed.dismissedVersion : null,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(prefs: UpdateCheckPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

function loadCheckRuns(): UpdateCheckRun[] {
  try {
    const raw = window.localStorage.getItem(RUNS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // A check still "running" from a previous launch was interrupted.
    return (parsed as UpdateCheckRun[])
      .filter((r) => r && typeof r.id === "string" && typeof r.startedAt === "string")
      .map((r) => (r.status === "running" ? { ...r, status: "cancelled" as const } : r))
      .slice(0, MAX_CHECK_RUNS);
  } catch {
    return [];
  }
}

function saveCheckRuns(runs: UpdateCheckRun[]): void {
  try {
    window.localStorage.setItem(RUNS_STORAGE_KEY, JSON.stringify(runs));
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

function normalizeReleaseNotes(body: string | undefined): string {
  const raw = (body ?? "").trim();
  if (!raw) return "";
  // Some release pipelines escape newlines as literal "\n" when serializing notes JSON.
  if (!raw.includes("\n") && raw.includes("\\n")) {
    return raw.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  }
  return raw;
}

function isCheckDue(prefs: UpdateCheckPrefs, nowMs: number): boolean {
  if (prefs.intervalHours === 0) return true;
  if (!prefs.lastCheckedAt) return true;
  const lastMs = Date.parse(prefs.lastCheckedAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= prefs.intervalHours * 60 * 60 * 1000;
}

export function useAppUpdater(): AppUpdaterController {
  const [currentVersion, setCurrentVersion] = useState<string>(pkgVersion);
  const [state, setState] = useState<AppUpdateState>({ kind: "idle" });
  const [prefs, setPrefs] = useState<UpdateCheckPrefs>(() => loadPrefs());
  const pendingRef = useRef<PendingTauriUpdate | null>(null);
  const inFlightRef = useRef(false);
  const stateRef = useRef<AppUpdateState>(state);
  const prefsRef = useRef<UpdateCheckPrefs>(prefs);
  const checkedOnLaunchRef = useRef(false);
  const [checkRuns, setCheckRuns] = useState<UpdateCheckRun[]>(() => loadCheckRuns());

  stateRef.current = state;
  prefsRef.current = prefs;

  const updatePrefs = useCallback((updater: (prev: UpdateCheckPrefs) => UpdateCheckPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      savePrefs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void import("@tauri-apps/api/app")
      .then((mod) => mod.getVersion())
      .then((ver) => {
        if (!cancelled) setCurrentVersion(ver);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const updateCheckRuns = useCallback((updater: (prev: UpdateCheckRun[]) => UpdateCheckRun[]) => {
    setCheckRuns((prev) => {
      const next = updater(prev).slice(0, MAX_CHECK_RUNS);
      saveCheckRuns(next);
      return next;
    });
  }, []);

  const finishCheckRun = useCallback(
    (id: string, patch: Partial<UpdateCheckRun>) => {
      const finishedAt = new Date().toISOString();
      updateCheckRuns((prev) => prev.map((r) => (r.id === id ? { ...r, finishedAt, ...patch } : r)));
    },
    [updateCheckRuns]
  );

  const checkForUpdates = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false;
      if (!isTauriRuntime()) return;
      if (inFlightRef.current) return;
      if (stateRef.current.kind === "downloading" || stateRef.current.kind === "restarting") return;

      inFlightRef.current = true;
      const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      updateCheckRuns((prev) => [
        {
          id: runId,
          status: "running",
          automatic: silent,
          startedAt: new Date().toISOString(),
          finishedAt: null,
          availableVersion: null,
          error: null,
        },
        ...prev,
      ]);
      if (!silent) {
        setState({ kind: "checking" });
      }
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const update = await check();
        const checkedAt = new Date().toISOString();
        updatePrefs((prev) => ({ ...prev, lastCheckedAt: checkedAt }));

        finishCheckRun(runId, { status: "succeeded", availableVersion: update?.version ?? null });

        if (!update) {
          pendingRef.current = null;
          if (!silent || stateRef.current.kind === "available") {
            setState({ kind: "up_to_date" });
          }
          return;
        }
        pendingRef.current = update;
        setState({
          kind: "available",
          version: update.version,
          body: normalizeReleaseNotes(update.body),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        finishCheckRun(runId, { status: "failed", error: message });
        if (!silent) {
          setState({ kind: "error", message });
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    [updatePrefs, updateCheckRuns, finishCheckRun]
  );

  const installUpdate = useCallback(async () => {
    const pendingUpdate = pendingRef.current;
    if (!pendingUpdate) return;
    const nextVersion = pendingUpdate.version;
    let downloaded = 0;
    let total: number | null = null;
    setState({ kind: "downloading", version: nextVersion, downloaded: 0, total: null });
    try {
      await pendingUpdate.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data?.contentLength ?? null;
          setState({ kind: "downloading", version: nextVersion, downloaded: 0, total });
        } else if (event.event === "Progress") {
          downloaded += event.data?.chunkLength ?? 0;
          setState({ kind: "downloading", version: nextVersion, downloaded, total });
        } else if (event.event === "Finished") {
          setState({ kind: "restarting", version: nextVersion });
        }
      });
      setState({ kind: "restarting", version: nextVersion });
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err) {
      setState({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);

  // Automatic background update checks when opted in.
  useEffect(() => {
    if (!isTauriRuntime() || !prefs.autoCheck) return;

    const runIfDue = () => {
      const currentPrefs = prefsRef.current;
      if (!currentPrefs.autoCheck) return;
      if (currentPrefs.intervalHours === 0) {
        if (checkedOnLaunchRef.current) return;
        checkedOnLaunchRef.current = true;
        void checkForUpdates({ silent: true });
        return;
      }
      if (isCheckDue(currentPrefs, Date.now())) {
        void checkForUpdates({ silent: true });
      }
    };

    const startupTimer = window.setTimeout(runIfDue, 2500);
    // Poll every 30 minutes to handle long-running sessions and sleep/wake without 32-bit timer overflow.
    const pollTimer =
      prefs.intervalHours > 0 ? window.setInterval(runIfDue, 30 * 60 * 1000) : null;

    return () => {
      window.clearTimeout(startupTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, [prefs.autoCheck, prefs.intervalHours, checkForUpdates]);

  const setAutoCheck = useCallback(
    (enabled: boolean) => {
      updatePrefs((prev) => ({ ...prev, autoCheck: enabled }));
    },
    [updatePrefs]
  );

  const setIntervalHours = useCallback(
    (hours: UpdateCheckIntervalHours) => {
      updatePrefs((prev) => ({ ...prev, intervalHours: hours }));
    },
    [updatePrefs]
  );

  const dismissHomeNotice = useCallback(() => {
    const current = stateRef.current;
    if (current.kind !== "available") return;
    updatePrefs((prev) => ({ ...prev, dismissedVersion: current.version }));
  }, [updatePrefs]);

  const deleteCheckRun = useCallback(
    (id: string) => {
      updateCheckRuns((prev) => prev.filter((r) => r.id !== id));
    },
    [updateCheckRuns]
  );

  const clearFinishedCheckRuns = useCallback(() => {
    const removed = checkRuns.filter((r) => r.status !== "running").length;
    updateCheckRuns((prev) => prev.filter((r) => r.status === "running"));
    return removed;
  }, [checkRuns, updateCheckRuns]);

  return {
    currentVersion,
    state,
    prefs,
    checkForUpdates,
    installUpdate,
    setAutoCheck,
    setIntervalHours,
    dismissHomeNotice,
    checkRuns,
    deleteCheckRun,
    clearFinishedCheckRuns,
  };
}
