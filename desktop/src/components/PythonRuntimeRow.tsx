import { useEffect, useState } from "react";
import { Button, ProgressIndicator } from "@serendie/ui";
import { desktopApi } from "../api/client";
import { getMessages, Locale } from "../i18n";
import { SymIcon } from "./SerendieControls";

export function usePythonRuntime(enabled = true) {
  const [ready, setReady] = useState<boolean>();
  const [stage, setStage] = useState<number>();
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void desktopApi.pythonReady().then((value) => { if (active) setReady(value); });
    return () => { active = false; };
  }, [enabled]);

  const install = async () => {
    setStage(0);
    setError("");
    try {
      await desktopApi.installPythonRuntime(setStage);
      setReady(true);
    } catch (e) {
      setReady(false);
      setError(String(e));
    } finally {
      setStage(undefined);
    }
  };

  return { ready, stage, error, install };
}

export function PythonRuntimeRow({ locale, runtime, repair = false, statusOnly = false }: {
  locale: Locale;
  runtime: ReturnType<typeof usePythonRuntime>;
  repair?: boolean;
  statusOnly?: boolean;
}) {
  const t = getMessages(locale).models.python;
  const { ready, stage, error, install } = runtime;
  return (
    <div className="stack-xs">
      <div className="row-between">
        <div className="stack-xs">
          <span className="section-label">{t.title}</span>
          {!statusOnly && (
            <span className="muted" role="status">
              {stage !== undefined ? t.stages[stage] : ready ? t.ready : t.hint}
            </span>
          )}
        </div>
        {statusOnly ? (
          <span className="muted" role="status">
            {stage !== undefined ? t.stages[stage] : ready ? t.ready : t.missingStatus}
          </span>
        ) : (
          stage === undefined && (!ready || repair) && (
            <Button styleType="outlined" size="small" disabled={ready === undefined}
              leftIcon={<SymIcon name={ready ? "refresh" : "download"} size="xs" />} onClick={install}>
              {error ? t.retry : ready ? t.repair : t.install}
            </Button>
          )
        )}
      </div>
      {stage !== undefined && (
        <ProgressIndicator
          type="linear"
          size="small"
          className="sd-progress-full"
          aria-label={t.stages[stage]}
        />
      )}
      {error && <div role="alert">{t.failed} {error}</div>}
    </div>
  );
}
