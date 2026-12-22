import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import {
  Badge,
  Banner,
  Button,
  IconButton,
  PasswordField,
  ProgressIndicator,
  Select,
  SerendieProvider,
  Switch,
  TextField,
} from "@serendie/ui";
import { SerendieSymbol } from "@serendie/symbols";
import {
  ServerDashboardSnapshot,
  getSavedToken,
  saveToken,
  serverApi,
} from "./api/client";
import { ServerBrandMark } from "./components/ServerBrandMark";
import { getMessages, translate, type Locale } from "./i18n";

type ServerPage = "dashboard" | "library" | "detail" | "jobs" | "privacy" | "settings";
type SymbolName = React.ComponentProps<typeof SerendieSymbol>["name"];

const SymIcon: React.FC<{
  name: SymbolName;
  size?: "xs" | "sm";
  variant?: "outlined" | "filled";
  className?: string;
}> = ({ name, size = "sm", variant = "outlined", className }) => (
  <SerendieSymbol
    name={name}
    variant={variant}
    className={`sd-icon sd-icon-${size}${className ? ` ${className}` : ""}`}
    aria-hidden="true"
  />
);

export const App: React.FC = () => {
  const [page, setPage] = useState<ServerPage>("dashboard");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [locale, setLocale] = useState<Locale>("ja");
  const [token, setToken] = useState<string>(() => getSavedToken());
  const [tokenInput, setTokenInput] = useState<string>(() => getSavedToken());
  const [snapshot, setSnapshot] = useState<ServerDashboardSnapshot>(() =>
    serverApi.demoSnapshot(locale)
  );
  const [selectedSession, setSelectedSession] = useState<SessionMetadata | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [deviceFilter, setDeviceFilter] = useState("all");
  const [pairingInfo, setPairingInfo] = useState<{ code: string; expires_at: string } | null>(null);
  const reloadGeneration = useRef(0);
  const t = getMessages(locale);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const reload = useCallback(
    async (overrideToken?: string) => {
      const activeToken = overrideToken !== undefined ? overrideToken : token;
      const generation = ++reloadGeneration.current;
      setErrorBanner(null);
      try {
        const snap = await serverApi.loadSnapshot(activeToken, locale);
        if (generation !== reloadGeneration.current) return;
        setSnapshot(snap);
        setSelectedSession((prev) =>
          prev
            ? snap.sessions.find((s) => s.session_id === prev.session_id) ??
              snap.sessions[0] ??
              null
            : snap.sessions[0] ?? null
        );
      } catch (err) {
        if (generation !== reloadGeneration.current) return;
        setErrorBanner(err instanceof Error ? err.message : String(err));
        setSnapshot((prev) => ({ ...prev, live: false }));
      }
    },
    [token, locale]
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  // Demo search hits contain localized titles/excerpts; drop them when the language changes.
  useEffect(() => {
    if (!snapshot.live) setSearchHits([]);
  }, [locale, snapshot.live]);

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    saveToken(tokenInput);
    setToken(tokenInput.trim());
    await reload(tokenInput.trim());
  };

  const handleDisconnect = async () => {
    saveToken("");
    setToken("");
    setTokenInput("");
    setPairingInfo(null);
    await reload("");
  };

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    try {
      setSearchHits(await serverApi.search(searchQuery, token, snapshot.live, snapshot.sessions, locale));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const generatePairingCode = async () => {
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner(
        t.errors.pairingRequiresLive
      );
      return;
    }
    try {
      setPairingInfo(await serverApi.createPairingCode(token, locale));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const revokeDevice = async (deviceId: string, name: string) => {
    if (!window.confirm(translate(locale, "errors.revokeConfirm", { name })))
      return;
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner(t.errors.revokeRequiresLive);
      return;
    }
    try {
      await serverApi.revokeDevice(token, deviceId, locale);
      await reload();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleMcpAllowed = async (session: SessionMetadata, nextAllowed: boolean) => {
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner(t.errors.mcpRequiresLive);
      return;
    }
    try {
      await serverApi.setSessionMcpAllowed(token, session.session_id, nextAllowed, locale);
      await reload();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const navItems: { id: ServerPage; label: string; icon: SymbolName }[] = [
    { id: "dashboard", label: t.navDashboard, icon: "layout-grid" },
    { id: "library", label: t.navLibrary, icon: "book-open" },
    { id: "detail", label: t.navDetail, icon: "file-text" },
    { id: "jobs", label: t.navJobs, icon: "activity" },
    { id: "privacy", label: t.navPrivacy, icon: "shield" },
    { id: "settings", label: t.navSettings, icon: "gear" },
  ];

  const deviceOptions = useMemo(
    () => [
      { value: "all", label: t.allDevices },
      ...snapshot.devices.map((d) => ({ value: d.device_id, label: d.name })),
    ],
    [snapshot.devices, t.allDevices]
  );

  const filteredSessions = snapshot.sessions.filter(
    (s) => deviceFilter === "all" || s.device_id === deviceFilter
  );

  return (
    <SerendieProvider lang={locale} colorTheme="tsutsuji" colorMode={theme}>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">
            <ServerBrandMark />
            <div className="brand-title">Lectra Server</div>
          </div>

          <nav className="nav" aria-label={t.navigation}>
            {navItems.map((item) => {
              const active = page === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-btn ${active ? "active" : ""}`}
                  onClick={() => setPage(item.id)}
                  aria-current={active ? "page" : undefined}
                >
                  <SymIcon name={item.icon} size="sm" variant={active ? "filled" : "outlined"} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="sidebar-footer">
            <Badge
              size="medium"
              styleColor={snapshot.live ? "green-subtle" : "yellow-subtle"}
              className="sd-badge-row"
            >
              {snapshot.live ? t.connected : t.disconnected}
            </Badge>
            <span className="muted">{t.network}</span>
          </div>
        </aside>

        <div className="main">
          <header className="topbar">
            <strong className="topbar-title">
              {navItems.find((n) => n.id === page)?.label}
            </strong>
            <div className="row">
              <form className="row" onSubmit={(e) => void handleConnectToken(e)}>
                <div className="sd-token-field">
                  <PasswordField
                    fullWidth
                    className="mono"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder={t.tokenHint}
                    aria-label={t.tokenLabel}
                  />
                </div>
                <Button type="submit" styleType="filled" size="small">
                  {t.connect}
                </Button>
                {token && (
                  <IconButton
                    type="button"
                    shape="rectangle"
                    styleType="outlined"
                    size="small"
                    icon={<SymIcon name="logout" size="xs" />}
                    onClick={() => void handleDisconnect()}
                    title={t.clearToken}
                    aria-label={t.clearToken}
                  />
                )}
              </form>
              <IconButton
                type="button"
                shape="rectangle"
                styleType="outlined"
                size="small"
                icon={<SymIcon name="refresh" size="xs" />}
                onClick={() => void reload()}
                aria-label="Reload"
              />
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="globe" size="xs" />}
                onClick={() => setLocale((l) => (l === "ja" ? "en" : "ja"))}
              >
                {t.languageToggle}
              </Button>
              <IconButton
                type="button"
                shape="rectangle"
                styleType="outlined"
                size="small"
                icon={<SymIcon name={theme === "light" ? "moon" : "sun"} size="xs" />}
                onClick={() => setTheme((th) => (th === "light" ? "dark" : "light"))}
                aria-label={t.toggleTheme}
              />
            </div>
          </header>

          <main className="content stack">
            {(errorBanner || snapshot.authError) && (
              <Banner
                type={errorBanner ? "error" : "warning"}
                title={errorBanner ? t.errorTitle : t.authStatusTitle}
                description={errorBanner ?? snapshot.authError ?? ""}
              />
            )}

            {page === "dashboard" && (
              <div className="stack">
                <div className="stats-grid">
                  <div className="card">
                    <div className="muted">{t.registeredDevices}</div>
                    <div className="kpi-value mono tabular-nums">
                      {snapshot.devices.filter((d) => !d.revoked_at).length}
                    </div>
                  </div>
                  <div className="card">
                    <div className="muted">{t.syncedSessions}</div>
                    <div className="kpi-value mono tabular-nums">{snapshot.sessions.length}</div>
                  </div>
                  <div className="card">
                    <div className="muted">{t.activeWorkers}</div>
                    <div className="kpi-value mono tabular-nums">
                      {snapshot.workers.filter((w) => w.status === "online").length} /{" "}
                      {snapshot.workers.length}
                    </div>
                  </div>
                  <div className="card">
                    <div className="muted">{t.storageUsed}</div>
                    <div className="kpi-value-sm mono tabular-nums">
                      {snapshot.storageUsedMb.toFixed(1)} MB
                    </div>
                    <div className="muted mono tabular-nums">{t.backup}: {snapshot.lastBackupAt}</div>
                  </div>
                </div>

                <div className="grid-2">
                  <section className="card stack">
                    <h2 className="section-title">
                      <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
                      {t.workersTitle}
                    </h2>
                    {snapshot.workers.length === 0 ? (
                      <div className="muted">
                        {t.noWorkers}
                      </div>
                    ) : (
                      snapshot.workers.map((w) => (
                        <div key={w.worker_id} className="card-subtle stack-xs">
                          <div className="row-between">
                            <strong className="text-strong">
                              {w.worker_id} ({w.accelerator.toUpperCase()})
                            </strong>
                            <Badge
                              size="small"
                              styleColor={w.status === "online" ? "green-subtle" : "yellow-subtle"}
                            >
                              {w.status}
                            </Badge>
                          </div>
                          <div className="muted mono tabular-nums">
                            {t.kinds}: {w.kinds.join(", ") || "-"} · {t.runtimes}:{" "}
                            {w.runtimes.join(", ") || "-"} · {t.maxParallel}: {w.max_parallel}
                          </div>
                        </div>
                      ))
                    )}
                  </section>

                  <section className="card stack">
                    <h2 className="section-title">
                      <SymIcon name="data" size="sm" className="sd-icon-primary" />
                      {t.capabilitiesTitle}
                    </h2>
                    <div className="row">
                      {Object.entries(snapshot.capabilities.features).map(([k, enabled]) => (
                        <Badge
                          key={k}
                          size="medium"
                          styleColor={enabled ? "green-subtle" : "gray-subtle"}
                        >
                          {k}: {enabled ? "ON" : "OFF"}
                        </Badge>
                      ))}
                    </div>
                    <div className="muted mono tabular-nums">
                      API v{snapshot.capabilities.api_version} · Schema v
                      {snapshot.capabilities.schema_version} · Max Chunk{" "}
                      {Math.round(snapshot.capabilities.limits.max_audio_chunk_bytes / (1024 * 1024))}{" "}
                      MiB
                    </div>
                  </section>
                </div>
              </div>
            )}

            {page === "library" && (
              <div className="stack">
                <form className="card row" onSubmit={(e) => void runSearch(e)}>
                  <div className="sd-field-flex">
                    <TextField
                      fullWidth
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={t.searchPlaceholder}
                      leftContent={
                        <SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />
                      }
                    />
                  </div>
                  <Select
                    size="small"
                    className="sd-select-field"
                    items={deviceOptions}
                    value={[deviceFilter]}
                    onValueChange={(details) => {
                      const next = details.value[0];
                      if (next) setDeviceFilter(next);
                    }}
                    aria-label={t.filterDevices}
                  />
                  <Button type="submit" styleType="filled" size="small">
                    {t.search}
                  </Button>
                </form>

                {searchHits.length > 0 && (
                  <section className="card stack-sm">
                    <strong className="text-strong tabular-nums">
                      {t.searchResults} ({searchHits.length})
                    </strong>
                    {searchHits.map((h) => (
                      <div key={`${h.session_id}-${h.segment_id}`} className="card-subtle stack-xs">
                        <div className="row-between">
                          <strong className="text-strong">{h.title}</strong>
                          <Badge size="small" styleColor="gray-subtle" className="mono tabular-nums">
                            {formatMsShort(h.start_ms)}
                          </Badge>
                        </div>
                        <div className="muted">{h.excerpt}</div>
                      </div>
                    ))}
                  </section>
                )}

                <section className="card table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t.colTitle}</th>
                        <th>{t.colSource}</th>
                        <th className="numeric-col">{t.colDuration}</th>
                        <th>{t.colMcp}</th>
                        <th className="numeric-col">{t.colVersion}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSessions.map((s) => (
                        <tr key={s.session_id}>
                          <td>
                            <Button
                              styleType="ghost"
                              size="small"
                              className="title-link-btn"
                              onClick={() => {
                                setSelectedSession(s);
                                setPage("detail");
                              }}
                            >
                              {s.title}
                            </Button>
                          </td>
                          <td className="mono">{s.source}</td>
                          <td className="mono tabular-nums numeric-col">
                            {formatMsShort(s.duration_ms)}
                          </td>
                          <td>
                            <Badge
                              size="small"
                              styleColor={s.policy.mcp_allowed ? "green-subtle" : "gray-subtle"}
                            >
                              {s.policy.mcp_allowed ? t.mcpAllowed : t.privateStatus}
                            </Badge>
                          </td>
                          <td className="mono tabular-nums numeric-col">v{s.version}</td>
                        </tr>
                      ))}
                      {filteredSessions.length === 0 && (
                        <tr>
                          <td colSpan={5} className="muted">
                            {t.noSyncedSessions}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </section>
              </div>
            )}

            {page === "detail" && selectedSession && (
              <div className="card stack">
                <div className="row-between">
                  <div className="stack-xs">
                    <h2 className="detail-title">{selectedSession.title}</h2>
                    <div className="muted mono tabular-nums">
                      session {selectedSession.session_id} · device{" "}
                      {selectedSession.device_id.slice(0, 8)} · ETag v{selectedSession.version}
                    </div>
                  </div>
                  <Badge size="medium" styleColor="gray-subtle">
                    {t.readOnlyMode}
                  </Badge>
                </div>
                <div className="row">
                  <Badge size="medium" styleColor="green-subtle">
                    {t.syncPolicy}: {selectedSession.policy.server_sync_allowed ? t.allowed : t.denied}
                  </Badge>
                  <Badge size="medium" styleColor="gray-subtle">
                    {t.audioPolicy}: {selectedSession.policy.remote_audio_allowed ? t.allowed : t.denied}
                  </Badge>
                  <Badge
                    size="medium"
                    styleColor={selectedSession.policy.mcp_allowed ? "green-subtle" : "gray-subtle"}
                  >
                    {t.colMcp}: {selectedSession.policy.mcp_allowed ? t.allowed : t.denied}
                  </Badge>
                </div>
                <div className="muted">{t.immutableRevisionNote}</div>
              </div>
            )}

            {page === "jobs" && (
              <section className="card stack">
                <h2 className="section-title">
                  <SymIcon name="activity" size="sm" className="sd-icon-primary" />
                  {t.jobsTitle}
                </h2>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t.jobId}</th>
                        <th>{t.colKind}</th>
                        <th>{t.colStatus}</th>
                        <th className="numeric-col">{t.colAttempts}</th>
                        <th className="numeric-col">{t.colProgress}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.jobs.map((j) => {
                        const pct = Math.min(100, Math.max(0, Math.round((j.progress ?? 0) * 100)));
                        return (
                          <tr key={j.job_id}>
                            <td className="mono">{j.job_id}</td>
                            <td className="uppercase">{j.kind}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={
                                  j.status === "succeeded"
                                    ? "green-subtle"
                                    : j.status === "failed"
                                      ? "red-subtle"
                                      : "yellow-subtle"
                                }
                              >
                                {j.status}
                              </Badge>
                            </td>
                            <td className="mono tabular-nums numeric-col">{j.attempts}</td>
                            <td className="numeric-col">
                              <div className="progress-cell">
                                <ProgressIndicator type="linear" size="small" value={pct} max={100} />
                                <span className="mono tabular-nums">{pct}%</span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {snapshot.jobs.length === 0 && (
                        <tr>
                          <td colSpan={5} className="muted">
                            {t.noJobs}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {page === "privacy" && (
              <div className="stack">
                <section className="card stack">
                  <h2 className="section-title">
                    <SymIcon name="lock" size="sm" className="sd-icon-primary" />
                    {t.mcpTitle}
                  </h2>
                  <div>
                    {snapshot.sessions.map((s) => (
                      <div key={s.session_id} className="row-between policy-row">
                        <div className="stack-xs">
                          <div className="text-strong">{s.title}</div>
                          <div className="muted mono">{s.session_id}</div>
                        </div>
                        <Switch
                          label={s.policy.mcp_allowed ? t.mcpAllowed : t.mcpPrivate}
                          checked={s.policy.mcp_allowed}
                          disabled={!snapshot.live}
                          onCheckedChange={(details) => void toggleMcpAllowed(s, details.checked)}
                        />
                      </div>
                    ))}
                  </div>
                </section>

                <section className="card stack">
                  <h2 className="section-title">
                    <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                    {t.auditTitle}
                  </h2>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{t.colTime}</th>
                          <th>{t.colClient}</th>
                          <th>{t.colAction}</th>
                          <th>{t.colTarget}</th>
                          <th className="numeric-col">{t.colCount}</th>
                          <th>{t.colOutcome}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.auditLogs.map((a) => (
                          <tr key={a.id}>
                            <td className="mono tabular-nums">{a.timestamp}</td>
                            <td>{a.client}</td>
                            <td className="mono">{a.tool_or_action}</td>
                            <td className="mono">{a.target_id.slice(0, 12)}</td>
                            <td className="mono tabular-nums numeric-col">{a.result_count}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={
                                  a.outcome === "allowed"
                                    ? "green-subtle"
                                    : a.outcome === "denied"
                                      ? "red-subtle"
                                      : "gray-subtle"
                                }
                              >
                                {a.outcome}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                        {snapshot.auditLogs.length === 0 && (
                          <tr>
                            <td colSpan={6} className="muted">
                              {t.noAuditLogs}
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {page === "settings" && (
              <div className="stack">
                <section className="card stack">
                  <div className="row-between">
                    <h2 className="section-title">
                      <SymIcon name="key" size="sm" className="sd-icon-primary" />
                      {t.pairingSectionTitle}
                    </h2>
                    <Button
                      styleType="filled"
                      size="small"
                      disabled={!snapshot.live}
                      onClick={() => void generatePairingCode()}
                    >
                      {t.issuePairingCode}
                    </Button>
                  </div>

                  {pairingInfo && (
                    <Banner
                      type="information"
                      title={`One-time Pairing Code (expires ${pairingInfo.expires_at})`}
                      description={pairingInfo.code}
                    />
                  )}

                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{t.colDeviceName}</th>
                          <th>OS</th>
                          <th>{t.colLastSeen}</th>
                          <th>{t.colStatus}</th>
                          <th>{t.colActions}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.devices.map((d) => (
                          <tr key={d.device_id}>
                            <td>{d.name}</td>
                            <td className="mono">{d.platform}</td>
                            <td className="mono tabular-nums">{d.last_seen_at ?? "-"}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={d.revoked_at ? "red-subtle" : "green-subtle"}
                              >
                                {d.revoked_at ? "Revoked" : "Active"}
                              </Badge>
                            </td>
                            <td>
                              {!d.revoked_at && (
                                <Button
                                  styleType="filled"
                                  size="small"
                                  className="sd-btn-danger"
                                  disabled={!snapshot.live}
                                  leftIcon={<SymIcon name="trash" size="xs" />}
                                  onClick={() => void revokeDevice(d.device_id, d.name)}
                                >
                                  {t.revoke}
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>
      </div>
    </SerendieProvider>
  );
};
