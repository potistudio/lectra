import React, { useMemo } from "react";
import { Banner, Button, ProgressIndicator, Switch } from "@serendie/ui";
import { isTauriRuntime } from "../api/client";
import { AppUpdaterController, UpdateCheckIntervalHours } from "../hooks/useAppUpdater";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { SerendieSelect, StatusBadge, SymIcon } from "./SerendieControls";
import { SummaryMarkdown } from "./SummaryMarkdown";

interface AppUpdateCardProps {
  locale: Locale;
  updater: AppUpdaterController;
}

function formatCheckedTime(iso: string, locale: Locale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale === "ja" ? "ja-JP" : "en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export const AppUpdateCard: React.FC<AppUpdateCardProps> = ({ locale, updater }) => {
  const t = useMessages().updater;
  const { t: translate } = useTranslation();
  const { currentVersion, state, prefs } = updater;

  const intervalItems = useMemo(
    () => [
      { value: "0", label: t.intervalStartup },
      { value: "6", label: t.interval6h },
      { value: "24", label: t.interval24h },
      { value: "168", label: t.interval7d },
    ],
    [t.intervalStartup, t.interval6h, t.interval24h, t.interval7d]
  );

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
            onClick={() => void updater.checkForUpdates({ silent: false })}
          >
            {state.kind === "checking" ? t.checking : t.checkButton}
          </Button>
        </div>
      </div>

      {!isTauriRuntime() && <div className="muted">{t.desktopOnly}</div>}

      <div>
        <div className="switch-row">
          <Switch
            label={t.autoCheck}
            helperText={
              prefs.lastCheckedAt
                ? translate("updater.lastChecked", { time: formatCheckedTime(prefs.lastCheckedAt, locale) })
                : undefined
            }
            checked={prefs.autoCheck}
            disabled={!isTauriRuntime()}
            onCheckedChange={(d) => updater.setAutoCheck(d.checked)}
          />
        </div>
      </div>

      <div className="switch-row">
        <Switch
          label={t.devChannel}
          helperText={t.devChannelHint}
          checked={prefs.devChannel}
          disabled={!isTauriRuntime() || updater.checking || state.kind === "downloading" || state.kind === "restarting"}
          onCheckedChange={(d) => updater.setDevChannel(d.checked)}
        />
      </div>

      {prefs.autoCheck && (
        <div className="select-compact">
          <SerendieSelect
            id="updater-check-interval"
            size="small"
            label={t.checkInterval}
            items={intervalItems}
            value={String(prefs.intervalHours)}
            onChange={(val) =>
              updater.setIntervalHours(Number(val) as UpdateCheckIntervalHours)
            }
          />
        </div>
      )}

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
              {translate("updater.availableTitle", { version: state.version })}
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
              onClick={() => void updater.installUpdate()}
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
              {translate("updater.downloading", { version: state.version })}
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
