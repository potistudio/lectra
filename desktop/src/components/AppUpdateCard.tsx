import { version } from "../../package.json";
import React, { useEffect, useState } from "react";
import { Banner, Button, ProgressIndicator } from "@serendie/ui";
import { isTauriRuntime } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { StatusBadge, SymIcon } from "./SerendieControls";
import { SummaryMarkdown } from "./SummaryMarkdown";

interface AppUpdateCardProps {
  locale: Locale;
}

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up_to_date" }
  | { kind: "available"; version: string; body: string }
  | { kind: "downloading"; version: string; downloaded: number; total: number | null }
  | { kind: "restarting"; version: string }
  | { kind: "error"; message: string };

export const AppUpdateCard: React.FC<AppUpdateCardProps> = ({ locale }) => {
  const t = getMessages(locale).updater;
  const [currentVersion, setCurrentVersion] = useState<string>(version);
  const [state, setState] = useState<UpdateState>({ kind: "idle" });
  const [pendingUpdate, setPendingUpdate] = useState<{
    version: string;
    body?: string;
    downloadAndInstall: (
      onEvent?: (event: {
        event: "Started" | "Progress" | "Finished";
        data?: { contentLength?: number; chunkLength?: number };
      }) => void
    ) => Promise<void>;
  } | null>(null);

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

  const handleCheck = async () => {
    if (!isTauriRuntime()) return;
    setState({ kind: "checking" });
    setPendingUpdate(null);
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (!update) {
        setState({ kind: "up_to_date" });
        return;
      }
      setPendingUpdate(update);
      setState({
        kind: "available",
        version: update.version,
        body: update.body ?? "",
      });
    } catch (err) {
      setState({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleInstall = async () => {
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
  };

  const pct =
    state.kind === "downloading" && state.total && state.total > 0
      ? Math.min(100, Math.round((state.downloaded / state.total) * 100))
      : undefined;

  return (
    <section className="card stack">
      <div className="row-between">
        <h2 className="card-title">
          <SymIcon name="download" size="sm" className="sd-icon-primary" />
          {t.title}
        </h2>
        <div className="row">
          <StatusBadge tone="neutral" size="small" tabular>
            v{currentVersion}
          </StatusBadge>
          <Button
            styleType="outlined"
            size="small"
            isLoading={state.kind === "checking"}
            disabled={
              !isTauriRuntime() ||
              state.kind === "checking" ||
              state.kind === "downloading" ||
              state.kind === "restarting"
            }
            leftIcon={<SymIcon name="refresh" size="xs" />}
            onClick={() => void handleCheck()}
          >
            {state.kind === "checking" ? t.checking : t.checkButton}
          </Button>
        </div>
      </div>

      {!isTauriRuntime() && <div className="muted">{t.desktopOnly}</div>}

      {state.kind === "up_to_date" && (
        <div className="update-status-center panel-transition" role="status">
          <StatusBadge tone="positive" size="large" icon="check-circle" className="update-status-badge">
            {t.upToDate}
          </StatusBadge>
        </div>
      )}

      {state.kind === "available" && (
        <div className="card-subtle stack panel-transition">
          <div className="row">
            <StatusBadge tone="primary" size="medium" tabular>
              v{state.version}
            </StatusBadge>
            <span className="section-label">
              {t.availableTitle.replace("{version}", state.version)}
            </span>
          </div>
          {state.body.trim() && (
            <div className="update-release-notes stack-xs">
              <div className="sd-field-label">{t.releaseNotes}</div>
              <SummaryMarkdown markdown={state.body} headerTitle="" templateId="" />
            </div>
          )}
          <div className="update-action-center">
            <Button
              styleType="filled"
              size="medium"
              leftIcon={<SymIcon name="download" size="sm" />}
              onClick={() => void handleInstall()}
            >
              {t.installAndRestart}
            </Button>
          </div>
        </div>
      )}

      {state.kind === "downloading" && (
        <div className="stack-xs">
          <div className="row-between">
            <span className="muted">
              {t.downloading.replace("{version}", state.version)}
            </span>
            {pct !== undefined && <span className="muted mono tabular-nums">{pct}%</span>}
          </div>
          <ProgressIndicator
            type="linear"
            size="small"
            value={pct}
            max={100}
            className="sd-progress-full"
          />
        </div>
      )}

      {state.kind === "restarting" && (
        <div className="update-status-center muted">{t.restarting}</div>
      )}

      {state.kind === "error" && (
        <Banner type="error" title={t.errorTitle} description={state.message} />
      )}
    </section>
  );
};
