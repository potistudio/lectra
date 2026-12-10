import React, { useCallback, useEffect, useState } from "react";
import { Cloud, Cpu, ExternalLink, FileText, KeyRound, RefreshCw } from "lucide-react";
import {
  CLOUD_PROVIDERS,
  CloudKeyStatus,
  CloudProvider,
  DEFAULT_CLOUD_MODEL,
  LocalSettingsState,
  ModelItem,
  OllamaStatus,
  SummaryEngine,
  desktopApi,
} from "../api/client";
import { Locale, getMessages } from "../i18n";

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
}

/** Choose the summarizer: local Ollama LLM, a cloud API (key in the OS secure store), or none. */
export const SummaryEngineCard: React.FC<SummaryEngineCardProps> = ({
  locale,
  settings,
  models,
  onUpdateSettings,
  onDownloadModel,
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
    onUpdateSettings({ summaryEngine: next });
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

  const llmModels = models.filter((m) => m.category === "llm");
  const selectedLlm = llmModels.find((m) => m.model_id === settings.defaultLlmModel) ?? null;
  const keyConfigured = keys.find((k) => k.provider === provider)?.configured ?? false;

  const options: { id: SummaryEngine; title: string; desc: string; icon: React.ReactNode }[] = [
    { id: "ollama", title: t.ollamaTitle, desc: t.ollamaDesc, icon: <Cpu size={15} style={{ color: "var(--success)" }} /> },
    { id: "cloud", title: t.cloudTitle, desc: t.cloudDesc, icon: <Cloud size={15} style={{ color: "var(--accent)" }} /> },
    { id: "extractive", title: t.extractiveTitle, desc: t.extractiveDesc, icon: <FileText size={15} style={{ color: "var(--text-muted)" }} /> },
  ];

  // A model pulled outside Lectra (e.g. `ollama pull`) is just as usable.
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
    <div className="stack" style={{ gap: 12 }}>
      <div className="grid-3" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={engine === o.id}
            className="card"
            onClick={() => choose(o.id)}
            style={{
              textAlign: "left",
              display: "flex",
              flexDirection: "column",
              justifyContent: "flex-start",
              padding: 14,
              cursor: "pointer",
              borderColor: engine === o.id ? "var(--accent)" : "var(--border)",
              background: engine === o.id ? "var(--accent-soft)" : "var(--bg-app)",
            }}
          >
            <div className="row" style={{ fontWeight: 700, fontSize: 14, marginBottom: 6 }}>
              {o.icon}
              {o.title}
            </div>
            <div className="muted">{o.desc}</div>
          </button>
        ))}
      </div>

      {engine === "ollama" && (
        <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className={`status-pill ${ollama?.reachable ? "local" : "warning"}`}>
              {ollama === null
                ? "…"
                : ollama.reachable
                  ? t.ollamaRunning
                  : t.ollamaNotRunning}
            </span>
            <div className="row">
              {ollama && !ollama.reachable && (
                <button type="button" className="btn btn-sm" onClick={() => void desktopApi.openHelpLink("ollama_download")}>
                  <ExternalLink size={12} />
                  {t.ollamaDownloadPage}
                </button>
              )}
              <button type="button" className="btn btn-sm" disabled={checking} onClick={() => void checkOllama()}>
                <RefreshCw size={12} />
                {t.recheck}
              </button>
            </div>
          </div>
          {ollama && !ollama.reachable && <div className="muted">{t.ollamaInstallHint}</div>}
          <div className="row" style={{ alignItems: "flex-end", gap: 10 }}>
            <div style={{ flex: 1 }}>
              <label htmlFor="summary-llm-model" className="muted" style={{ display: "block", marginBottom: 3 }}>
                {t.llmModel}
              </label>
              <select
                id="summary-llm-model"
                className="select"
                value={settings.defaultLlmModel}
                onChange={(e) => onUpdateSettings({ defaultLlmModel: e.target.value })}
              >
                {llmModels.map((m) => (
                  <option key={m.model_id} value={m.model_id}>
                    {m.display_name}
                  </option>
                ))}
              </select>
            </div>
            {selectedLlm && (
              <div className="row">
                <span className={`status-pill ${ready(selectedLlm) ? "local" : "warning"}`}>
                  {modelState(selectedLlm)}
                </span>
                {!ready(selectedLlm) &&
                  selectedLlm.state !== "downloading" &&
                  selectedLlm.state !== "verifying" && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!ollama?.reachable}
                      onClick={() => onDownloadModel(selectedLlm.model_id)}
                    >
                      {t.download}
                    </button>
                  )}
              </div>
            )}
          </div>
        </div>
      )}

      {engine === "cloud" && (
        <div className="card stack" style={{ background: "var(--bg-app)", padding: 14, gap: 10 }}>
          <div className="grid-2">
            <div>
              <label htmlFor="summary-cloud-provider" className="muted" style={{ display: "block", marginBottom: 3 }}>
                {t.provider}
              </label>
              <select
                id="summary-cloud-provider"
                className="select"
                value={provider}
                onChange={(e) => chooseProvider(e.target.value as CloudProvider)}
              >
                {CLOUD_PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABEL[p]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="summary-cloud-model" className="muted" style={{ display: "block", marginBottom: 3 }}>
                {t.modelId}
              </label>
              <input
                id="summary-cloud-model"
                className="input mono"
                value={settings.cloudModelId}
                onChange={(e) => onUpdateSettings({ cloudModelId: e.target.value })}
                placeholder={DEFAULT_CLOUD_MODEL[provider]}
              />
            </div>
          </div>
          <div>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 3 }}>
              <label htmlFor="summary-cloud-key" className="muted">
                <KeyRound size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                {t.apiKey}
              </label>
              <span className={`status-pill ${keyConfigured ? "local" : "warning"}`}>
                {keyConfigured ? t.apiKeySaved : t.apiKeyNotSaved}
              </span>
            </div>
            <div className="row">
              <input
                id="summary-cloud-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="input mono"
                style={{ flex: 1 }}
                value={keyDraft}
                placeholder={t.apiKeyPlaceholder}
                onChange={(e) => setKeyDraft(e.target.value)}
              />
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || !keyDraft.trim()} onClick={() => void saveKey()}>
                {t.save}
              </button>
              {keyConfigured && (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void removeKey()}>
                  {t.remove}
                </button>
              )}
              <button type="button" className="btn btn-sm" onClick={() => void desktopApi.openHelpLink(`${provider}_keys`)}>
                <ExternalLink size={12} />
                {t.getKey}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 4 }}>
              {t.keyNote}
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="callout error" role="alert">
          <span className="callout-body">{error}</span>
        </div>
      )}
    </div>
  );
};
