import React, { useCallback, useEffect, useState } from "react";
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
import {
  Activity,
  BookOpen,
  Download,
  FileAudio,
  Globe,
  Home,
  MessageSquare,
  Moon,
  Settings,
  ShieldCheck,
  Sun,
  Wand2,
} from "lucide-react";
import {
  EnvironmentPrecheck,
  LocalSettingsState,
  ModelItem,
  SelfTestResult,
  desktopApi,
} from "./api/client";
import { Locale, getMessages } from "./i18n";
import { ChatPage } from "./pages/ChatPage";
import { ExportPage } from "./pages/ExportPage";
import { HomePage } from "./pages/HomePage";
import { JobsPage } from "./pages/JobsPage";
import { LibraryPage } from "./pages/LibraryPage";
import { OnboardingPage } from "./pages/OnboardingPage";
import { SessionDetailPage } from "./pages/SessionDetailPage";
import { SettingsPage } from "./pages/SettingsPage";

type PageId = "home" | "library" | "detail" | "export" | "chat" | "jobs" | "setup" | "settings";

export const App: React.FC = () => {
  const [settings, setSettings] = useState<LocalSettingsState>(() => desktopApi.getSettings());
  const [page, setPage] = useState<PageId>(() => (desktopApi.getSettings().onboardingCompleted ? "home" : "setup"));
  const [locale, setLocale] = useState<Locale>("ja");
  const [theme, setTheme] = useState<"light" | "dark">("light");

  const [courses, setCourses] = useState<Course[]>([]);
  const [sessions, setSessions] = useState<SessionMetadata[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<TranscriptRevision[]>([]);
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [recordingState, setRecordingState] = useState<RecordingState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [meterLevels, setMeterLevels] = useState<number[]>([0.2, 0.35, 0.25, 0.4, 0.3, 0.2, 0.35, 0.25]);
  const [seekMs, setSeekMs] = useState(0);

  const [models, setModels] = useState<ModelItem[]>([]);
  const [precheck, setPrecheck] = useState<EnvironmentPrecheck>({
    platform_label: "Checking...",
    recommended_tier_hint: "",
    models_dir: "",
    disk_free_gb: 0,
    audio_permission_ok: false,
    audio_permission_label: "Checking...",
    zoom_sdk_ready: false,
    worker_available: false,
  });
  const [selfTestByModel, setSelfTestByModel] = useState<Record<string, SelfTestResult | undefined>>({});
  const [testingModelId, setTestingModelId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);

  const t = getMessages(locale);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const refreshCore = useCallback(async () => {
    const [c, s, j, r, m, p] = await Promise.all([
      desktopApi.listCourses(),
      desktopApi.listSessions(),
      desktopApi.listJobs(),
      desktopApi.getRecordingState(),
      desktopApi.listModels(),
      desktopApi.getEnvironmentPrecheck(),
    ]);
    setCourses(c);
    setSessions(s);
    setJobs(j);
    setRecordingState(r);
    setModels(m);
    setPrecheck(p);
    setSelectedSessionId((prev) => prev ?? s[0]?.session_id ?? null);
  }, []);

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  const loadSessionDetail = useCallback(async (sessionId: string | null) => {
    if (!sessionId) {
      setRevisions([]);
      setSummaries([]);
      return;
    }
    const [revs, sums] = await Promise.all([
      desktopApi.getRevisions(sessionId),
      desktopApi.listSummaries(sessionId),
    ]);
    setRevisions(revs);
    setSummaries(sums);
  }, []);

  useEffect(() => {
    void loadSessionDetail(selectedSessionId);
  }, [selectedSessionId, loadSessionDetail]);

  useEffect(() => {
    if (recordingState !== "recording") return;
    const timer = window.setInterval(() => {
      setElapsedMs((ms) => ms + 500);
      setMeterLevels((prev) => prev.map(() => 0.2 + Math.random() * 0.78));
    }, 500);
    return () => window.clearInterval(timer);
  }, [recordingState]);

  const handleSearch = async (q: string) => {
    setSearchQuery(q);
    if (!q.trim()) {
      setSearchHits([]);
      return;
    }
    setSearchHits(await desktopApi.searchFulltext(q));
  };

  const handleOpenSession = (sessionId: string, jumpMs = 0) => {
    setSelectedSessionId(sessionId);
    setSeekMs(jumpMs);
    setPage("detail");
  };

  const handleDownloadModel = (modelId: string, sourceUrl?: string, expectedSha256?: string) => {
    desktopApi.startModelDownload(modelId, (updated) => setModels(updated), sourceUrl, expectedSha256);
  };

  const handleDownloadPreset = (modelIds: string[]) => {
    for (const id of modelIds) {
      const target = models.find((m) => m.model_id === id);
      if (target && target.state !== "installed" && target.state !== "downloading") {
        desktopApi.startModelDownload(id, (updated) => setModels(updated));
      }
    }
  };

  const handleSelfTestModel = async (modelId: string) => {
    setTestingModelId(modelId);
    try {
      const res = await desktopApi.runModelSelfTest(modelId);
      setSelfTestByModel((prev) => ({ ...prev, [modelId]: res }));
    } finally {
      setTestingModelId(null);
    }
  };

  const selectedSession = sessions.find((s) => s.session_id === selectedSessionId) ?? null;
  const activeRevision =
    revisions.find((r) => r.revision_id === selectedSession?.current_revision_id) ??
    revisions[revisions.length - 1] ??
    null;

  const navItems: { id: PageId; label: string; icon: React.ReactNode; badge?: number | string }[] = [
    { id: "home", label: t.nav.home, icon: <Home size={16} /> },
    { id: "library", label: t.nav.library, icon: <BookOpen size={16} />, badge: sessions.length },
    { id: "detail", label: t.nav.detail, icon: <FileAudio size={16} /> },
    { id: "export", label: t.nav.export, icon: <Download size={16} /> },
    { id: "chat", label: t.nav.chat, icon: <MessageSquare size={16} /> },
    {
      id: "jobs",
      label: t.nav.jobs,
      icon: <Activity size={16} />,
      badge: jobs.filter((j) => j.status === "queued" || j.status === "running").length || undefined,
    },
    {
      id: "setup",
      label: t.nav.setup,
      icon: <Wand2 size={16} />,
      badge: settings.onboardingCompleted ? undefined : "NEW",
    },
    { id: "settings", label: t.nav.settings, icon: <Settings size={16} /> },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Primary navigation">
        <div className="brand">
          <div className="brand-mark">L</div>
          <div className="brand-text">
            <div className="brand-title">Lectra</div>
            <div className="brand-sub">{t.appTagline}</div>
          </div>
        </div>

        <nav className="nav-list">
          {navItems.map((item) => (
            <button
              key={item.id}
              className={`nav-item ${page === item.id ? "active" : ""}`}
              onClick={() => setPage(item.id)}
              aria-current={page === item.id ? "page" : undefined}
            >
              {item.icon}
              <span className="nav-label">{item.label}</span>
              {item.badge !== undefined && <span className="nav-badge mono">{item.badge}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="status-pill local">
            <ShieldCheck size={13} />
            <span className="sidebar-footer-text">{t.status.localOnly}</span>
          </div>
          <div className="muted sidebar-footer-text" style={{ paddingLeft: 4 }}>
            {settings.serverConnected ? settings.serverUrl : t.status.serverUnlinked}
          </div>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div className="topbar-title">
            <span>{navItems.find((n) => n.id === page)?.label}</span>
            {recordingState === "recording" && (
              <span className="status-pill recording">
                <span className="pulse-dot" />
                {t.status.recording}
              </span>
            )}
          </div>
          <div className="topbar-actions">
            <button
              className="btn btn-sm"
              onClick={() => setLocale((l) => (l === "ja" ? "en" : "ja"))}
              aria-label="Toggle language"
            >
              <Globe size={13} />
              {locale === "ja" ? "EN" : "日本語"}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setTheme((th) => (th === "light" ? "dark" : "light"))}
              aria-label="Toggle color theme"
            >
              {theme === "light" ? <Moon size={13} /> : <Sun size={13} />}
              {theme === "light" ? "Dark" : "Light"}
            </button>
          </div>
        </header>

        <main className="content-scroll">
          {page === "setup" && (
            <OnboardingPage
              locale={locale}
              theme={theme}
              precheck={precheck}
              models={models}
              settings={settings}
              selfTestByModel={selfTestByModel}
              testingModelId={testingModelId}
              onChangeLocale={setLocale}
              onChangeTheme={setTheme}
              onRefreshPrecheck={async () => setPrecheck(await desktopApi.getEnvironmentPrecheck())}
              onDownloadModel={handleDownloadModel}
              onDownloadPreset={handleDownloadPreset}
              onCancelDownload={async (id) => setModels(await desktopApi.cancelModelDownload(id))}
              onVerifyModel={async (id) => setModels(await desktopApi.verifyModel(id))}
              onDeleteModel={async (id) => setModels(await desktopApi.deleteModel(id))}
              onSelfTestModel={(id) => void handleSelfTestModel(id)}
              onUpdateSettings={(patch) => setSettings(desktopApi.updateSettings(patch))}
              onComplete={async () => {
                setSettings(await desktopApi.completeOnboarding());
                setPage("home");
              }}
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
              onSearchChange={(q) => void handleSearch(q)}
              onStartRecording={async (title, courseId) => {
                setElapsedMs(0);
                const created = await desktopApi.startManualRecording(title, courseId);
                setSelectedSessionId(created.session_id);
                await refreshCore();
              }}
              onPauseRecording={async () => {
                setRecordingState(await desktopApi.pauseRecording());
              }}
              onResumeRecording={async () => {
                setRecordingState(await desktopApi.resumeRecording());
              }}
              onStopRecording={async () => {
                await desktopApi.stopRecording(elapsedMs);
                setElapsedMs(0);
                await refreshCore();
                await loadSessionDetail(selectedSessionId);
              }}
              onImportFile={async (fileName, courseId) => {
                const imported = await desktopApi.importAudioMock(fileName, courseId);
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
            />
          )}

          {page === "detail" && (
            <SessionDetailPage
              locale={locale}
              session={selectedSession}
              revisions={revisions}
              summaries={summaries}
              initialSeekMs={seekMs}
              onSaveDerivedEdit={async (parentRevId, segId, text) => {
                if (!selectedSession) return;
                await desktopApi.saveDerivedEdit(selectedSession.session_id, parentRevId, segId, text);
                await refreshCore();
                await loadSessionDetail(selectedSession.session_id);
              }}
              onRestoreRevision={async (revId) => {
                if (!selectedSession) return;
                await desktopApi.restoreRevision(selectedSession.session_id, revId);
                await refreshCore();
                await loadSessionDetail(selectedSession.session_id);
              }}
              onGenerateSummary={async (templateId) => {
                if (!selectedSession) return;
                await desktopApi.generateLocalSummary(selectedSession.session_id, templateId);
                await loadSessionDetail(selectedSession.session_id);
              }}
              onUpdatePolicy={async (policy: SessionPolicy) => {
                if (!selectedSession) return;
                await desktopApi.updatePolicy(selectedSession.session_id, policy);
                await refreshCore();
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
              onSelectSession={(id) => setSelectedSessionId(id)}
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
            <JobsPage
              locale={locale}
              jobs={jobs}
              onRetryJob={async (id) => setJobs(await desktopApi.retryJob(id))}
              onCancelJob={async (id) => setJobs(await desktopApi.cancelJob(id))}
            />
          )}

          {page === "settings" && (
            <SettingsPage
              locale={locale}
              settings={settings}
              models={models}
              selfTestByModel={selfTestByModel}
              testingModelId={testingModelId}
              onUpdateSettings={(patch) => setSettings(desktopApi.updateSettings(patch))}
              onDownloadModel={handleDownloadModel}
              onCancelDownload={async (id) => setModels(await desktopApi.cancelModelDownload(id))}
              onVerifyModel={async (id) => setModels(await desktopApi.verifyModel(id))}
              onDeleteModel={async (id) => setModels(await desktopApi.deleteModel(id))}
              onSelfTestModel={(id) => void handleSelfTestModel(id)}
              onOpenOnboarding={() => setPage("setup")}
            />
          )}
        </main>
      </div>
    </div>
  );
};
