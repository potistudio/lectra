import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Course,
  Job,
  RecordingState,
  SearchHit,
  SessionMetadata,
  SessionPolicy,
  Summary,
  TranscriptRevision,
} from "@lectra/schema";
import { Badge, Button, SerendieProvider } from "@serendie/ui";
import {
  AsrRuntimeDetection,
  AsrRuntimeStatus,
  AsrRuntimeVariant,
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  PermissionActionResult,
  SelfTestResult,
  ZoomWindowStatus,
  desktopApi,
  onZoomAutoRecord,
} from "./api/client";
import { Locale, getMessages } from "./i18n";
import { BrandMark } from "./components/BrandMark";
import {
  DismissibleBanner,
  StatusBadge,
  SymIcon,
  SymbolName,
} from "./components/SerendieControls";
import { ChatPage } from "./pages/ChatPage";
import { ExportPage } from "./pages/ExportPage";
import { HomePage } from "./pages/HomePage";
import { JobsPage } from "./pages/JobsPage";
import { LibraryPage } from "./pages/LibraryPage";
import { OnboardingPage } from "./pages/OnboardingPage";
import { SessionDetailPage } from "./pages/SessionDetailPage";
import { SettingsPage } from "./pages/SettingsPage";

type PageId = "home" | "library" | "detail" | "export" | "chat" | "jobs" | "settings";

const DEFAULT_SETTINGS: LocalSettingsState = {
  onboardingCompleted: false,
  language: "ja",
  theme: "light",
  aiProfile: "local_standard",
  cloudProvider: "openai",
  cloudModelId: "gpt-4.1-mini",
  summaryEngine: "ollama",
  autoRecordZoom: false,
  zoomAutoFillTitle: true,
  zoomAutoStart: false,
  zoomGraceSeconds: 30,
  captureMic: false,
  defaultAsrModel: "cohere-transcribe-2.0",
  defaultLlmModel: "qwen3.5:9b",
  asrTarget: "local",
  summaryTarget: "local",
  googleConnected: false,
  serverConnected: false,
  serverUrl: "",
  retentionDays: 365,
};

export const App: React.FC = () => {
  const [settingsReady, setSettingsReady] = useState(false);
  const [settings, setSettings] = useState<LocalSettingsState>(DEFAULT_SETTINGS);
  const [reopenedOnboarding, setReopenedOnboarding] = useState(false);
  const [page, setPage] = useState<PageId>("home");
  const [locale, setLocale] = useState<Locale>("ja");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [courses, setCourses] = useState<Course[]>([]);
  const [sessions, setSessions] = useState<SessionMetadata[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<TranscriptRevision[]>([]);
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [audioDataUrl, setAudioDataUrl] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [transcribing, setTranscribing] = useState(false);

  const [jobs, setJobs] = useState<Job[]>([]);
  const [recordingState, setRecordingState] = useState<RecordingState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [meterLevels, setMeterLevels] = useState<number[]>([0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08]);
  const [seekMs, setSeekMs] = useState(0);

  const [models, setModels] = useState<ModelItem[]>([]);
  const [precheck, setPrecheck] = useState<EnvironmentPrecheck>({
    platform_label: "Checking...",
    is_macos: false,
    recommended_tier_hint: "",
    models_dir: "",
    disk_free_gb: 0,
    audio_permission_ok: false,
    zoom_sdk_ready: false,
    worker_available: false,
    ollama_reachable: null,
    recording_ready: true,
    transcription_ready: false,
  });
  const [permissionResult, setPermissionResult] = useState<PermissionActionResult | null>(null);
  const [zoomStatus, setZoomStatus] = useState<ZoomWindowStatus | null>(null);
  const [selfTestByModel, setSelfTestByModel] = useState<Record<string, SelfTestResult | undefined>>({});
  const [testingModelId, setTestingModelId] = useState<string | null>(null);

  const [asrRuntimeDetection, setAsrRuntimeDetection] = useState<AsrRuntimeDetection | null>(null);
  const [detectingAsrRuntime, setDetectingAsrRuntime] = useState(false);
  const [asrRuntimeDetectError, setAsrRuntimeDetectError] = useState<string | null>(null);
  const [asrRuntimeStatus, setAsrRuntimeStatus] = useState<AsrRuntimeStatus | null>(null);
  const [runningRuntimeSelfTest, setRunningRuntimeSelfTest] = useState(false);
  const [asrRuntimeActionError, setAsrRuntimeActionError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);

  const detailReqId = useRef(0);
  const runtimePollTimer = useRef<number | null>(null);
  const autoSelectedOnboardingProfile = useRef(false);
  const t = getMessages(locale);

  const showError = useCallback((err: unknown) => {
    setErrorMsg(err instanceof Error ? err.message : String(err));
  }, []);

  const refreshPrecheck = useCallback(async () => {
    try {
      setPrecheck(await desktopApi.getEnvironmentPrecheck());
    } catch (err) {
      showError(err);
    }
  }, [showError]);

  const stopRuntimePolling = useCallback(() => {
    if (runtimePollTimer.current !== null) {
      window.clearInterval(runtimePollTimer.current);
      runtimePollTimer.current = null;
    }
  }, []);

  useEffect(() => stopRuntimePolling, [stopRuntimePolling]);

  const startRuntimePolling = useCallback(
    (expectSelfTest: boolean) => {
      stopRuntimePolling();
      let postInstallSelfTestPolls = 0;
      runtimePollTimer.current = window.setInterval(() => {
        void desktopApi
          .getAsrRuntimeStatus()
          .then((st) => {
            setAsrRuntimeStatus(st);
            const active =
              st.state === "downloading" || st.state === "verifying" || st.state === "extracting";
            if (active) {
              setRunningRuntimeSelfTest(false);
              return;
            }
            if (st.state === "installed" && expectSelfTest && st.self_test === null) {
              // Rust runs the post-install self-test right after flipping state to "installed".
              setRunningRuntimeSelfTest(true);
              postInstallSelfTestPolls += 1;
              if (postInstallSelfTestPolls < 160) {
                return;
              }
            }
            stopRuntimePolling();
            setRunningRuntimeSelfTest(false);
            if (st.state === "installed") {
              void refreshPrecheck();
            }
          })
          .catch((err) => {
            stopRuntimePolling();
            setRunningRuntimeSelfTest(false);
            setAsrRuntimeActionError(err instanceof Error ? err.message : String(err));
          });
      }, 400);
    },
    [refreshPrecheck, stopRuntimePolling]
  );

  const refreshAsrRuntime = useCallback(async () => {
    setDetectingAsrRuntime(true);
    setAsrRuntimeDetectError(null);
    const [detectRes, statusRes] = await Promise.allSettled([
      desktopApi.detectAsrRuntime(),
      desktopApi.getAsrRuntimeStatus(),
    ]);
    if (detectRes.status === "fulfilled") {
      setAsrRuntimeDetection(detectRes.value);
    } else {
      setAsrRuntimeDetectError(
        detectRes.reason instanceof Error ? detectRes.reason.message : String(detectRes.reason)
      );
    }
    if (statusRes.status === "fulfilled") {
      const st = statusRes.value;
      setAsrRuntimeStatus(st);
      if (st.state === "downloading" || st.state === "verifying" || st.state === "extracting") {
        startRuntimePolling(true);
      }
    }
    setDetectingAsrRuntime(false);
  }, [startRuntimePolling]);

  const handleInstallAsrRuntime = useCallback(
    async (variant?: AsrRuntimeVariant) => {
      setAsrRuntimeActionError(null);
      setRunningRuntimeSelfTest(false);
      stopRuntimePolling();
      try {
        const st = await desktopApi.startAsrRuntimeInstall(variant);
        setAsrRuntimeStatus(st);
        const active =
          st.state === "downloading" || st.state === "verifying" || st.state === "extracting";
        if (active || (st.state === "installed" && st.self_test === null)) {
          startRuntimePolling(true);
        } else if (st.state === "installed") {
          void refreshPrecheck();
        }
      } catch (err) {
        setAsrRuntimeActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshPrecheck, startRuntimePolling, stopRuntimePolling]
  );

  const handleCancelAsrRuntimeInstall = useCallback(async () => {
    setAsrRuntimeActionError(null);
    try {
      const st = await desktopApi.cancelAsrRuntimeInstall();
      setAsrRuntimeStatus(st);
      const active =
        st.state === "downloading" || st.state === "verifying" || st.state === "extracting";
      if (active) {
        startRuntimePolling(false);
      } else {
        stopRuntimePolling();
        setRunningRuntimeSelfTest(false);
      }
    } catch (err) {
      setAsrRuntimeActionError(err instanceof Error ? err.message : String(err));
    }
  }, [startRuntimePolling, stopRuntimePolling]);

  const handleRunAsrRuntimeSelfTest = useCallback(async () => {
    setAsrRuntimeActionError(null);
    setRunningRuntimeSelfTest(true);
    try {
      const report = await desktopApi.runAsrRuntimeSelfTest();
      const st = await desktopApi.getAsrRuntimeStatus().catch(() => null);
      setAsrRuntimeStatus((prev) => {
        const base = st ?? prev;
        return base ? { ...base, self_test: report } : base;
      });
    } catch (err) {
      setAsrRuntimeActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRuntimeSelfTest(false);
    }
  }, []);

  const refreshZoom = useCallback(async () => {
    try {
      setZoomStatus(await desktopApi.detectZoomMeeting());
    } catch {
      // Non-fatal if Zoom is unavailable or automation permission not granted yet
    }
  }, []);

  const refreshCore = useCallback(async () => {
    try {
      const [c, s, j, r, m] = await Promise.all([
        desktopApi.listCourses(),
        desktopApi.listSessions(),
        desktopApi.listJobs(),
        desktopApi.getRecordingState(),
        desktopApi.listModels(),
      ]);
      setCourses(c);
      setSessions(s);
      setJobs(j);
      setRecordingState(r);
      setModels(m);
      setSelectedSessionId((prev) =>
        prev && s.some((x) => x.session_id === prev) ? prev : s[0]?.session_id ?? null
      );
    } catch (err) {
      showError(err);
    }
  }, [showError]);

  // Automatic Zoom recordings start/stop in Rust: reflect them and tell the user what happened.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onZoomAutoRecord((e) => {
      const msgs = getMessages(locale).zoomAuto;
      if (e.kind === "error") {
        setErrorMsg(msgs.error.replace("{message}", e.message ?? ""));
      } else if (e.kind === "started") {
        setElapsedMs(0);
        if (e.session_id) setSelectedSessionId(e.session_id);
        setNoticeMsg(msgs.started.replace("{title}", e.message ?? ""));
      } else {
        setNoticeMsg(msgs[e.kind]);
      }
      void refreshCore();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [locale, refreshCore]);

  // Load persisted settings before rendering main UI
  useEffect(() => {
    void (async () => {
      try {
        const loaded = await desktopApi.loadSettings();
        setSettings(loaded);
        setLocale(loaded.language);
        setTheme(loaded.theme);
      } catch (err) {
        showError(err);
      } finally {
        setSettingsReady(true);
      }
      await refreshCore();
      void refreshPrecheck();
      void refreshAsrRuntime();
      void refreshZoom();
    })();
  }, [refreshAsrRuntime, refreshCore, refreshPrecheck, refreshZoom, showError]);

  // Pre-select recommended ASR model during initial onboarding (GPU -> 2B, CPU -> Nano).
  useEffect(() => {
    if (!settingsReady || settings.onboardingCompleted || !asrRuntimeDetection) return;
    if (autoSelectedOnboardingProfile.current) return;
    autoSelectedOnboardingProfile.current = true;
    const isNano = asrRuntimeDetection.recommended_model_id === "cohere-transcribe-2.0-nano";
    const nextProfile: LocalSettingsState["aiProfile"] = isNano ? "local_light" : "local_standard";
    const nextAsr = isNano ? "cohere-transcribe-2.0-nano" : "cohere-transcribe-2.0";
    const nextLlm = isNano ? "qwen3.5:4b" : "qwen3.5:9b";
    if (settings.aiProfile === nextProfile && settings.defaultAsrModel === nextAsr) return;
    const next: LocalSettingsState = {
      ...settings,
      aiProfile: nextProfile,
      defaultAsrModel: nextAsr,
      defaultLlmModel: nextLlm,
    };
    setSettings(next);
    void desktopApi.saveSettings(next).then(setSettings).catch(() => {});
  }, [asrRuntimeDetection, settings, settingsReady]);

  // Periodically check Zoom window title while idle on Home
  useEffect(() => {
    if (!settings.onboardingCompleted || page !== "home" || recordingState !== "idle") return;
    const timer = window.setInterval(() => {
      void refreshZoom();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [settings.onboardingCompleted, page, recordingState, refreshZoom]);

  const loadSessionDetail = useCallback(
    async (sessionId: string | null) => {
      const reqId = ++detailReqId.current;
      if (!sessionId) {
        setRevisions([]);
        setSummaries([]);
        setAudioDataUrl(null);
        setDetailLoading(false);
        return;
      }
      setDetailLoading(true);
      setRevisions([]);
      setSummaries([]);
      setAudioDataUrl(null);
      try {
        const [revs, sums, wavUrl] = await Promise.all([
          desktopApi.getRevisions(sessionId),
          desktopApi.listSummaries(sessionId),
          desktopApi.readSessionAudioDataUrl(sessionId).catch(() => null),
        ]);
        if (detailReqId.current !== reqId) return;
        setRevisions(revs);
        setSummaries(sums);
        setAudioDataUrl(wavUrl);
      } catch (err) {
        if (detailReqId.current === reqId) showError(err);
      } finally {
        if (detailReqId.current === reqId) setDetailLoading(false);
      }
    },
    [showError]
  );

  useEffect(() => {
    void loadSessionDetail(selectedSessionId);
  }, [selectedSessionId, loadSessionDetail]);

  useEffect(() => {
    if (recordingState !== "recording") return;
    const timer = window.setInterval(() => {
      setElapsedMs((ms) => ms + 250);
      void desktopApi.getAudioLevels().then(setMeterLevels);
    }, 250);
    return () => window.clearInterval(timer);
  }, [recordingState]);

  const persistSettings = async (patch: Partial<LocalSettingsState>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    if (patch.language) setLocale(patch.language);
    if (patch.theme) setTheme(patch.theme);
    try {
      const saved = await desktopApi.saveSettings(next);
      setSettings(saved);
    } catch (err) {
      showError(err);
    }
  };

  const handleRequestMicPermission = async () => {
    try {
      const res = await desktopApi.requestMicrophonePermission();
      setPermissionResult(res);
      await refreshPrecheck();
    } catch (err) {
      showError(err);
    }
  };

  const handleOpenPrivacySettings = async (kind: "microphone" | "audio_capture" | "screen_recording") => {
    try {
      await desktopApi.openPrivacySettings(kind);
    } catch (err) {
      showError(err);
    }
  };

  const handleSearch = async (q: string) => {
    setSearchQuery(q);
    if (!q.trim()) {
      setSearchHits([]);
      return;
    }
    try {
      setSearchHits(await desktopApi.searchFulltext(q));
    } catch (err) {
      showError(err);
    }
  };

  const handleOpenSession = (sessionId: string, jumpMs = 0) => {
    setSelectedSessionId(sessionId);
    setSeekMs(jumpMs);
    setPage("detail");
  };

  const handleDownloadModel = (
    modelId: string,
    quantization?: string,
    sourceUrl?: string,
    expectedSha256?: string
  ) => {
    setErrorMsg(null);
    desktopApi.startModelDownload(
      modelId,
      (updated) => setModels(updated),
      (msg) => setErrorMsg(msg),
      quantization,
      sourceUrl,
      expectedSha256
    );
  };

  const handleDownloadPreset = (modelIds: string[], quantizations?: Record<string, string>) => {
    for (const id of modelIds) {
      const target = models.find((m) => m.model_id === id);
      if (target && target.state !== "installed" && target.state !== "downloading") {
        handleDownloadModel(id, quantizations?.[id]);
      }
    }
  };

  // Derive recommended ASR model from the installed variant (if any) or detected hardware.
  const recommendedAsrModelId: string | null = (() => {
    if (asrRuntimeStatus?.state === "installed" && asrRuntimeStatus.variant && asrRuntimeDetection) {
      const installedInfo = asrRuntimeDetection.variants.find(
        (v) => v.variant === asrRuntimeStatus.variant
      );
      if (installedInfo) {
        return installedInfo.gpu ? "cohere-transcribe-2.0" : "cohere-transcribe-2.0-nano";
      }
    }
    return asrRuntimeDetection?.recommended_model_id ?? null;
  })();

  const handleSelfTestModel = async (modelId: string) => {
    setTestingModelId(modelId);
    setErrorMsg(null);
    try {
      const res = await desktopApi.runModelSelfTest(modelId);
      setSelfTestByModel((prev) => ({ ...prev, [modelId]: res }));
    } catch (err) {
      showError(err);
    } finally {
      setTestingModelId(null);
    }
  };

  // 1. Minimal boot splash
  if (!settingsReady) {
    return (
      <SerendieProvider lang={locale} colorTheme="tsutsuji" colorMode={theme}>
        <div className="boot-splash">
          <div className="boot-splash-inner">
            <BrandMark size="lg" />
            <div className="brand-title">Lectra</div>
          </div>
        </div>
      </SerendieProvider>
    );
  }

  // 2. Dedicated full-screen onboarding BEFORE main UI
  if (!settings.onboardingCompleted || reopenedOnboarding) {
    return (
      <SerendieProvider lang={locale} colorTheme="tsutsuji" colorMode={theme}>
        <div className="onboarding-shell">
          <header className="onboarding-header">
            <div className="brand">
              <BrandMark size="sm" />
              <div className="brand-title">Lectra</div>
            </div>
            <div className="row">
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="globe" size="xs" />}
                onClick={() => void persistSettings({ language: locale === "ja" ? "en" : "ja" })}
              >
                {locale === "ja" ? "EN" : "日本語"}
              </Button>
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name={theme === "light" ? "moon" : "sun"} size="xs" />}
                onClick={() => void persistSettings({ theme: theme === "light" ? "dark" : "light" })}
              >
                {theme === "light" ? t.common.themeDark : t.common.themeLight}
              </Button>
            </div>
          </header>

          <main className="onboarding-body">
            <div className="onboarding-container">
              {errorMsg && (
                <DismissibleBanner
                  type="error"
                  title={locale === "ja" ? "エラー" : "Error"}
                  description={errorMsg}
                  icon="alert-circle"
                  onDismiss={() => setErrorMsg(null)}
                />
              )}

              <OnboardingPage
                locale={locale}
                zoomCaptureSupported={zoomStatus?.audio_capture_supported ?? false}
                theme={theme}
                precheck={precheck}
                models={models}
                settings={settings}
                selfTestByModel={selfTestByModel}
                testingModelId={testingModelId}
                permissionResult={permissionResult}
                asrRuntimeDetection={asrRuntimeDetection}
                detectingAsrRuntime={detectingAsrRuntime}
                asrRuntimeDetectError={asrRuntimeDetectError}
                asrRuntimeStatus={asrRuntimeStatus}
                runningRuntimeSelfTest={runningRuntimeSelfTest}
                asrRuntimeActionError={asrRuntimeActionError}
                recommendedAsrModelId={recommendedAsrModelId}
                onDetectAsrRuntime={() => void refreshAsrRuntime()}
                onInstallAsrRuntime={(variant) => void handleInstallAsrRuntime(variant)}
                onCancelAsrRuntimeInstall={() => void handleCancelAsrRuntimeInstall()}
                onRunAsrRuntimeSelfTest={() => void handleRunAsrRuntimeSelfTest()}
                onChangeLocale={(l) => void persistSettings({ language: l })}
                onChangeTheme={(th) => void persistSettings({ theme: th })}
                onRefreshPrecheck={() => void refreshPrecheck()}
                onRequestMicPermission={() => void handleRequestMicPermission()}
                onOpenPrivacySettings={(k) => void handleOpenPrivacySettings(k)}
                onDownloadModel={handleDownloadModel}
                onDownloadPreset={handleDownloadPreset}
                onCancelDownload={async (id) => {
                  try {
                    setModels(await desktopApi.cancelModelDownload(id));
                  } catch (err) {
                    showError(err);
                  }
                }}
                onVerifyModel={async (id) => {
                  try {
                    setModels(await desktopApi.verifyModel(id));
                  } catch (err) {
                    showError(err);
                  }
                }}
                onDeleteModel={async (id) => {
                  try {
                    setModels(await desktopApi.deleteModel(id));
                  } catch (err) {
                    showError(err);
                  }
                }}
                onSelfTestModel={(id) => void handleSelfTestModel(id)}
                onUpdateSettings={(patch) => void persistSettings(patch)}
                onCloseReopen={settings.onboardingCompleted ? () => setReopenedOnboarding(false) : undefined}
                onComplete={async () => {
                  try {
                    const saved = await desktopApi.completeOnboarding();
                    setSettings(saved);
                    setReopenedOnboarding(false);
                    setPage("home");
                  } catch (err) {
                    showError(err);
                  }
                }}
              />
            </div>
          </main>
        </div>
      </SerendieProvider>
    );
  }

  // 3. Main 7-screen workspace
  const selectedSession = sessions.find((s) => s.session_id === selectedSessionId) ?? null;
  const activeRevision =
    revisions.find((r) => r.revision_id === selectedSession?.current_revision_id) ??
    revisions[revisions.length - 1] ??
    null;

  const navItems: { id: PageId; label: string; icon: SymbolName; badge?: number }[] = [
    { id: "home", label: t.nav.home, icon: "home" },
    { id: "library", label: t.nav.library, icon: "book-open", badge: sessions.length },
    { id: "detail", label: t.nav.detail, icon: "music" },
    { id: "export", label: t.nav.export, icon: "download" },
    { id: "chat", label: t.nav.chat, icon: "chat-circle" },
    {
      id: "jobs",
      label: t.nav.jobs,
      icon: "activity",
      badge: jobs.filter((j) => j.status === "queued" || j.status === "running").length || undefined,
    },
    { id: "settings", label: t.nav.settings, icon: "gear" },
  ];

  return (
    <SerendieProvider lang={locale} colorTheme="tsutsuji" colorMode={theme}>
      <div className="app-shell">
        <aside className="sidebar" aria-label="Primary navigation">
          <div className="brand">
            <BrandMark size="sm" />
            <div className="brand-text">
              <div className="brand-title">Lectra</div>
            </div>
          </div>

          <nav className="nav-list">
            {navItems.map((item) => {
              const active = page === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${active ? "active" : ""}`}
                  onClick={() => setPage(item.id)}
                  aria-current={active ? "page" : undefined}
                >
                  <SymIcon name={item.icon} size="sm" variant={active ? "filled" : "outlined"} />
                  <span className="nav-label">{item.label}</span>
                  {item.badge !== undefined && (
                    <Badge
                      size="small"
                      styleColor={active ? "red-subtle" : "gray-subtle"}
                      className="tabular-nums"
                    >
                      {item.badge}
                    </Badge>
                  )}
                </button>
              );
            })}
          </nav>

          {settings.serverUrl && (
            <div className="sidebar-footer">
              <div className="muted sidebar-footer-text mono">{settings.serverUrl}</div>
            </div>
          )}
        </aside>

        <div className="main-column">
          <header className="topbar">
            <div className="topbar-title">
              <span>{navItems.find((n) => n.id === page)?.label}</span>
              {recordingState === "recording" && (
                <StatusBadge tone="negative" size="medium" pulse>
                  {t.status.recording}
                </StatusBadge>
              )}
            </div>
            <div className="topbar-actions">
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="globe" size="xs" />}
                onClick={() => void persistSettings({ language: locale === "ja" ? "en" : "ja" })}
                aria-label="Toggle language"
              >
                {locale === "ja" ? "EN" : "日本語"}
              </Button>
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name={theme === "light" ? "moon" : "sun"} size="xs" />}
                onClick={() => void persistSettings({ theme: theme === "light" ? "dark" : "light" })}
                aria-label="Toggle color theme"
              >
                {theme === "light" ? t.common.themeDark : t.common.themeLight}
              </Button>
            </div>
          </header>

          <main className="content-scroll">
            <div className="content-inner">
              {errorMsg && (
                <DismissibleBanner
                  type="error"
                  title={locale === "ja" ? "エラー" : "Error"}
                  description={errorMsg}
                  icon="alert-circle"
                  onDismiss={() => setErrorMsg(null)}
                />
              )}

              {noticeMsg && (
                <DismissibleBanner
                  type="information"
                  title={locale === "ja" ? "通知" : "Notice"}
                  description={noticeMsg}
                  icon="check-circle"
                  onDismiss={() => setNoticeMsg(null)}
                />
              )}

          {page === "home" && (
            <HomePage
              locale={locale}
              courses={courses}
              sessions={sessions}
              jobs={jobs}
              recordingState={recordingState}
              elapsedMs={elapsedMs}
              meterLevels={meterLevels}
              searchQuery={searchQuery}
              searchHits={searchHits}
              zoomStatus={zoomStatus}
              zoomAutoFillTitle={settings.zoomAutoFillTitle}
              onRefreshZoom={() => void refreshZoom()}
              onSearchChange={(q) => void handleSearch(q)}
              onStartRecording={async (title, courseId, audioSource) => {
                setErrorMsg(null);
                try {
                  setElapsedMs(0);
                  const created = await desktopApi.startManualRecording(title, courseId, audioSource);
                  setSelectedSessionId(created.session_id);
                  await refreshCore();
                } catch (err) {
                  showError(err);
                }
              }}
              onPauseRecording={async () => {
                try {
                  setRecordingState(await desktopApi.pauseRecording());
                } catch (err) {
                  showError(err);
                }
              }}
              onResumeRecording={async () => {
                try {
                  setRecordingState(await desktopApi.resumeRecording());
                } catch (err) {
                  showError(err);
                }
              }}
              onStopRecording={async () => {
                try {
                  await desktopApi.stopRecording(elapsedMs);
                  setElapsedMs(0);
                  setMeterLevels([0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08]);
                  await refreshCore();
                  await loadSessionDetail(selectedSessionId);
                  setNoticeMsg("録音を保存しました。");
                } catch (err) {
                  showError(err);
                }
              }}
              onImportNativeFile={async (courseId) => {
                setErrorMsg(null);
                try {
                  const imported = await desktopApi.pickAndImportAudioFile(courseId);
                  if (!imported) return;
                  await refreshCore();
                  if (imported.warnings.length > 0) {
                    setNoticeMsg(`取り込みました（注意：${imported.warnings.join(" / ")}）`);
                  } else {
                    setNoticeMsg(`「${imported.session.title}」を取り込みました。`);
                  }
                  handleOpenSession(imported.session.session_id);
                } catch (err) {
                  showError(err);
                }
              }}
              onImportDemoFile={async (fileName, courseId) => {
                const imported = await desktopApi.importAudioDemoFile(fileName, courseId);
                await refreshCore();
                handleOpenSession(imported.session_id);
              }}
              onOpenSession={handleOpenSession}
            />
          )}

          {page === "library" && (
            <LibraryPage
              locale={locale}
              courses={courses}
              sessions={sessions}
              onOpenSession={(id) => handleOpenSession(id)}
              onCreateCourse={async (name, code) => {
                try {
                  await desktopApi.createCourse(name, code);
                  await refreshCore();
                  setNoticeMsg(`科目「${name}」を作成しました。`);
                } catch (err) {
                  showError(err);
                }
              }}
              onDeleteSession={async (id, mode) => {
                try {
                  const report = await desktopApi.deleteSession(id, mode);
                  await refreshCore();
                  setNoticeMsg(
                    report.residual_copies.length > 0
                      ? `${report.notice}（同期先に残存: ${report.residual_copies.join(", ")}）`
                      : report.notice
                  );
                } catch (err) {
                  showError(err);
                }
              }}
            />
          )}

          {page === "detail" && (
            <SessionDetailPage
              locale={locale}
              session={selectedSession}
              revisions={revisions}
              summaries={summaries}
              audioDataUrl={audioDataUrl}
              loading={detailLoading}
              transcribing={transcribing}
              initialSeekMs={seekMs}
              onTranscribe={async () => {
                if (!selectedSession) return;
                setTranscribing(true);
                setErrorMsg(null);
                try {
                  const res = await desktopApi.transcribeSession(
                    selectedSession.session_id,
                    settings.defaultAsrModel
                  );
                  await refreshCore();
                  await loadSessionDetail(selectedSession.session_id);
                  if (res.job.status === "succeeded") {
                    setNoticeMsg(res.message);
                  } else {
                    setErrorMsg(res.message);
                  }
                } catch (err) {
                  showError(err);
                } finally {
                  setTranscribing(false);
                }
              }}
              onSaveDerivedEdit={async (parentRevId, segId, text) => {
                if (!selectedSession) return;
                try {
                  await desktopApi.saveDerivedEdit(selectedSession.session_id, parentRevId, segId, text);
                  await refreshCore();
                  await loadSessionDetail(selectedSession.session_id);
                } catch (err) {
                  showError(err);
                }
              }}
              onRestoreRevision={async (revId) => {
                if (!selectedSession) return;
                try {
                  await desktopApi.restoreRevision(selectedSession.session_id, revId);
                  await refreshCore();
                  await loadSessionDetail(selectedSession.session_id);
                } catch (err) {
                  showError(err);
                }
              }}
              onGenerateSummary={async (templateId) => {
                if (!selectedSession) return;
                try {
                  const out = await desktopApi.generateLocalSummary(selectedSession.session_id, templateId);
                  await loadSessionDetail(selectedSession.session_id);
                  if (out.fallbackReason) {
                    setNoticeMsg(t.detail.summaryFallback.replace("{reason}", out.fallbackReason));
                  }
                } catch (err) {
                  showError(err);
                }
              }}
              onUpdatePolicy={async (policy: SessionPolicy) => {
                if (!selectedSession) return;
                try {
                  await desktopApi.updatePolicy(selectedSession.session_id, policy);
                  await refreshCore();
                } catch (err) {
                  showError(err);
                }
              }}
            />
          )}

          {page === "export" && (
            <ExportPage
              locale={locale}
              sessions={sessions}
              selectedSession={selectedSession}
              revision={activeRevision}
              summaries={summaries}
              detailLoading={detailLoading}
              onSelectSession={(id) => setSelectedSessionId(id)}
              onNotice={setNoticeMsg}
              onError={setErrorMsg}
            />
          )}

          {page === "chat" && (
            <ChatPage
              locale={locale}
              courses={courses}
              sessions={sessions}
              onOpenSession={handleOpenSession}
            />
          )}

          {page === "jobs" && (
            <JobsPage locale={locale} jobs={jobs} sessions={sessions} onRefresh={() => void refreshCore()} />
          )}

          {page === "settings" && (
            <SettingsPage
              locale={locale}
              zoomCaptureSupported={zoomStatus?.audio_capture_supported ?? false}
              showMacPermissions={precheck.is_macos}
              settings={settings}
              models={models}
              selfTestByModel={selfTestByModel}
              testingModelId={testingModelId}
              asrRuntimeDetection={asrRuntimeDetection}
              detectingAsrRuntime={detectingAsrRuntime}
              asrRuntimeDetectError={asrRuntimeDetectError}
              asrRuntimeStatus={asrRuntimeStatus}
              runningRuntimeSelfTest={runningRuntimeSelfTest}
              asrRuntimeActionError={asrRuntimeActionError}
              recommendedAsrModelId={recommendedAsrModelId}
              onDetectAsrRuntime={() => void refreshAsrRuntime()}
              onInstallAsrRuntime={(variant) => void handleInstallAsrRuntime(variant)}
              onCancelAsrRuntimeInstall={() => void handleCancelAsrRuntimeInstall()}
              onRunAsrRuntimeSelfTest={() => void handleRunAsrRuntimeSelfTest()}
              onUpdateSettings={(patch) => void persistSettings(patch)}
              onDownloadModel={handleDownloadModel}
              onCancelDownload={async (id) => {
                try {
                  setModels(await desktopApi.cancelModelDownload(id));
                } catch (err) {
                  showError(err);
                }
              }}
              onVerifyModel={async (id) => {
                try {
                  setModels(await desktopApi.verifyModel(id));
                } catch (err) {
                  showError(err);
                }
              }}
              onDeleteModel={async (id) => {
                try {
                  setModels(await desktopApi.deleteModel(id));
                } catch (err) {
                  showError(err);
                }
              }}
              onSelfTestModel={(id) => void handleSelfTestModel(id)}
              onRequestMicPermission={() => void handleRequestMicPermission()}
              onOpenPrivacySettings={(k) => void handleOpenPrivacySettings(k)}
              onOpenOnboarding={() => setReopenedOnboarding(true)}
            />
          )}
            </div>
          </main>
        </div>
      </div>
    </SerendieProvider>
  );
};
