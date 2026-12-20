import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Banner, Button, PasswordField, ProgressIndicator, TextField } from "@serendie/ui";
import {
  CLOUD_PROVIDERS,
  CloudKeyStatus,
  CloudProvider,
  CloudTestResult,
  DEFAULT_CLOUD_MODEL,
  HelpLinkId,
  LocalSettingsState,
  ModelItem,
  SummaryEngine,
  defaultLlmFor,
  desktopApi,
} from "../api/client";
import { Locale, getMessages } from "../i18n";
import { useLlmRuntime } from "../hooks/useLlmRuntime";
import { formatDownloadBytes } from "./QuantizationSelector";
import { SerendieSelect, StatusBadge, SymIcon, SymbolName } from "./SerendieControls";

const PROVIDER_LABEL: Record<Exclude<CloudProvider, "custom">, string> = {
  openai: "OpenAI API",
  anthropic: "Anthropic API",
  gemini: "Google Gemini API",
  openrouter: "OpenRouter",
  cerebras: "Cerebras",
};

const CLOUD_MODEL_PRESETS: Record<CloudProvider, string[]> = {
  gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
  openai: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini"],
  anthropic: ["claude-sonnet-4-5", "claude-3-5-haiku-latest"],
  openrouter: ["google/gemini-2.5-flash", "openai/gpt-4.1-mini", "anthropic/claude-sonnet-4-5"],
  cerebras: ["qwen-3.8-27b", "gpt-oss-120b", "inkling-2-small"],
  custom: ["text-basic", "text-standard", "text-premium"],
};

const CUSTOM_ENDPOINT_PRESETS: { id: string; label: string; baseUrl: string; modelId: string }[] = [
  {
    id: "dhu",
    label: "DHU Campus Portal",
    baseUrl: "https://api.reality-science.com/v1",
    modelId: "text-standard",
  },
];

interface SummaryEngineCardProps {
  locale: Locale;
  settings: LocalSettingsState;
  models: ModelItem[];
  onUpdateSettings: (patch: Partial<LocalSettingsState>) => void;
  onDownloadModel: (modelId: string) => void;
  workerReady: boolean;
  onboarding?: boolean;
}

/** Choose the summarizer: the built-in llama.cpp AI, a cloud API (key in the OS secure store),
 * or none. */
export const SummaryEngineCard: React.FC<SummaryEngineCardProps> = ({
  locale,
  settings,
  models,
  onUpdateSettings,
  onDownloadModel,
  workerReady,
  onboarding,
}) => {
  const t = getMessages(locale).summaryEngine;
  const engine = settings.summaryEngine;
  const provider = (CLOUD_PROVIDERS as string[]).includes(settings.cloudProvider)
    ? (settings.cloudProvider as CloudProvider)
    : "openai";

  const [keys, setKeys] = useState<CloudKeyStatus[]>([]);
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<CloudTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    try {
      setKeys(await desktopApi.listCloudApiKeys());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (engine === "cloud") void loadKeys();
  }, [engine, loadKeys]);

  const choose = (next: SummaryEngine) => {
    setError(null);
    const current = models.find((m) => m.model_id === settings.defaultLlmModel);
    // Keep a model the built-in AI can run.
    onUpdateSettings(
      next !== "builtin" || current?.category === "llm"
        ? { summaryEngine: next }
        : { summaryEngine: next, defaultLlmModel: defaultLlmFor(settings.aiProfile === "local_light") }
    );
  };

  const chooseProvider = (next: CloudProvider) => {
    setKeyDraft("");
    setTestResult(null);
    onUpdateSettings({ cloudProvider: next, cloudModelId: DEFAULT_CLOUD_MODEL[next] });
  };

  const runConnectionTest = async () => {
    const modelId = (settings.cloudModelId || DEFAULT_CLOUD_MODEL[provider]).trim();
    const baseUrl = provider === "custom" ? settings.cloudBaseUrl.trim() : null;
    if (!workerReady || !modelId || (provider === "custom" && !baseUrl)) return;
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await desktopApi.testCloudLlmConnection(provider, modelId, baseUrl, locale);
      setTestResult(res);
    } catch (e) {
      setTestResult({
        ok: false,
        provider,
        model_id: modelId,
        latency_ms: 0,
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTesting(false);
    }
  };

  const saveKey = async () => {
    setBusy(true);
    setTestResult(null);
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
    setTestResult(null);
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

  const llmModels = useMemo(() => models.filter((m) => m.category === "llm"), [models]);
  const llmOptions = useMemo(
    () => llmModels.map((m) => ({ value: m.model_id, label: m.display_name })),
    [llmModels]
  );
  const providerOptions = useMemo(
    () =>
      CLOUD_PROVIDERS.map((p) => ({
        value: p,
        label: p === "custom" ? t.customProviderLabel : PROVIDER_LABEL[p],
      })),
    [t.customProviderLabel]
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
      id: "cloud",
      title: t.cloudTitle,
      desc: t.cloudDesc,
      icon: "cloud",
      iconClass: "sd-icon-primary",
    },
    {
      id: "none",
      title: t.noneTitle,
      desc: t.noneDesc,
      icon: "close-circle",
      iconClass: "sd-icon-muted",
    },
  ];

  const modelState = (m: ModelItem) =>
    m.state === "installed"
      ? t.modelReady
      : m.state === "downloading" || m.state === "verifying"
        ? t.modelDownloading.replace("{pct}", String(Math.round(m.progress * 100)))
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

      {!workerReady && engine !== "none" && (
        <p className="muted">{onboarding ? (engine === "cloud" ? t.cloudHint : t.setupHint) : t.settingsHint}</p>
      )}

      {engine === "builtin" && (
        <div className="card-subtle stack-sm">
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
                      onClick={() => onDownloadModel(selectedLlm.model_id)}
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

      {engine === "cloud" && (
        <div className="card-subtle stack-sm">
          <div className="grid-2 row-end">
            <SerendieSelect
              id="summary-cloud-provider"
              size="medium"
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
              onChange={(e) => {
                setTestResult(null);
                onUpdateSettings({ cloudModelId: e.target.value });
              }}
              placeholder={DEFAULT_CLOUD_MODEL[provider]}
            />
          </div>

          {provider === "custom" && (
            <div className="stack-xs">
              <TextField
                id="summary-cloud-base-url"
                fullWidth
                label={t.baseUrl}
                className="mono"
                value={settings.cloudBaseUrl}
                onChange={(e) => {
                  setTestResult(null);
                  onUpdateSettings({ cloudBaseUrl: e.target.value });
                }}
                placeholder={t.baseUrlPlaceholder}
              />
              <div className="row" role="group" aria-label={t.endpointPresetsLabel}>
                <span className="muted">{t.endpointPresetsLabel}:</span>
                {CUSTOM_ENDPOINT_PRESETS.map((preset) => {
                  const active = settings.cloudBaseUrl.trim().replace(/\/+$/, "") === preset.baseUrl;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`toggle-chip${active ? " active" : ""}`}
                      aria-pressed={active}
                      onClick={() => {
                        setTestResult(null);
                        onUpdateSettings({
                          cloudBaseUrl: preset.baseUrl,
                          cloudModelId: settings.cloudModelId.trim() || preset.modelId,
                        });
                      }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              <div className="muted">{t.baseUrlHint}</div>
            </div>
          )}

          <div className="row" role="group" aria-label={t.modelPresetsLabel}>
            <span className="muted">{t.modelPresetsLabel}:</span>
            {CLOUD_MODEL_PRESETS[provider].map((presetModel) => {
              const active = settings.cloudModelId === presetModel;
              return (
                <button
                  key={presetModel}
                  type="button"
                  className={`toggle-chip mono${active ? " active" : ""}`}
                  aria-pressed={active}
                  onClick={() => {
                    setTestResult(null);
                    onUpdateSettings({ cloudModelId: presetModel });
                  }}
                >
                  {presetModel}
                </button>
              );
            })}
          </div>

          <div className="stack-xs">
            <div className="row">
              <label htmlFor="summary-cloud-key" className="sd-field-label">
                {t.apiKey}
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
                size="medium"
                disabled={busy || !keyDraft.trim()}
                onClick={() => void saveKey()}
              >
                {t.save}
              </Button>
              {keyConfigured && (
                <>
                  <Button
                    type="button"
                    styleType="outlined"
                    size="medium"
                    disabled={
                      busy ||
                      testing ||
                      !workerReady ||
                      (provider === "custom" && !settings.cloudBaseUrl.trim())
                    }
                    onClick={() => void runConnectionTest()}
                  >
                    {testing ? t.testingConnection : t.testConnection}
                  </Button>
                  <Button
                    type="button"
                    styleType="outlined"
                    size="medium"
                    disabled={busy || testing}
                    onClick={() => void removeKey()}
                  >
                    {t.remove}
                  </Button>
                </>
              )}
              {provider !== "custom" && (
                <Button
                  type="button"
                  styleType="outlined"
                  size="medium"
                  leftIcon={<SymIcon name="external-link" size="xs" />}
                  onClick={() => void desktopApi.openHelpLink(`${provider}_keys` as HelpLinkId)}
                >
                  {t.getKey}
                </Button>
              )}
            </div>
            <div className="muted">{t.keyNote}</div>
            {testResult && (
              <div className="row">
                <StatusBadge tone={testResult.ok ? "positive" : "negative"} size="small" tabular>
                  {testResult.ok
                    ? t.testSuccess.replace("{ms}", String(testResult.latency_ms))
                    : t.testFailed.replace("{message}", testResult.message)}
                </StatusBadge>
              </div>
            )}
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

export function BuiltinRuntimeRow({ locale, runtime }: {
  locale: Locale;
  runtime: ReturnType<typeof useLlmRuntime>;
}) {
  const t = getMessages(locale).summaryEngine;
  return (
    <div className="stack-xs">
      <div className="row-between">
        <div className="stack-xs">
          <span className="section-label">{t.runtimeTitle}</span>
          {runtime.installed && <span className="muted">{getMessages(locale).models.python.ready}</span>}
          <LlmRuntimeProgress locale={locale} runtime={runtime} />
        </div>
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
    </div>
  );
}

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
