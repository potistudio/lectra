import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Banner, Button, PasswordField, ProgressIndicator, TextField } from "@serendie/ui";
import {
  CLOUD_PROVIDERS,
  CloudKeyStatus,
  CloudProvider,
  DEFAULT_CLOUD_MODEL,
  LocalSettingsState,
  ModelItem,
  OllamaStatus,
  SummaryEngine,
  defaultLlmFor,
  desktopApi,
  isLlmForEngine,
} from "../api/client";
import { Locale, getMessages } from "../i18n";
import { useLlmRuntime } from "../hooks/useLlmRuntime";
import { useOllamaSetup } from "../hooks/useOllamaSetup";
import { formatDownloadBytes } from "./QuantizationSelector";
import { SerendieSelect, StatusBadge, SymIcon, SymbolName } from "./SerendieControls";

const PROVIDER_LABEL: Record<CloudProvider, string> = {
  openai: "OpenAI API",
  anthropic: "Anthropic API",
  gemini: "Google Gemini API",
  openrouter: "OpenRouter",
};

interface SummaryEngineCardProps {
  locale: Locale;
  settings: LocalSettingsState;
  models: ModelItem[];
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onDownloadModel: (modelId: string) => void;
  onSetupActiveChange?: (active: boolean) => void;
}

/** Choose the summarizer: the built-in llama.cpp AI, local Ollama, a cloud API (key in the OS
 * secure store), or none. */
export const SummaryEngineCard: React.FC<SummaryEngineCardProps> = ({
  locale,
  settings,
  models,
  onUpdateSettings,
  onDownloadModel,
  onSetupActiveChange,
}) => {
  const t = getMessages(locale).summaryEngine;
  const engine = settings.summaryEngine;
  const provider = (CLOUD_PROVIDERS as string[]).includes(settings.cloudProvider)
    ? (settings.cloudProvider as CloudProvider)
    : "openai";

  const [ollama, setOllama] = useState<OllamaStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [keys, setKeys] = useState<CloudKeyStatus[]>([]);
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setup = useOllamaSetup(() => void checkOllama());
  const runtime = useLlmRuntime();
  useEffect(() => onSetupActiveChange?.(setup.active), [onSetupActiveChange, setup.active]);

  const checkOllama = useCallback(async () => {
    setChecking(true);
    try {
      setOllama(await desktopApi.getOllamaStatus());
    } catch (e) {
      setError(String(e));
    } finally {
      setChecking(false);
    }
  }, []);

  const loadKeys = useCallback(async () => {
    try {
      setKeys(await desktopApi.listCloudApiKeys());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (engine === "ollama") void checkOllama();
    if (engine === "cloud") void loadKeys();
  }, [engine, checkOllama, loadKeys]);

  const choose = (next: SummaryEngine) => {
    setError(null);
    const current = models.find((m) => m.model_id === settings.defaultLlmModel);
    // Ollama and the built-in AI run different model files: keep the model usable by the engine.
    const keepModel = next === "cloud" || next === "extractive" || (current && isLlmForEngine(current, next));
    onUpdateSettings(
      keepModel
        ? { summaryEngine: next }
        : { summaryEngine: next, defaultLlmModel: defaultLlmFor(next, settings.aiProfile === "local_light") }
    );
  };

  const downloadBuiltin = (modelId: string) => {
    if (!runtime.installed && !runtime.active) void runtime.start();
    onDownloadModel(modelId);
  };

  const chooseProvider = (next: CloudProvider) => {
    setKeyDraft("");
    onUpdateSettings({ cloudProvider: next, cloudModelId: DEFAULT_CLOUD_MODEL[next] });
  };

  const saveKey = async () => {
    setBusy(true);
    setError(null);
    try {
      await desktopApi.setCloudApiKey(provider, keyDraft);
      setKeyDraft("");
      await loadKeys();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeKey = async () => {
    setBusy(true);
    setError(null);
    try {
      await desktopApi.deleteCloudApiKey(provider);
      await loadKeys();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const llmModels = useMemo(() => models.filter((m) => isLlmForEngine(m, engine)), [models, engine]);
  const llmOptions = useMemo(
    () => llmModels.map((m) => ({ value: m.model_id, label: m.display_name })),
    [llmModels]
  );
  const providerOptions = useMemo(
    () => CLOUD_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABEL[p] })),
    []
  );

  const selectedLlm = llmModels.find((m) => m.model_id === settings.defaultLlmModel) ?? null;
  const keyConfigured = keys.find((k) => k.provider === provider)?.configured ?? false;

  const options: {
    id: SummaryEngine;
    title: string;
    desc: string;
    icon: SymbolName;
    iconClass: string;
  }[] = [
    {
      id: "builtin",
      title: t.builtinTitle,
      desc: t.builtinDesc,
      icon: "sparkles",
      iconClass: "sd-icon-positive",
    },
    {
      id: "ollama",
      title: t.ollamaTitle,
      desc: t.ollamaDesc,
      icon: "cpu",
      iconClass: "sd-icon-positive",
    },
    {
      id: "cloud",
      title: t.cloudTitle,
      desc: t.cloudDesc,
      icon: "cloud",
      iconClass: "sd-icon-primary",
    },
    {
      id: "extractive",
      title: t.extractiveTitle,
      desc: t.extractiveDesc,
      icon: "file-text",
      iconClass: "sd-icon-muted",
    },
  ];

  const inOllama = (m: ModelItem) =>
    ollama?.models.some((name) => name === m.model_id || name === `${m.model_id}:latest`) ?? false;
  const ready = (m: ModelItem) => m.state === "installed" || inOllama(m);
  const modelState = (m: ModelItem) =>
    ready(m)
      ? t.modelReady
      : m.state === "downloading" || m.state === "verifying"
        ? t.modelDownloading.replace("{pct}", String(Math.round(m.progress)))
        : t.modelMissing;

  return (
    <div className="stack-sm">
      <div className="grid-auto">
        {options.map((o) => {
          const selected = engine === o.id;
          return (
            <button
              key={o.id}
              type="button"
              aria-pressed={selected}
              className={`card-interactive stack-xs${selected ? " selected" : ""}`}
              onClick={() => choose(o.id)}
            >
              <div className="row section-label">
                <SymIcon name={o.icon} size="sm" className={o.iconClass} />
                <span>{o.title}</span>
              </div>
              <div className="muted">{o.desc}</div>
            </button>
          );
        })}
      </div>

      {engine === "builtin" && (
        <div className="card-subtle stack-sm">
          <div className="row-between">
            <StatusBadge tone={runtime.installed ? "positive" : "notice"}>
              {runtime.status === null ? "…" : runtime.installed ? t.runtimeReady : t.runtimeMissing}
            </StatusBadge>
            {runtime.status && !runtime.installed && !runtime.active && runtime.status.supported && (
              <Button
                type="button"
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="download" size="xs" />}
                onClick={() => void runtime.start()}
              >
                {t.installRuntime}
              </Button>
            )}
          </div>
          <LlmRuntimeProgress locale={locale} runtime={runtime} />

          <div className="row-md row-end">
            <div className="sd-field-flex">
              <SerendieSelect
                id="summary-builtin-model"
                label={t.llmModel}
                items={llmOptions}
                value={settings.defaultLlmModel}
                onChange={(val) => onUpdateSettings({ defaultLlmModel: val })}
              />
            </div>
            {selectedLlm && (
              <div className="row">
                <StatusBadge tone={selectedLlm.state === "installed" ? "positive" : "notice"} tabular>
                  {modelState(selectedLlm)}
                </StatusBadge>
                {selectedLlm.state !== "installed" &&
                  selectedLlm.state !== "downloading" &&
                  selectedLlm.state !== "verifying" && (
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      disabled={runtime.status?.supported === false}
                      onClick={() => downloadBuiltin(selectedLlm.model_id)}
                    >
                      {t.download} ({formatDownloadBytes(selectedLlm.total_bytes)})
                    </Button>
                  )}
              </div>
            )}
          </div>
          {selectedLlm && t.builtinModelNotes[selectedLlm.model_id] && (
            <div className="muted">{t.builtinModelNotes[selectedLlm.model_id]}</div>
          )}
        </div>
      )}

      {engine === "ollama" && (
        <div className="card-subtle stack-sm">
          <div className="row-between">
            <StatusBadge tone={ollama?.reachable ? "positive" : "notice"}>
              {ollama === null ? "…" : ollama.reachable ? t.ollamaRunning : t.ollamaNotRunning}
            </StatusBadge>
            <div className="row">
              {ollama && !ollama.reachable && setup.status?.supported && !setup.active && (
                <Button
                  type="button"
                  styleType="filled"
                  size="small"
                  leftIcon={<SymIcon name="download" size="xs" />}
                  onClick={() => void setup.start()}
                >
                  {setup.status.installed ? t.startOllama : t.installOllama}
                </Button>
              )}
              {ollama &&
                !ollama.reachable &&
                (setup.status?.supported === false || setup.status?.state === "failed") && (
                  <Button
                    type="button"
                    styleType="outlined"
                    size="small"
                    leftIcon={<SymIcon name="external-link" size="xs" />}
                    onClick={() => void desktopApi.openHelpLink("ollama_download")}
                  >
                    {t.ollamaDownloadPage}
                  </Button>
                )}
              <Button
                type="button"
                styleType="outlined"
                size="small"
                disabled={checking || setup.active}
                leftIcon={<SymIcon name="refresh" size="xs" />}
                onClick={() => void checkOllama()}
              >
                {t.recheck}
              </Button>
            </div>
          </div>

          {ollama && !ollama.reachable && setup.status && (
            <OllamaSetupProgress locale={locale} setup={setup} />
          )}

          <div className="row-md row-end">
            <div className="sd-field-flex">
              <SerendieSelect
                id="summary-llm-model"
                label={t.llmModel}
                items={llmOptions}
                value={settings.defaultLlmModel}
                onChange={(val) => onUpdateSettings({ defaultLlmModel: val })}
              />
            </div>
            {selectedLlm && (
              <div className="row">
                <StatusBadge tone={ready(selectedLlm) ? "positive" : "notice"} tabular>
                  {modelState(selectedLlm)}
                </StatusBadge>
                {!ready(selectedLlm) &&
                  selectedLlm.state !== "downloading" &&
                  selectedLlm.state !== "verifying" && (
                    <Button
                      type="button"
                      styleType="outlined"
                      size="small"
                      disabled={!ollama?.reachable}
                      onClick={() => onDownloadModel(selectedLlm.model_id)}
                    >
                      {t.download}
                    </Button>
                  )}
              </div>
            )}
          </div>
        </div>
      )}

      {engine === "cloud" && (
        <div className="card-subtle stack-sm">
          <div className="grid-2">
            <SerendieSelect
              id="summary-cloud-provider"
              label={t.provider}
              items={providerOptions}
              value={provider}
              onChange={(val) => chooseProvider(val as CloudProvider)}
            />
            <TextField
              id="summary-cloud-model"
              fullWidth
              label={t.modelId}
              className="mono"
              value={settings.cloudModelId}
              onChange={(e) => onUpdateSettings({ cloudModelId: e.target.value })}
              placeholder={DEFAULT_CLOUD_MODEL[provider]}
            />
          </div>

          <div className="stack-xs">
            <div className="row-between">
              <label htmlFor="summary-cloud-key" className="row muted">
                <SymIcon name="key" size="xs" />
                <span>{t.apiKey}</span>
              </label>
              <StatusBadge tone={keyConfigured ? "positive" : "notice"} size="small">
                {keyConfigured ? t.apiKeySaved : t.apiKeyNotSaved}
              </StatusBadge>
            </div>
            <div className="row">
              <div className="sd-field-flex">
                <PasswordField
                  id="summary-cloud-key"
                  fullWidth
                  autoComplete="off"
                  spellCheck={false}
                  className="mono"
                  value={keyDraft}
                  placeholder={t.apiKeyPlaceholder}
                  onChange={(e) => setKeyDraft(e.target.value)}
                />
              </div>
              <Button
                type="button"
                styleType="filled"
                size="small"
                disabled={busy || !keyDraft.trim()}
                onClick={() => void saveKey()}
              >
                {t.save}
              </Button>
              {keyConfigured && (
                <Button
                  type="button"
                  styleType="outlined"
                  size="small"
                  disabled={busy}
                  onClick={() => void removeKey()}
                >
                  {t.remove}
                </Button>
              )}
              <Button
                type="button"
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="external-link" size="xs" />}
                onClick={() => void desktopApi.openHelpLink(`${provider}_keys`)}
              >
                {t.getKey}
              </Button>
            </div>
            <div className="muted">{t.keyNote}</div>
          </div>
        </div>
      )}

      {error && (
        <Banner
          type="error"
          title={locale === "ja" ? "エラー" : "Error"}
          description={error}
        />
      )}
    </div>
  );
};

/** Download progress of the built-in AI engine (llama.cpp), or why it is unavailable. */
export const LlmRuntimeProgress: React.FC<{
  locale: Locale;
  runtime: ReturnType<typeof useLlmRuntime>;
}> = ({ locale, runtime }) => {
  const t = getMessages(locale).summaryEngine;
  const st = runtime.status;
  const err = runtime.error ?? (st?.state === "failed" ? st.error : null);
  if (err) {
    return (
      <Banner
        type="error"
        title={locale === "ja" ? "セットアップ失敗" : "Setup Failed"}
        description={t.runtimeFailed.replace("{error}", err)}
      />
    );
  }
  if (!st) return null;
  if (!st.supported) return <div className="muted">{t.runtimeUnsupported}</div>;
  if (runtime.active) {
    const pct = st.total_bytes ? Math.floor((st.downloaded_bytes / st.total_bytes) * 100) : 0;
    return (
      <div className="stack-xs">
        <div className="row-between">
          <span className="muted mono tabular-nums">
            {t.runtimeDownloading
              .replace("{done}", formatDownloadBytes(st.downloaded_bytes))
              .replace("{total}", formatDownloadBytes(st.total_bytes))}
          </span>
          <Button type="button" styleType="outlined" size="small" onClick={() => void runtime.cancel()}>
            {t.cancel}
          </Button>
        </div>
        <ProgressIndicator type="linear" size="small" value={pct} max={100} className="sd-progress-full" />
      </div>
    );
  }
  if (st.state === "installed") return null;
  return (
    <div className="muted tabular-nums">{t.runtimeHint.replace("{size}", formatDownloadBytes(st.total_bytes))}</div>
  );
};

/** Download / install / start progress of Ollama, or the reason it failed. */
export const OllamaSetupProgress: React.FC<{
  locale: Locale;
  setup: ReturnType<typeof useOllamaSetup>;
}> = ({ locale, setup }) => {
  const t = getMessages(locale).summaryEngine;
  const st = setup.status;
  const err = setup.error ?? (st?.state === "failed" ? st.error : null);
  if (err) {
    return (
      <Banner
        type="error"
        title={locale === "ja" ? "セットアップ失敗" : "Setup Failed"}
        description={t.setupFailed.replace("{error}", err)}
      />
    );
  }
  if (!st) return null;
  if (st.state === "downloading") {
    const pct = st.total_bytes ? Math.floor((st.downloaded_bytes / st.total_bytes) * 100) : 0;
    return (
      <div className="stack-xs">
        <div className="row-between">
          <span className="muted mono tabular-nums">
            {t.setupDownloading
              .replace("{done}", formatDownloadBytes(st.downloaded_bytes))
              .replace("{total}", formatDownloadBytes(st.total_bytes))}
          </span>
          <Button
            type="button"
            styleType="outlined"
            size="small"
            onClick={() => void setup.cancel()}
          >
            {t.cancel}
          </Button>
        </div>
        <ProgressIndicator
          type="linear"
          size="small"
          value={pct}
          max={100}
          className="sd-progress-full"
        />
      </div>
    );
  }
  if (st.state === "installing") return <div className="muted">{t.setupInstalling}</div>;
  if (st.state === "starting") return <div className="muted">{t.setupStarting}</div>;
  if (!st.supported || st.installed) return null;
  return (
    <div className="muted tabular-nums">
      {t.setupHint.replace("{size}", formatDownloadBytes(st.total_bytes))}
    </div>
  );
};
