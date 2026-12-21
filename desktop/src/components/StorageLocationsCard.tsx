import React, { useEffect, useState } from "react";
import { Banner, Button } from "@serendie/ui";
import { StorageLocationKind, StorageLocations, desktopApi } from "../api/client";
import { Locale, useMessages } from "../i18n";
import { useTranslation } from "react-i18next";
import { formatDownloadBytes } from "./QuantizationSelector";
import { StatusBadge, SymIcon } from "./SerendieControls";

interface StorageLocationsCardProps {
  locale: Locale;
  /** Extra styles so the card fits the onboarding grid and the settings page. */
  style?: React.CSSProperties;
}

/** Where recordings and models are stored, with free space and a "change" flow (copy -> restart). */
export const StorageLocationsCard: React.FC<StorageLocationsCardProps> = ({ locale, style }) => {
  const t = useMessages().storage;
  const { t: translate } = useTranslation();
  const [locations, setLocations] = useState<StorageLocations | null>(null);
  const [pending, setPending] = useState<{ kind: StorageLocationKind; path: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void desktopApi.getStorageLocations().then(setLocations).catch((e) => setError(String(e)));
  }, []);

  const pick = async (kind: StorageLocationKind) => {
    setError(null);
    try {
      const path = await desktopApi.pickFolder(
        kind === "recordings" ? t.pickRecordings : t.pickModels
      );
      if (path) setPending({ kind, path });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const move = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const copied = await desktopApi.changeStorageLocation(pending.kind, pending.path, locale);
      setDone(translate("storage.moved", { size: formatDownloadBytes(copied) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const free = (bytes: number | null) =>
    bytes === null ? t.freeUnknown : translate("storage.free", { gb: (bytes / 1_000_000_000).toFixed(1) });

  const row = (kind: StorageLocationKind, label: string, dir: string, freeBytes: number | null) => (
    <div className="stack-xs">
      <div className="row-between">
        <span className="section-label">{label}</span>
        <div className="row">
          <StatusBadge
            tone={freeBytes === null || freeBytes >= 12e9 ? "positive" : "notice"}
            size="small"
            tabular
          >
            {free(freeBytes)}
          </StatusBadge>
          <Button
            type="button"
            styleType="outlined"
            size="small"
            disabled={busy}
            leftIcon={<SymIcon name="folder" size="xs" />}
            onClick={() => void pick(kind)}
          >
            {t.change}
          </Button>
        </div>
      </div>
      <div className="muted mono break-all">{dir}</div>
    </div>
  );

  return (
    <div className="card-subtle stack-sm" style={style}>
      <div className="row section-label">
        <SymIcon name="hard-drive" size="sm" className="sd-icon-primary" />
        <span>{t.title}</span>
      </div>
      {locations && (
        <>
          {row(
            "recordings",
            t.recordings,
            locations.recordings_dir,
            locations.recordings_free_bytes
          )}
          {row("models", t.models, locations.models_dir, locations.models_free_bytes)}
        </>
      )}
      {pending && !done && (
        <div className="callout" role="status">
          <div className="stack-sm">
            <div>{busy ? t.moving : translate("storage.confirm", { path: pending.path })}</div>
            {!busy && (
              <div className="row">
                <Button
                  type="button"
                  styleType="filled"
                  size="small"
                  onClick={() => void move()}
                >
                  {t.move}
                </Button>
                <Button
                  type="button"
                  styleType="outlined"
                  size="small"
                  onClick={() => setPending(null)}
                >
                  {t.cancel}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      {done && (
        <Banner
          type="information"
          title={translate("common.completed")}
          description={done}
        />
      )}
      {error && (
        <Banner
          type="error"
          title={translate("common.error")}
          description={error}
        />
      )}
    </div>
  );
};
