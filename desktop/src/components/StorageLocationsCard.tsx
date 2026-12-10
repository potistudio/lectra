import React, { useEffect, useState } from "react";
import { FolderOpen, HardDrive } from "lucide-react";
import { StorageLocationKind, StorageLocations, desktopApi } from "../api/client";
import { Locale, getMessages } from "../i18n";
import { formatDownloadBytes } from "./QuantizationSelector";

interface StorageLocationsCardProps {
  locale: Locale;
  /** Extra styles so the card fits the onboarding grid and the settings page. */
  style?: React.CSSProperties;
}

/** Where recordings and models are stored, with free space and a "change" flow (copy → restart). */
export const StorageLocationsCard: React.FC<StorageLocationsCardProps> = ({ locale, style }) => {
  const t = getMessages(locale).storage;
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
      const path = await desktopApi.pickFolder(kind === "recordings" ? t.pickRecordings : t.pickModels);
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
      const copied = await desktopApi.changeStorageLocation(pending.kind, pending.path);
      setDone(t.moved.replace("{size}", formatDownloadBytes(copied)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const free = (bytes: number | null) =>
    bytes === null ? t.freeUnknown : t.free.replace("{gb}", (bytes / 1_000_000_000).toFixed(1));

  const row = (kind: StorageLocationKind, label: string, dir: string, freeBytes: number | null) => (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span style={{ fontWeight: 500 }}>{label}</span>
        <div className="row">
          <span className={`status-pill ${freeBytes === null || freeBytes >= 12e9 ? "local" : "warning"}`}>
            {free(freeBytes)}
          </span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void pick(kind)}>
            <FolderOpen size={12} />
            {t.change}
          </button>
        </div>
      </div>
      <div className="muted mono" style={{ wordBreak: "break-all" }}>
        {dir}
      </div>
    </div>
  );

  return (
    <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 12, ...style }}>
      <strong>
        <HardDrive size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
        {t.title}
      </strong>
      {locations && (
        <>
          {row("recordings", t.recordings, locations.recordings_dir, locations.recordings_free_bytes)}
          {row("models", t.models, locations.models_dir, locations.models_free_bytes)}
        </>
      )}
      {pending && !done && (
        <div className="callout" role="status">
          <div className="stack" style={{ gap: 8 }}>
            <div>{busy ? t.moving : t.confirm.replace("{path}", pending.path)}</div>
            {!busy && (
              <div className="row">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void move()}>
                  {t.move}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setPending(null)}>
                  {t.cancel}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {done && (
        <div className="callout" role="status">
          {done}
        </div>
      )}
      {error && (
        <div className="callout error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
};
